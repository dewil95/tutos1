import type { ScrubReport } from "./scrub";

/**
 * The chance a lender makes an offer on a deal, from what that lender did with earlier files.
 *
 * Replayed on 147 shopped deals (1,539 answers), using only earlier deals as history, this put
 * a lender that approved ahead of one that declined 79% of the time; the lender sheet's fit
 * score managed 56%. The sheet's fit and the reasons lenders give for declining were both
 * tried on top and added nothing, so the record alone decides the order.
 */

/** The facts of a deal that files are compared on. */
export type FactKey =
  "grade" | "revenue" | "positions" | "negativeDays" | "nsf" | "holdback" | "trend";
export const FACT_KEYS: FactKey[] = [
  "grade",
  "revenue",
  "positions",
  "negativeDays",
  "nsf",
  "holdback",
  "trend",
];
/** Each fact as a band ("revenue": "20-35k"); a fact that is not known is left out. */
export type DealFacts = Partial<Record<FactKey, string>>;

/** Files are compared by how many advances the merchant already has: 0, 1, 2, or 3 and more. */
export function positionBucket(positions: number): string {
  return positions >= 3 ? "3+" : String(Math.max(0, positions));
}

export function dealFacts(input: {
  paperGrade: string | null;
  avgMonthlyTrueRevenue: number | null;
  existingPositions: number;
  /** The bank scrub's report, when statements have been analysed. */
  report?: ScrubReport | null;
  nsfPer90Days?: number | null;
  revenueTrend?: number | null;
}): DealFacts {
  const facts: DealFacts = { positions: positionBucket(input.existingPositions) };
  if (input.paperGrade && /^[ABCD]$/.test(input.paperGrade)) facts.grade = input.paperGrade;
  const r = input.avgMonthlyTrueRevenue;
  if (r != null)
    facts.revenue =
      r < 20_000
        ? "<20k"
        : r < 35_000
          ? "20-35k"
          : r < 60_000
            ? "35-60k"
            : r < 120_000
              ? "60-120k"
              : "120k+";
  const report = input.report;
  if (report && Array.isArray(report.months) && report.months.length) {
    const negative = report.months
      .filter((m) => m.month === report.latestMonth)
      .reduce((n, m) => n + (m.negativeDays ?? 0), 0);
    facts.negativeDays = negative === 0 ? "0" : negative < 3 ? "1-2" : "3+";
    facts.holdback = (report.holdbackBurdenPct ?? 0) >= 0.2 ? "20%+" : "<20%";
  }
  if (input.nsfPer90Days != null) facts.nsf = input.nsfPer90Days >= 15 ? "heavy" : "ok";
  if (input.revenueTrend != null) facts.trend = input.revenueTrend < -0.1 ? "falling" : "steady";
  return facts;
}

/** A fact in words that finish "approved 2 of 9 …". */
export function factLabel(key: FactKey, value: string): string {
  switch (key) {
    case "grade":
      return `on grade ${value} files`;
    case "revenue":
      return value === "<20k"
        ? "under $20K a month"
        : value === "120k+"
          ? "at $120K a month or more"
          : `at $${value.replace("k", "K").replace("-", "K to $")} a month`;
    case "positions":
      return value === "0"
        ? "with no positions"
        : value === "1"
          ? "with 1 position"
          : `with ${value} positions`;
    case "negativeDays":
      return value === "0"
        ? "with no negative days"
        : value === "1-2"
          ? "with 1 or 2 negative days"
          : "with 3 or more negative days";
    case "nsf":
      return value === "heavy" ? "with heavy NSFs" : "with few NSFs";
    case "holdback":
      return value === "20%+"
        ? "with advances taking 20% or more of revenue"
        : "with advances taking under 20% of revenue";
    case "trend":
      return value === "falling" ? "with falling revenue" : "with steady revenue";
  }
}

export interface Tally {
  /** Files the lender approved or declined. */
  answered: number;
  approved: number;
}
/** A lender's answers: all of them, and those on files that share a fact with this deal. */
export interface OfferRecord extends Tally {
  like?: Partial<Record<FactKey, Tally>>;
}

const logit = (p: number) => Math.log(p / (1 - p));
const unlogit = (z: number) => 1 / (1 + Math.exp(-z));
/** A lender with no record counts as this many files at the average rate. */
const PRIOR_FILES = 5;
/** Files like this one, weighed against this many at the rate expected for the lender. */
const PRIOR_LIKE = 6;
/** The facts overlap (bad balances and a low grade travel together), so each counts for half. */
const OVERLAP = 0.5;
/**
 * The raw figure is too sure of itself at both ends (replay: it said 61% where 45% happened,
 * 1% where 7% did). Pulled this far back toward the average, it matches what happened.
 */
const CAUTION = 0.6;

/** Every lender's answers added up: the average a single lender is measured against. */
export function marketRecord(records: Iterable<OfferRecord | undefined>): OfferRecord {
  const all: OfferRecord = { answered: 0, approved: 0, like: {} };
  for (const r of records) {
    if (!r) continue;
    all.answered += r.answered;
    all.approved += r.approved;
    for (const key of FACT_KEYS) {
      const t = r.like?.[key];
      if (!t) continue;
      const sum = (all.like![key] ??= { answered: 0, approved: 0 });
      sum.answered += t.answered;
      sum.approved += t.approved;
    }
  }
  return all;
}

/** How far one fact of the deal moves a lender's chance (log-odds; below zero: against). */
export function factPull(
  lender: OfferRecord | undefined,
  market: OfferRecord,
  key: FactKey,
): number {
  const all = market.like?.[key];
  if (!all || !all.answered) return 0;
  const base = (market.approved + 1) / (market.answered + PRIOR_FILES);
  const own =
    ((lender?.approved ?? 0) + PRIOR_FILES * base) / ((lender?.answered ?? 0) + PRIOR_FILES);
  const everyone = (all.approved + 2 * base) / (all.answered + 2);
  const expected = unlogit(logit(own) + logit(everyone) - logit(base));
  const mine = lender?.like?.[key] ?? { answered: 0, approved: 0 };
  const seen = (mine.approved + PRIOR_LIKE * expected) / (mine.answered + PRIOR_LIKE);
  return OVERLAP * (logit(seen) - logit(own));
}

/**
 * The chance of an offer, 0 to 1. Starts from the lender's own approval rate (a lender with
 * few answers stays near the average), then moves for each fact of the deal by what the lender
 * did with files that share it; where it has seen few such files, by what all lenders did.
 */
export function offerChance(lender: OfferRecord | undefined, market: OfferRecord): number {
  const base = (market.approved + 1) / (market.answered + PRIOR_FILES);
  const own =
    ((lender?.approved ?? 0) + PRIOR_FILES * base) / ((lender?.answered ?? 0) + PRIOR_FILES);
  let z = logit(own);
  for (const key of FACT_KEYS) z += factPull(lender, market, key);
  return unlogit(logit(base) + CAUTION * (z - logit(base)));
}
