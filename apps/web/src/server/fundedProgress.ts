import type { OfferOption } from "@mca/ai";
import type { PrismaClient } from "@mca/db";
import { latestOffer, loggedActivityIds, repliesFor } from "./replies";

/** How far paid a funded deal has to be for the renewal call: each mark is announced once. */
export const RENEWAL_MARKS = [40, 50, 60, 70, 100] as const;
export const RENEWAL_MARK = "renewal_mark";
export const FREQUENCIES = ["DAILY", "WEEKLY", "BIWEEKLY", "MONTHLY"] as const;
export type Frequency = (typeof FREQUENCIES)[number];
const isFrequency = (v: unknown): v is Frequency => FREQUENCIES.includes(v as Frequency);
const DAY = 86_400_000;

/** What the team typed about the funding (any of it may be missing). */
export interface SavedFunding {
  fundedAt: Date | null;
  amount: number | null;
  payback: number | null;
  payment: number | null;
  frequency: string | null;
  lender: string | null;
}

/** The accepted terms recorded when contracts were requested. */
export interface SoldTerms {
  amount: number | null;
  factor: number | null;
  termDays: number | null;
}

/** The terms a funded deal is being paid back on, as far as they are known. */
export interface FundedTerms {
  fundedAt: Date;
  amount: number | null;
  payback: number | null;
  payment: number | null;
  frequency: Frequency | null;
  /** How many payments the advance takes, when a term is known and no payment amount. */
  payments: number | null;
  lender: string | null;
  /** Some of it was worked out from the lender's offer or the contract request, not typed in. */
  guessed: boolean;
}

interface FundedFile {
  status: string;
  rawStatusLog: unknown;
  funderName?: string | null;
}

const CONTRACT_INTENTS = ["FUNDED", "FUNDING_CALL", "CONTRACT_SIGNED", "CONTRACT_SENT"];

/**
 * The funded terms: what the team typed first, then the lender's "funded" email, the terms sold
 * to the merchant when contracts were requested, and the lender's offer. The lender is the one
 * that sent a funding or contract email; with none of those and several offers, no lender is
 * guessed.
 */
export function fundedTerms<A extends { id: string; occurredAt: Date; aiSummary: unknown }>(
  saved: SavedFunding,
  sold: SoldTerms,
  stageChangedAt: Date,
  files: FundedFile[],
  replies: A[],
): FundedTerms {
  const threads = files
    .filter((f) => f.status === "APPROVED")
    .map((f) => ({ f, thread: repliesFor(f.rawStatusLog, replies) }));
  const byName = saved.lender
    ? threads.find((t) => t.f.funderName?.toLowerCase() === saved.lender!.toLowerCase())
    : undefined;
  let chosen = byName;
  for (const intent of CONTRACT_INTENTS) {
    chosen ??= threads.find((t) => t.thread.some((x) => x.r.intent === intent));
  }
  if (!chosen && threads.length === 1) chosen = threads[0];

  const fundedReply = chosen?.thread.find((x) => x.r.intent === "FUNDED");
  const fundedAmount = fundedReply?.r.funded.amount ?? null;
  const options: OfferOption[] = chosen
    ? (latestOffer(chosen.f.rawStatusLog, replies)?.r.offers ?? [])
    : [];
  const target = saved.amount ?? fundedAmount ?? sold.amount;
  // The option that was funded: the one nearest the funded amount, else the largest.
  const option = options.length
    ? options.reduce((best, o) =>
        target !== null
          ? Math.abs(o.advanceAmount - target) < Math.abs(best.advanceAmount - target)
            ? o
            : best
          : o.advanceAmount > best.advanceAmount
            ? o
            : best,
      )
    : null;

  const amount = saved.amount ?? fundedAmount ?? sold.amount ?? option?.advanceAmount ?? null;
  // The offer's own figures only describe the funding when they are for the same amount.
  const same = option && amount !== null && Math.abs(option.advanceAmount - amount) < 1;
  const factor = sold.factor ?? (same ? option.factorRate : null) ?? null;
  const payback =
    saved.payback ??
    (same ? option.paybackAmount : null) ??
    (amount !== null && factor ? Math.round(amount * factor) : null);
  const payment = saved.payment ?? (same ? option.paymentAmount : null) ?? null;
  const frequency = isFrequency(saved.frequency)
    ? saved.frequency
    : ((same ? option.paymentFrequency : null) ?? null);
  const term = sold.termDays ?? (same ? option.termDays : null) ?? null;
  const count = (same ? option.numberOfPayments : null) ?? null;
  // A term in business days is that many daily payments, or a fifth as many weekly ones.
  const payments =
    count ??
    (term === null
      ? null
      : frequency === "WEEKLY"
        ? Math.ceil(term / 5)
        : frequency === "BIWEEKLY"
          ? Math.ceil(term / 10)
          : frequency === "MONTHLY"
            ? Math.ceil(term / 21)
            : term);
  const typed =
    saved.fundedAt !== null &&
    saved.payback !== null &&
    saved.payment !== null &&
    isFrequency(saved.frequency);
  return {
    fundedAt: saved.fundedAt ?? fundedReply?.a.occurredAt ?? stageChangedAt,
    amount,
    payback,
    payment,
    frequency,
    payments,
    lender: saved.lender ?? chosen?.f.funderName ?? null,
    guessed: !typed,
  };
}

