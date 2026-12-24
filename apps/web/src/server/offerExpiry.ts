import type { FunderReply } from "@mca/ai";
import type { DealStage, Prisma, PrismaClient } from "@mca/db";
import { loggedActivityIds, repliesFor } from "./replies";

/** An offer whose lender gave no end date is good for this many days. */
export const OFFER_VALID_DAYS = 30;
const DAY = 86_400_000;
/** A date further out than this is a misread (a contract term, a renewal date), not an expiry. */
const MAX_VALID_DAYS = 120;

/**
 * Offers expire while the deal is being shopped. Once the merchant has accepted one and the
 * deal is in contracts or funded, the lenders' answers stay as they are.
 */
const EXPIRING_STAGES: DealStage[] = ["SUBMITTED", "OFFERS_RECEIVED"];
/** A lender that has moved to contracts or funding is past the offer. */
const PAST_OFFER = new Set<FunderReply["intent"]>([
  "CONTRACT_SENT",
  "CONTRACT_SIGNED",
  "FUNDING_CALL",
  "FUNDED",
]);

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";

/** The lender's own words: what it wrote above the quoted history of the thread. */
function ownText(body: string): string {
  return body.split(/\n\s*On .{5,120}wrote:|\n\s*From: |\n-{3,} ?Original Message/i)[0] ?? "";
}

/** The end of that calendar day on the US east coast, whatever the season (05:00 UTC next day). */
const endOfDay = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d + 1, 5));

/** A date written without a year is the next one on or after the offer. */
function withYear(m: number, d: number, year: number | null, from: Date): Date | null {
  if (m < 0 || m > 11 || d < 1 || d > 31) return null;
  if (year !== null) return endOfDay(year < 100 ? 2000 + year : year, m, d);
  const y = from.getUTCFullYear();
  const thisYear = endOfDay(y, m, d);
  return thisYear.getTime() >= from.getTime() ? thisYear : endOfDay(y + 1, m, d);
}

/**
 * The date a lender gave for the end of its offer, read from its own words: "Valid until
 * December 12, 2026", "Expires 12/31/2026", "good for 15 days", "expires in 48 hours". Null
 * when it gave none, or when what was read is in the past or implausibly far away.
 */
export function statedExpiry(body: string | null | undefined, offeredAt: Date): Date | null {
  const text = ownText(body ?? "");
  const lead =
    "(?:valid|good|expir\\w*|expiration(?: date)?)\\s*(?:is|on|by|until|through|thru|till|:|-)?\\s*(?:on|by|until|through|thru|till)?\\s*";
  let found: Date | null = null;
  const named = new RegExp(`${lead}${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`, "i");
  const numeric = new RegExp(`${lead}(\\d{1,2})/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?(?![\\d/])`, "i");
  const span =
    /(?:valid|good|expir\w*)\s*(?:for|in|within|after)\s*(\d{1,3})\s*(business |calendar )?(day|hour)s?/i;
  const a = named.exec(text);
  const b = numeric.exec(text);
  const c = span.exec(text);
  if (a) {
    const month = MONTHS.indexOf(a[1]!.slice(0, 3).toLowerCase());
    found = withYear(month, Number(a[2]), a[3] ? Number(a[3]) : null, offeredAt);
  } else if (b) {
    found = withYear(Number(b[1]) - 1, Number(b[2]), b[3] ? Number(b[3]) : null, offeredAt);
  } else if (c) {
    const n = Number(c[1]);
    // Business days are stretched to calendar days (5 in 7), rounded up.
    const days =
      c[3]!.toLowerCase() === "hour"
        ? n / 24
        : c[2]?.startsWith("business")
          ? Math.ceil((n * 7) / 5)
          : n;
    found = new Date(offeredAt.getTime() + days * DAY);
  }
  if (!found) return null;
  const ahead = found.getTime() - offeredAt.getTime();
  return ahead > 0 && ahead <= MAX_VALID_DAYS * DAY ? found : null;
}

