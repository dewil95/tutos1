import type { DealStage, PrismaClient } from "@mca/db";

/** Days without any movement before a deal counts as quiet. */
export const QUIET_AFTER_DAYS = 7;
/**
 * The same for a business marked as in default with a funder: these files are hard to place,
 * so they are worked when there is something to do and not chased every week.
 */
export const DEFAULT_QUIET_AFTER_DAYS = 30;

/** How long a deal may sit still before it is chased. */
export const quietAfterDays = (defaulted: boolean | undefined) =>
  defaulted ? DEFAULT_QUIET_AFTER_DAYS : QUIET_AFTER_DAYS;

/** Stages where silence means a rep should chase a lender or the merchant. */
export const QUIET_STAGES: DealStage[] = [
  "SUBMITTED",
  "OFFERS_RECEIVED",
  "OFFER_ACCEPTED",
  "STIPS",
  "CONTRACT_OUT",
];

export interface QuietInput {
  stage: DealStage;
  stageChangedAt: Date;
  /** Newest email, note or call on the deal. */
  lastActivityAt: Date | null;
  /** Newest submission sent to a lender. */
  lastSentAt: Date | null;
  /** The business is marked as in default with a funder: chased after 30 days, not 7. */
  defaulted?: boolean;
}

/**
 * How many days the deal has been quiet, or null when it is moving or not in a stage where
 * silence matters. "Quiet" = nothing happened since the later of the stage change, the last
 * activity and the last submission.
 */
export function quietDays(d: QuietInput, now = new Date()): number | null {
  if (!QUIET_STAGES.includes(d.stage)) return null;
  const last = Math.max(
    d.stageChangedAt.getTime(),
    d.lastActivityAt?.getTime() ?? 0,
    d.lastSentAt?.getTime() ?? 0,
  );
  const days = Math.floor((now.getTime() - last) / 86_400_000);
  return days >= quietAfterDays(d.defaulted) ? days : null;
}

/** Who to chase, by stage. */
export function quietAdvice(stage: DealStage): string {
  switch (stage) {
    case "SUBMITTED":
      return "Follow up with the lenders that have not answered, or send to more.";
    case "OFFERS_RECEIVED":
      return "Call the merchant: accept an offer, counter, or close the deal.";
    case "OFFER_ACCEPTED":
    case "CONTRACT_OUT":
      return "Chase the lender for contracts and the merchant for the signature.";
    case "STIPS":
      return "Get the stips from the merchant and send them to the lender.";
    default:
      return "Follow up.";
  }
}

/**
 * Records a `deal_quiet` event on every deal that just went quiet (and again every
 * QUIET_AFTER_DAYS while it stays quiet; every 30 days for a business in default), so the board, the deal page and Telegram can say so.
 * Returns how many events were recorded.
 */
export async function markQuietDeals(
  prisma: PrismaClient,
  tenantId: string,
  now = new Date(),
): Promise<number> {
  const deals = await prisma.deal.findMany({
    where: { tenantId, stage: { in: QUIET_STAGES } },
    select: {
      id: true,
      stage: true,
      stageChangedAt: true,
      merchant: { select: { defaultedAt: true } },
      activities: { select: { occurredAt: true }, orderBy: { occurredAt: "desc" }, take: 1 },
      submissions: { select: { sentAt: true }, orderBy: { sentAt: "desc" }, take: 1 },
      events: {
        where: { type: "deal_quiet" },
        select: { createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });
  let n = 0;
  for (const d of deals) {
    const defaulted = !!d.merchant.defaultedAt;
    const days = quietDays(
      {
        stage: d.stage,
        stageChangedAt: d.stageChangedAt,
        lastActivityAt: d.activities[0]?.occurredAt ?? null,
        lastSentAt: d.submissions[0]?.sentAt ?? null,
        defaulted,
      },
      now,
    );
    if (days === null) continue;
    const lastNudge = d.events[0]?.createdAt.getTime() ?? 0;
    if (now.getTime() - lastNudge < quietAfterDays(defaulted) * 86_400_000) continue;
    await prisma.dealEvent.create({
      data: {
        dealId: d.id,
        type: "deal_quiet",
        actorType: "system",
        payload: {
          days,
          stage: d.stage,
          advice: quietAdvice(d.stage),
          ...(defaulted ? { defaulted } : {}),
        },
      },
    });
    n++;
  }
  return n;
}