/** A calendar day on the US east coast, as a UTC midnight. */
function easternDay(d: Date): number {
  const [y, m, day] = d
    .toLocaleDateString("en-CA", { timeZone: "America/New_York" })
    .split("-")
    .map(Number);
  return Date.UTC(y!, m! - 1, day!);
}

/** Business days (Monday to Friday; bank holidays are not known) after `from`, through `to`. */
export function businessDaysAfter(from: Date, to: Date): number {
  const start = easternDay(from);
  const end = easternDay(to);
  if (end <= start) return 0;
  const days = Math.round((end - start) / DAY);
  const weeks = Math.floor(days / 7);
  let n = weeks * 5;
  for (let i = 1; i <= days - weeks * 7; i++) {
    const dow = new Date(start + (weeks * 7 + i) * DAY).getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
  }
  return n;
}

/** The date `n` business days after `from`. */
function addBusinessDays(from: Date, n: number): Date {
  let t = easternDay(from);
  let left = n;
  while (left > 0) {
    t += DAY;
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) left--;
  }
  return new Date(t + 17 * 3_600_000); // midday on the east coast
}

/** Payments that have come due since the funding: the first one the next business day. */
export function paymentsDue(fundedAt: Date, frequency: Frequency, now: Date): number {
  const days = Math.max(0, Math.round((easternDay(now) - easternDay(fundedAt)) / DAY));
  switch (frequency) {
    case "DAILY":
      return businessDaysAfter(fundedAt, now);
    case "WEEKLY":
      return Math.floor(days / 7);
    case "BIWEEKLY":
      return Math.floor(days / 14);
    case "MONTHLY":
      return Math.floor(days / 30.44);
  }
}

export interface FundedProgress {
  /** Estimated percent of the payback paid, 0 to 100. */
  pct: number;
  /** Estimated dollars paid and left; null when the payback is not known. */
  paid: number | null;
  remaining: number | null;
  /** The highest renewal mark reached, and the next one. */
  mark: number | null;
  nextMark: number | null;
  /** When the last payment is due at this pace. */
  payoffAt: Date | null;
  /** Payments were taken as daily because the frequency is not known. */
  assumedDaily: boolean;
}

/**
 * An estimate of how much of a funded deal is paid: every payment since the funding is taken
 * as made, on time. It is a guess (no bank feed, no holidays, no missed payments); null when
 * neither a payment and payback nor a number of payments is known.
 */
