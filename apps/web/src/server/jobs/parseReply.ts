import {
  classifyReplyByRules,
  runFunderReplyParsing,
  type FunderReply,
  type OfferOption,
} from "@mca/ai";
import { imagesToPdf } from "@mca/connectors";
import type { ClaimedJob, DealStage, Prisma, PrismaClient, SubmissionStatus } from "@mca/db";
import { llmClient } from "../ai";
import { tenantMailbox } from "../google";
import { PermanentJobError } from "./errors";
import { loggedActivityIds } from "../replies";

export interface ParseReplyPayload {
  activityId: string;
  submissionId: string;
  /** Read from a history mailbox: learn from it, but open no stip chases for old requests. */
  history?: boolean;
}

/** Lender reply intent → submission status. null = leave the status as is. */
export function statusForIntent(
  intent: FunderReply["intent"],
  current: SubmissionStatus,
): SubmissionStatus | null {
  switch (intent) {
    case "ACKNOWLEDGED":
      return current === "SENT" ? "ACKNOWLEDGED" : null;
    case "IN_REVIEW":
      return current === "SENT" || current === "ACKNOWLEDGED" ? "IN_REVIEW" : null;
    case "DECLINED":
      return "DECLINED";
    case "APPROVED":
    case "OFFER_REVISED":
    case "CONTRACT_SENT":
    case "CONTRACT_SIGNED":
    case "FUNDING_CALL":
    case "FUNDED":
      return "APPROVED";
    case "STIP_REQUEST":
      return current === "APPROVED" ? null : "STIPS_REQUESTED";
    default:
      return null;
  }
}

const STAGE_ORDER: DealStage[] = [
  "INTAKE",
  "DOCS_REQUESTED",
  "DOCS_RECEIVED",
  "PRE_UNDERWRITING",
  "READY_TO_SUBMIT",
  "SUBMITTED",
  "OFFERS_RECEIVED",
  "OFFER_ACCEPTED",
  "STIPS",
  "CONTRACT_OUT",
  "FUNDED",
  "RENEWAL_ELIGIBLE",
];

/**
 * The stage to set when something wants `target`, or null when the deal is already there or
 * further along (a late "file received" never pulls a funded deal back). Declined, dead and
 * renewal-eligible deals stay as a human set them.
 */
export function forwardStage(current: DealStage, target: DealStage): DealStage | null {
  const ci = STAGE_ORDER.indexOf(current);
  if (ci === -1) return null;
  return STAGE_ORDER.indexOf(target) > ci ? target : null;
}

/** Moves the deal forward only, from what a lender's reply says. */
export function advanceStage(current: DealStage, intent: FunderReply["intent"]): DealStage | null {
  const target: Partial<Record<FunderReply["intent"], DealStage>> = {
    APPROVED: "OFFERS_RECEIVED",
    OFFER_REVISED: "OFFERS_RECEIVED",
    CONTRACT_SENT: "CONTRACT_OUT",
    CONTRACT_SIGNED: "CONTRACT_OUT",
    FUNDING_CALL: "CONTRACT_OUT",
    FUNDED: "FUNDED",
  };
  const t = target[intent];
  return t ? forwardStage(current, t) : null;
}

/**
 * The files the lender attached to this email (offer sheets, pictures of a grid), from the
 * deal's Drive folder, as PDFs for the model. Small ones only; a Drive problem just means the
 * reply is read from its text, as before.
 */
