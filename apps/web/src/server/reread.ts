import { guardReply, splitReply, type FunderReply, type OfferOption } from "@mca/ai";
import { enqueueJob, type Prisma, type PrismaClient } from "@mca/db";
import { advanceStage } from "./jobs/parseReply";
import { loggedActivityIds } from "./replies";

const OFFER = new Set<FunderReply["intent"]>(["APPROVED", "OFFER_REVISED"]);
const MAY_HIDE_A_PICTURE = new Set<FunderReply["intent"]>([
  "APPROVED",
  "OFFER_REVISED",
  "FOLLOW_UP",
  "STIP_REQUEST",
  "IN_REVIEW",
  "OTHER",
]);
/** Statuses a newly found offer may move to "approved"; a decline or a withdrawal stays. */
const OPEN = new Set(["SENT", "ACKNOWLEDGED", "IN_REVIEW", "STIPS_REQUESTED"]);
const PICTURE_DAYS = 45;
const PICTURE_JOBS = 150;

export interface RereadResult {
  checked: number;
  changed: number;
  offersFound: number;
  copiesRemoved: number;
  /** Declines whose stored "reason" was a heading, now holding the lender's actual reason. */
  reasonsFixed: number;
  /** Replies with a picture in the body, queued so the picture is fetched and read. */
  pictures: number;
}

/**
 * Goes over the lender replies already read and applies today's checks to what was stored
 * (replyGuard.ts): no AI call, nothing is sent, no stips or commissions are created. A newly
 * found offer marks an open submission approved and moves the deal to "offers received"; an
 * offer that was only a copy of the quoted history is removed from the chase that carried it.
 * Replies that show a picture in the body and have no numbers are queued: the picture is
 * fetched from the mailbox and the AI reads that reply again.
 */
export async function rereadReplies(prisma: PrismaClient, tenantId: string): Promise<RereadResult> {
  const result: RereadResult = {
    checked: 0,
    changed: 0,
    offersFound: 0,
    copiesRemoved: 0,
    reasonsFixed: 0,
    pictures: 0,
  };
  const [subs, activities, files] = await Promise.all([
    prisma.submission.findMany({
      where: { deal: { tenantId } },
      select: {
        id: true,
        status: true,
        rawStatusLog: true,
        dealId: true,
        funder: { select: { name: true } },
        deal: { select: { stage: true } },
      },
    }),
    prisma.activity.findMany({
      where: { tenantId, direction: "INBOUND", type: "EMAIL" },
      select: {
        id: true,
        subject: true,
        body: true,
        externalId: true,
        occurredAt: true,
        aiSummary: true,
      },
    }),
    prisma.document.findMany({
      where: { tenantId, uploadedVia: "funder_email", gmailMessageId: { not: null } },
      select: { gmailMessageId: true },
    }),
  ]);
  const byId = new Map(activities.map((a) => [a.id, a]));
  const withFiles = new Set(files.map((f) => f.gmailMessageId));
  const recent = Date.now() - PICTURE_DAYS * 86_400_000;
  const stages = new Map<string, (typeof subs)[number]["deal"]["stage"]>();

  for (const sub of subs) {
    const replies = loggedActivityIds(sub.rawStatusLog)
      .map((id) => byId.get(id))
      .filter((a): a is (typeof activities)[number] => !!a)
      .sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime());
    let last: OfferOption[] | null = null;
    let status = sub.status;
    let log = (sub.rawStatusLog as { activityId?: string; intent?: string }[] | null) ?? [];
    let logChanged = false;
    let declineReason: string | null = null;

    for (const a of replies) {
      const was = a.aiSummary as unknown as FunderReply;
      if (!was?.intent || !Array.isArray(was.offers)) continue; // not read yet
      result.checked++;
      const attachments = a.externalId && withFiles.has(a.externalId) ? 1 : 0;
      const { reply, changes } = guardReply(was, {
        subject: a.subject ?? "",
        body: a.body ?? "",
        attachments,
        previousOffer: last,
      });
      if (reply.offers.length) last = reply.offers;

      if (changes.length) {
        result.changed++;
        const found = reply.offers.length > 0 && was.offers.length === 0;
        if (found) result.offersFound++;
        if (was.offers.length > 0 && reply.offers.length === 0) result.copiesRemoved++;
        if (
          reply.intent === "DECLINED" &&
          reply.declineReasons.join("; ") !== was.declineReasons.join("; ")
        ) {
          declineReason = reply.declineReasons.join("; ") || "No reason given";
          result.reasonsFixed++;
        }
        log = log.map((e) => (e.activityId === a.id ? { ...e, intent: reply.intent } : e));
        logChanged = true;
        const stageNow = stages.get(sub.dealId) ?? sub.deal.stage;
        const stage = found && OFFER.has(reply.intent) ? advanceStage(stageNow, "APPROVED") : null;
        if (stage) stages.set(sub.dealId, stage);
        if (found && OPEN.has(status)) status = "APPROVED";
        await prisma.$transaction([
          prisma.activity.update({
            where: { id: a.id },
            data: { aiSummary: reply as unknown as Prisma.InputJsonObject },
          }),
          prisma.dealEvent.create({
            data: {
              dealId: sub.dealId,
              type: "reply_reread",
              actorType: "system",
              payload: {
                submissionId: sub.id,
                funder: sub.funder.name,
                activityId: a.id,
                changes,
                was: { intent: was.intent, offers: was.offers.length },
                now: { intent: reply.intent, offers: reply.offers.length },
              },
            },
          }),
          ...(stage
            ? [
                prisma.deal.update({
                  where: { id: sub.dealId },
                  data: { stage, stageChangedAt: new Date() },
                }),
              ]
            : []),
        ]);
      }

      // A picture in the body and still no numbers: the offer may be the picture.
      if (
        result.pictures < PICTURE_JOBS &&
        reply.offers.length === 0 &&
        MAY_HIDE_A_PICTURE.has(reply.intent) &&
        a.externalId &&
        !withFiles.has(a.externalId) &&
        a.occurredAt.getTime() > recent &&
        /\[(cid:|image:)/i.test(splitReply(a.body ?? "").newest)
      ) {
        await enqueueJob(prisma, {
          tenantId,
          type: "PARSE_REPLY",
          payload: { activityId: a.id, submissionId: sub.id, reread: true },
          dedupeKey: `reread:${a.id}`,
        });
        result.pictures++;
      }
    }

    if (logChanged || status !== sub.status) {
      await prisma.submission.update({
        where: { id: sub.id },
        data: {
          status,
          rawStatusLog: log as unknown as Prisma.InputJsonArray,
          // Only while the file still stands declined: a later offer keeps its own story.
          ...(declineReason && status === "DECLINED" ? { declineReason } : {}),
        },
      });
    }
  }
  return result;
}