export function fundedProgress(t: FundedTerms, now = new Date()): FundedProgress | null {
  const frequency = t.frequency ?? "DAILY";
  const due = paymentsDue(t.fundedAt, frequency, now);
  let share: number;
  let total: number;
  if (t.payment && t.payback) {
    total = Math.ceil(t.payback / t.payment);
    share = Math.min(1, (due * t.payment) / t.payback);
  } else if (t.payments) {
    total = t.payments;
    share = Math.min(1, due / t.payments);
  } else return null;
  // 57 payments of 300 on 30,000 is 57%, not the 56.99 the division gives.
  const pct = Math.floor(share * 100 + 1e-9);
  const left = Math.max(0, total - due);
  const step = { DAILY: 1, WEEKLY: 5, BIWEEKLY: 10, MONTHLY: 21 }[frequency];
  return {
    pct,
    paid: t.payback ? Math.round(share * t.payback) : null,
    remaining: t.payback ? Math.round((1 - share) * t.payback) : null,
    mark: [...RENEWAL_MARKS].reverse().find((m) => pct >= m) ?? null,
    nextMark: RENEWAL_MARKS.find((m) => pct < m) ?? null,
    payoffAt: left === 0 ? null : addBusinessDays(now, left * step),
    assumedDaily: t.frequency === null,
  };
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** The funding columns of a deal, as numbers. */
export function savedFunding(d: {
  fundedAt: Date | null;
  fundedAmount: unknown;
  fundedPayback: unknown;
  fundedPayment: unknown;
  fundedFrequency: string | null;
  fundedLender: string | null;
}): SavedFunding {
  return {
    fundedAt: d.fundedAt,
    amount: num(d.fundedAmount),
    payback: num(d.fundedPayback),
    payment: num(d.fundedPayment),
    frequency: d.fundedFrequency,
    lender: d.fundedLender,
  };
}

/**
 * Writes a "renewal mark" on the timeline (and so to Telegram) the first time a funded deal's
 * estimate passes 40, 50, 60, 70 and 100% paid. A deal already past several marks gets one line,
 * for the highest; a deal whose renewal was started gets none. Returns how many were written.
 */
export async function markRenewals(
  prisma: PrismaClient,
  tenantId: string,
  now = new Date(),
): Promise<number> {
  const deals = await prisma.deal.findMany({
    where: { tenantId, stage: { in: ["FUNDED", "RENEWAL_ELIGIBLE"] }, renewals: { none: {} } },
    select: {
      id: true,
      stageChangedAt: true,
      soldAmount: true,
      soldFactor: true,
      soldTermDays: true,
      fundedAt: true,
      fundedAmount: true,
      fundedPayback: true,
      fundedPayment: true,
      fundedFrequency: true,
      fundedLender: true,
      submissions: {
        where: { status: "APPROVED" },
        select: { status: true, rawStatusLog: true, funder: { select: { name: true } } },
      },
      events: { where: { type: RENEWAL_MARK }, select: { payload: true } },
    },
  });
  const ids = deals.flatMap((d) => d.submissions.flatMap((s) => loggedActivityIds(s.rawStatusLog)));
  const replies = ids.length
    ? await prisma.activity.findMany({
        where: { id: { in: ids }, tenantId },
        select: { id: true, occurredAt: true, aiSummary: true },
      })
    : [];
  let n = 0;
  for (const d of deals) {
    const terms = fundedTerms(
      savedFunding(d),
      { amount: num(d.soldAmount), factor: num(d.soldFactor), termDays: d.soldTermDays },
      d.stageChangedAt,
      d.submissions.map((s) => ({ ...s, funderName: s.funder.name })),
      replies,
    );
    const progress = fundedProgress(terms, now);
    if (!progress?.mark) continue;
    const told = Math.max(
      0,
      ...d.events.map((e) => Number((e.payload as { mark?: unknown } | null)?.mark) || 0),
    );
    if (progress.mark <= told) continue;
    await prisma.dealEvent.create({
      data: {
        dealId: d.id,
        type: RENEWAL_MARK,
        actorType: "system",
        payload: {
          mark: progress.mark,
          pct: progress.pct,
          ...(terms.lender ? { funder: terms.lender } : {}),
          ...(progress.remaining !== null ? { remaining: progress.remaining } : {}),
          guessed: terms.guessed,
        },
      },
    });
    n++;
  }
  return n;
}