/**
 * When an offer ends: the lender's own date when it gave one, otherwise 30 days after the
 * offer. A rep saying "still valid" (keptAt) starts a fresh 30 days from then.
 */
export function offerExpiresAt(
  offeredAt: Date,
  body: string | null | undefined,
  keptAt: Date | null = null,
): { at: Date; stated: boolean } {
  if (keptAt && keptAt.getTime() > offeredAt.getTime())
    return { at: new Date(keptAt.getTime() + OFFER_VALID_DAYS * DAY), stated: false };
  const stated = statedExpiry(body, offeredAt);
  return stated
    ? { at: stated, stated: true }
    : { at: new Date(offeredAt.getTime() + OFFER_VALID_DAYS * DAY), stated: false };
}

/**
 * Marks as expired every offer whose time has run out, on deals still being shopped. The
 * lender's answer and its terms stay on the submission (the record of who offered what); a new
 * offer from the lender makes it live again. Returns how many were marked.
 */
export async function expireOffers(
  prisma: PrismaClient,
  tenantId: string,
  now = new Date(),
): Promise<number> {
  const subs = await prisma.submission.findMany({
    where: { status: "APPROVED", deal: { tenantId, stage: { in: EXPIRING_STAGES } } },
    select: {
      id: true,
      dealId: true,
      rawStatusLog: true,
      lastFunderMessageAt: true,
      funder: { select: { name: true } },
    },
  });
  if (subs.length === 0) return 0;
  const ids = [...new Set(subs.flatMap((s) => loggedActivityIds(s.rawStatusLog)))];
  const [activities, kept] = await Promise.all([
    ids.length
      ? prisma.activity.findMany({
          where: { id: { in: ids } },
          select: { id: true, occurredAt: true, aiSummary: true, body: true },
        })
      : [],
    prisma.dealEvent.findMany({
      where: { type: "offer_kept", dealId: { in: [...new Set(subs.map((s) => s.dealId))] } },
      select: { payload: true, createdAt: true },
    }),
  ]);
  let n = 0;
  for (const s of subs) {
    const thread = repliesFor(s.rawStatusLog, activities);
    if (thread[0] && PAST_OFFER.has(thread[0].r.intent)) continue;
    // The reply with the terms; an approval whose terms were not read still dates the offer.
    const offer =
      thread.find((x) => x.r.offers.length > 0) ??
      thread.find((x) => x.r.intent === "APPROVED" || x.r.intent === "OFFER_REVISED");
    const offeredAt = offer?.a.occurredAt ?? s.lastFunderMessageAt;
    if (!offeredAt) continue;
    const keptAt = kept
      .filter((e) => (e.payload as { submissionId?: string } | null)?.submissionId === s.id)
      .reduce<Date | null>((m, e) => (!m || e.createdAt > m ? e.createdAt : m), null);
    const ends = offerExpiresAt(offeredAt, offer?.a.body, keptAt);
    if (now.getTime() < ends.at.getTime()) continue;
    const best = (offer?.r.offers ?? []).reduce<number | null>(
      (m, o) => (m === null || o.advanceAmount > m ? o.advanceAmount : m),
      null,
    );
    await prisma.$transaction([
      prisma.submission.update({ where: { id: s.id }, data: { status: "EXPIRED" } }),
      prisma.dealEvent.create({
        data: {
          dealId: s.dealId,
          type: "offer_expired",
          actorType: "system",
          payload: {
            submissionId: s.id,
            funder: s.funder.name,
            offeredAt: offeredAt.toISOString(),
            expiredAt: ends.at.toISOString(),
            // Whose clock: the lender's own date, or the 30 days used when it gave none.
            stated: ends.stated,
            ...(best !== null ? { amount: best } : {}),
          } as Prisma.InputJsonObject,
        },
      }),
    ]);
    n++;
  }
  return n;
}