async function replyAttachments(
  prisma: PrismaClient,
  activity: { id: string; tenantId: string; dealId: string | null; externalId: string | null },
): Promise<{ fileName: string; data: Buffer }[]> {
  if (!activity.externalId || !activity.dealId) return [];
  const files = await prisma.document.findMany({
    where: {
      dealId: activity.dealId,
      gmailMessageId: activity.externalId,
      uploadedVia: "funder_email",
      mimeType: { in: ["application/pdf", "image/jpeg", "image/png"] },
      sizeBytes: { lte: 6_000_000 },
    },
    orderBy: { createdAt: "asc" },
    take: 4,
  });
  if (files.length === 0) return [];
  const out: { fileName: string; data: Buffer }[] = [];
  try {
    const mailbox = await tenantMailbox(prisma, activity.tenantId);
    for (const f of files) {
      const data = await mailbox.drive.download(f.driveFileId);
      out.push({
        fileName: f.fileName,
        data:
          f.mimeType === "application/pdf"
            ? data
            : await imagesToPdf([{ mimeType: f.mimeType, data }]),
      });
    }
  } catch (err) {
    console.warn(
      `[A8] ${activity.id}: attachments skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return out;
}

/**
 * The offer this lender last gave on this file, from the replies already read: lets the model
 * complete a short change such as "50 days max" or "would do 3".
 */
async function previousOffer(
  prisma: PrismaClient,
  rawStatusLog: unknown,
  before: Date,
): Promise<OfferOption[] | null> {
  const ids = loggedActivityIds(rawStatusLog);
  if (ids.length === 0) return null;
  const earlier = await prisma.activity.findMany({
    where: { id: { in: ids }, occurredAt: { lt: before } },
    orderBy: { occurredAt: "desc" },
    select: { aiSummary: true },
  });
  for (const a of earlier) {
    const offers = (a.aiSummary as FunderReply | null)?.offers;
    if (offers?.length) return offers;
  }
  return null;
}

/**
 * Runs A8 (Gemini Flash by default) on one lender email and applies the result. Offer numbers
 * are stored on the activity for a human to confirm on the deal page; they do not become Offer
 * rows automatically.
 */
export async function handleParseReply(prisma: PrismaClient, job: ClaimedJob): Promise<void> {
  const { activityId, submissionId, history } = job.payload as unknown as ParseReplyPayload;
  const [activity, sub] = await Promise.all([
    prisma.activity.findUnique({ where: { id: activityId } }),
    prisma.submission.findUnique({
      where: { id: submissionId },
      include: { funder: true, deal: { include: { merchant: true } } },
    }),
  ]);
  if (!activity || !sub) throw new PermanentJobError("activity or submission not found");
  if (activity.aiSummary) return; // already parsed

  // Templated receipts, templated declines and marketing are read by rules, for free; only
  // emails that may carry terms or asks go to the model.
  const byRules = classifyReplyByRules({
    subject: activity.subject ?? "",
    body: activity.body ?? "",
    from: activity.fromAddress ?? "",
    knownFunderName: sub.funder.name,
    merchantName: sub.deal.merchant?.dba ?? sub.deal.merchant?.legalName ?? null,
  });
  const data =
    byRules ??
    (
      await runFunderReplyParsing(llmClient(prisma), {
        subject: activity.subject ?? "",
        from: activity.fromAddress ?? "",
        body: activity.body ?? "",
        attachments: await replyAttachments(prisma, activity),
        previousOffer: await previousOffer(prisma, sub.rawStatusLog, activity.occurredAt),
        knownFunderName: sub.funder.name,
        tenantId: activity.tenantId,
        dealId: sub.dealId,
      })
    ).data;

  // Dates follow the email, so imported history keeps its real timeline (reply speed, clawback).
  const now = activity.occurredAt;
  const status = statusForIntent(data.intent, sub.status);
  const renewalNotice =
    /\b(eligible for renewal|renewal eligible|up for renewal|ready (for|to) renew)\b/i.test(
      `${activity.subject ?? ""} ${data.summary}`,
    );
  const stage = renewalNotice
    ? forwardStage(sub.deal.stage, "RENEWAL_ELIGIBLE")
    : advanceStage(sub.deal.stage, data.intent);
  const log = [
    ...((sub.rawStatusLog as Prisma.JsonArray | null) ?? []),
    { at: now.toISOString(), intent: data.intent, summary: data.summary, activityId },
  ] as Prisma.InputJsonArray;

  // One transaction: the "already parsed" marker on the activity and the status changes it
  // stands for land together, or not at all (a restart mid-way used to lose the status for good).
  await prisma.$transaction(async (tx) => {
    await tx.activity.update({
      where: { id: activityId },
      data: { aiSummary: data as unknown as Prisma.InputJsonObject },
    });
    await tx.submission.update({
      where: { id: sub.id },
      data: {
        ...(status ? { status } : {}),
        ...(data.intent === "DECLINED"
          ? {
              declineReason:
                data.declineReasons.join("; ") || data.declineCategory || "No reason given",
            }
          : {}),
        rawStatusLog: log,
      },
    });
    if (stage) {
      await tx.deal.update({ where: { id: sub.dealId }, data: { stage, stageChangedAt: now } });
    }
    if (data.intent === "STIP_REQUEST" && !history) {
      for (const name of data.stips) {
        await tx.stipulation.create({
          data: {
            dealId: sub.dealId,
            name: name.slice(0, 300),
            notes: `Requested by ${sub.funder.name}`,
          },
        });
      }
    }
    if (data.intent === "FUNDED" && data.funded.commissionAmount !== null) {
      const days = data.funded.clawbackDays ?? sub.funder.clawbackDays;
      await tx.commission.create({
        data: {
          tenantId: activity.tenantId,
          dealId: sub.dealId,
          funderName: sub.funder.name,
          points: 0,
          expectedAmount: data.funded.commissionAmount,
          status: "EXPECTED",
          clawbackWindowEndsAt: days ? new Date(now.getTime() + days * 86_400_000) : null,
          notes: data.funded.requiresConfirmationReply
            ? "Lender requires a reply confirming the clawback policy before paying commission."
            : null,
        },
      });
    }
    await tx.dealEvent.create({
      data: {
        dealId: sub.dealId,
        type: `funder_${data.intent.toLowerCase()}`,
        actorType: byRules ? "system" : "ai",
        payload: {
          submissionId: sub.id,
          funder: sub.funder.name,
          summary: data.summary,
          activityId,
          ...(byRules ? { readBy: "rules" } : {}),
        },
      },
    });
  });
}
