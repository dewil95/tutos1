import type { PaperGrade } from "./qualification";
import {
  FACT_KEYS,
  factLabel,
  factPull,
  marketRecord,
  offerChance,
  type DealFacts,
  type FactKey,
  type OfferRecord,
  type Tally,
} from "./offerChance";
import { WEAK_SPOT_LABEL, type WeakSpot } from "./weakSpots";

export { positionBucket } from "./offerChance";

/** Structural mirror of the FunderProgram row (docs/funder-appetite-matrix.csv). */
export interface FunderProgramRule {
  programId: string;
  funderName: string;
  programName: string;
  paperGrades: string[];
  minMonthlyRevenue: number | null;
  /** A different revenue minimum for some positions, e.g. { "1st": 100000 }; others use minMonthlyRevenue. */
  minRevenueByPosition?: Record<string, number>;
  minTimeInBusinessMonths: number | null;
  minFico: number | null;
  maxExistingPositions: number | null;
  positionAppetite: string[]; // "1st" | "2nd" | ...
  /** The position the lender prefers (ranking hint), e.g. ["2nd"]; empty = no preference. */
  preferredPositions: string[];
  minAdvance: number | null;
  maxAdvance: number | null;
  allowedStates: string[]; // empty = all
  excludedStates: string[];
  excludedNaics: string[];
  /** Industries not funded, as words matched against the merchant's industry. */
  excludedIndustries: string[];
  isActive: boolean;
}

export interface DealProfile {
  /** null until statements are analysed; grade rules are then skipped. */
  paperGrade: PaperGrade | null;
  /** null until statements are analysed (or typed in); revenue rules are then skipped. */
  avgMonthlyTrueRevenue: number | null;
  timeInBusinessMonths: number | null;
  ficoEstimate: number | null;
  existingPositions: number;
  requestedAmount: number | null;
  state: string | null;
  naics: string | null;
  /** The merchant's industry as typed or read from the application. */
  industry: string | null;
  /** What the bank scrub saw that lenders decline on (balances, recent funding, debt, falling revenue). */
  weakSpots?: WeakSpot[];
  /** The deal in bands, for comparing it with files lenders have already answered. */
  facts?: DealFacts;
}

/** Whether a lender's restricted industry (a word or two) describes this merchant's industry. */
export function industryRestricted(industry: string | null, excluded: string[]): string | null {
  const ind = industry?.trim().toLowerCase();
  if (!ind) return null;
  return (
    excluded.find((word) => {
      const w = word.trim().toLowerCase();
      return !!w && (ind.includes(w) || (ind.length >= 4 && w.includes(ind)));
    }) ?? null
  );
}

export interface FunderMatch {
  programId: string;
  funderName: string;
  programName: string;
  eligible: boolean;
  failedRules: string[];
  /** Sheet limits this deal is outside of that the lender's own approvals have gone past. */
  waivedRules: string[];
}

const ORDINALS = ["1st", "2nd", "3rd", "4th", "5th"];

/** The monthly revenue a lender asks for on this position (some ask for more on a 1st or 2nd). */
export function revenueMinimum(
  p: Pick<FunderProgramRule, "minMonthlyRevenue" | "minRevenueByPosition">,
  position: string,
): number | null {
  return p.minRevenueByPosition?.[position] ?? p.minMonthlyRevenue;
}

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/**
 * The lender sheet's rules. State, industry, time in business, credit score, a minimum advance
 * and a revenue minimum set for one position always rule a lender out. The general revenue
 * minimum, the positions it takes and its largest advance stop ruling it out once the lender
 * itself has approved a file past that limit: of 287 past approvals, 103 came from lenders the
 * sheet ruled out. The paper grade is Ascend's own measure and rules nobody out (lenders the
 * sheet excluded on grade approved 29% of those files; the average is 19%).
 */
export function matchFunders(
  deal: DealProfile,
  programs: FunderProgramRule[],
  history: Record<string, LenderHistory> = {},
): FunderMatch[] {
  const nextPosition = ORDINALS[Math.min(deal.existingPositions, ORDINALS.length - 1)]!;
  return programs
    .filter((p) => p.isActive)
    .map((p) => {
      const failed: string[] = [];
      const waived: string[] = [];
      const h = history[p.programId];
      const minRevenue = revenueMinimum(p, nextPosition);
      const forPosition = p.minRevenueByPosition?.[nextPosition] != null;
      if (
        minRevenue !== null &&
        deal.avgMonthlyTrueRevenue !== null &&
        deal.avgMonthlyTrueRevenue < minRevenue
      ) {
        const lowest = h?.minRevenueApproved;
        // Close to the lowest revenue it has approved, and not under half of what it asks for.
        if (
          !forPosition &&
          lowest != null &&
          deal.avgMonthlyTrueRevenue >= 0.9 * lowest &&
          deal.avgMonthlyTrueRevenue >= 0.5 * minRevenue
        )
          waived.push(`sheet minimum ${usd(minRevenue)}, but it approved a file at ${usd(lowest)}`);
        else
          failed.push(
            `revenue below $${minRevenue.toLocaleString()}${forPosition ? ` for a ${nextPosition} position` : ""}`,
          );
      }
      if (
        p.minTimeInBusinessMonths !== null &&
        deal.timeInBusinessMonths !== null &&
        deal.timeInBusinessMonths < p.minTimeInBusinessMonths
      )
        failed.push(`TIB below ${p.minTimeInBusinessMonths} months`);
      if (p.minFico !== null && deal.ficoEstimate !== null && deal.ficoEstimate < p.minFico)
        failed.push(`FICO below ${p.minFico}`);
      const tooMany =
        p.maxExistingPositions !== null && deal.existingPositions > p.maxExistingPositions
          ? `more than ${p.maxExistingPositions} existing positions`
          : p.positionAppetite.length && !p.positionAppetite.includes(nextPosition)
            ? `does not fund ${nextPosition} position`
            : null;
      if (tooMany) {
        const most = h?.maxPositionsApproved;
        if (most != null && deal.existingPositions <= most)
          waived.push(
            `sheet says ${tooMany.replace("does not fund", "no")}, but it approved a file with ${most} position${most === 1 ? "" : "s"}`,
          );
        else failed.push(tooMany);
      }
      if (deal.requestedAmount !== null) {
        if (p.minAdvance !== null && deal.requestedAmount < p.minAdvance)
          failed.push(`requested below min advance $${p.minAdvance.toLocaleString()}`);
        if (p.maxAdvance !== null && deal.requestedAmount > p.maxAdvance) {
          const most = h?.maxRequestApproved;
          if (most != null && deal.requestedAmount <= most)
            waived.push(
              `sheet maximum ${usd(p.maxAdvance)}, but it approved a file asking ${usd(most)}`,
            );
          else failed.push(`requested above max advance $${p.maxAdvance.toLocaleString()}`);
        }
      }
      if (deal.state) {
        const st = deal.state.toUpperCase();
        if (
          p.allowedStates.length &&
          !p.allowedStates.includes("ALL") &&
          !p.allowedStates.includes(st)
        )
          failed.push(`state ${st} not allowed`);
        if (p.excludedStates.includes(st)) failed.push(`state ${st} excluded`);
      }
      if (deal.naics && p.excludedNaics.some((prefix) => deal.naics!.startsWith(prefix)))
        failed.push(`industry ${deal.naics} excluded`);
      const restricted = industryRestricted(deal.industry, p.excludedIndustries);
      if (restricted) failed.push(`does not fund ${restricted}`);

      return {
        programId: p.programId,
        funderName: p.funderName,
        programName: p.programName,
        eligible: failed.length === 0,
        failedRules: failed,
        waivedRules: waived,
      };
    });
}

/** What happened the last times this lender saw Ascend's files. */
export interface LenderHistory {
  submitted: number;
  approved: number;
  declined: number;
  /** Its answers on files that share each fact with the deal being shopped. */
  like?: Partial<Record<FactKey, Tally>>;
  /** Most existing positions on a file this lender approved (null: never approved one). */
  maxPositionsApproved?: number | null;
  /** Lowest monthly revenue on a file this lender approved. */
  minRevenueApproved?: number | null;
  /** Largest requested amount on a file this lender approved. */
  maxRequestApproved?: number | null;
  /** Files sent more than a week ago, and how many of those the lender never answered. */
  settled?: number;
  silent?: number;
  /** How many files this lender declined for each kind of reason ("BAD_BALANCES": 12). */
  declinedFor?: Record<string, number>;
}

/** One file a lender was sent, with the facts of that deal. */
export interface PastSubmission {
  funderId: string;
  status: string;
  sentAt: Date | null;
  /** For a decline: the kinds of reason given ("BAD_BALANCES"), each once. */
  declineKinds: string[];
  facts: DealFacts;
  positions: number;
  revenue: number | null;
  requested: number | null;
}

/**
 * What each lender did with the files it was sent, counted against the deal being shopped:
 * its answers overall, its answers on files that share a fact with this deal, and the furthest
 * it has gone when approving (lowest revenue, most positions, largest request).
 */
export function tallyHistory(
  rows: PastSubmission[],
  facts: DealFacts,
  now = Date.now(),
): Record<string, LenderHistory> {
  const out: Record<string, LenderHistory> = {};
  const weekAgo = now - 7 * 86_400_000;
  for (const r of rows) {
    const h = (out[r.funderId] ??= {
      submitted: 0,
      approved: 0,
      declined: 0,
      like: {},
      settled: 0,
      silent: 0,
      declinedFor: {},
    });
    h.submitted++;
    const approved = r.status === "APPROVED";
    if (approved || r.status === "DECLINED") {
      for (const key of FACT_KEYS) {
        if (facts[key] == null || r.facts[key] !== facts[key]) continue;
        const t = (h.like![key] ??= { answered: 0, approved: 0 });
        t.answered++;
        if (approved) t.approved++;
      }
    }
    if (r.sentAt && r.sentAt.getTime() < weekAgo) {
      h.settled!++;
      if (r.status === "SENT") h.silent!++;
    }
    if (approved) {
      h.approved++;
      h.maxPositionsApproved = Math.max(h.maxPositionsApproved ?? 0, r.positions);
      if (r.revenue != null)
        h.minRevenueApproved = Math.min(h.minRevenueApproved ?? Infinity, r.revenue);
      if (r.requested != null)
        h.maxRequestApproved = Math.max(h.maxRequestApproved ?? 0, r.requested);
    }
    if (r.status === "DECLINED") {
      h.declined++;
      for (const k of new Set(r.declineKinds)) h.declinedFor![k] = (h.declinedFor![k] ?? 0) + 1;
    }
  }
  return out;
}

/** A lender has to have passed for a reason this often before it is mentioned on a deal. */
const HABIT = 3;
/** A lender has to have answered this many files like the deal before they are quoted. */
const ENOUGH = 3;

export interface RankedFunder extends FunderMatch {
  /**
   * "record": score is the chance of an offer in percent, from lenders' answers so far.
   * "sheet": nobody has answered a file yet, so score is the fit against the lender sheet.
   */
  basis: "record" | "sheet";
  /** 0–100; eligible lenders always rank above ineligible ones. */
  score: number;
  /** Plain-language reasons shown next to the lender. */
  reasons: string[];
}

/** How comfortably a deal sits inside what the sheet says a lender takes, 0 to 100. */
function sheetFit(p: FunderProgramRule, deal: DealProfile): number {
  const next = ORDINALS[Math.min(deal.existingPositions, ORDINALS.length - 1)]!;
  let score = 50;
  const minRevenue = revenueMinimum(p, next);
  if (minRevenue && deal.avgMonthlyTrueRevenue !== null) {
    const headroom = deal.avgMonthlyTrueRevenue / minRevenue - 1;
    if (headroom >= 0) score += Math.min(15, headroom * 15);
  }
  if (p.maxExistingPositions !== null) {
    const spare = p.maxExistingPositions - deal.existingPositions;
    if (spare >= 0) score += Math.min(10, spare * 5);
  }
  if (p.positionAppetite.includes(next)) score += 5;
  if (p.preferredPositions.length) score += p.preferredPositions.includes(next) ? 8 : -3;
  if (deal.paperGrade && p.paperGrades.includes(deal.paperGrade)) score += 5;
  if (
    deal.requestedAmount !== null &&
    p.maxAdvance !== null &&
    deal.requestedAmount <= p.maxAdvance
  )
    score += 3;
  return Math.max(0, Math.min(100, score));
}

/** A lender's answers, with only the facts this deal is known by. */
const record = (h: LenderHistory | undefined, facts: DealFacts): OfferRecord | undefined =>
  h && {
    answered: h.approved + h.declined,
    approved: h.approved,
    like: Object.fromEntries(
      FACT_KEYS.filter((k) => facts[k] != null).map((k) => [k, h.like?.[k]]),
    ),
  };

/**
 * Orders lenders for a deal by the chance of an offer (offerChance), lenders the sheet rules
 * out last, and says what each figure rests on. Until a lender has answered a file there is
 * nothing to learn from, and the order is the fit against the sheet. The rep still picks.
 */
export function rankFunders(
  deal: DealProfile,
  programs: FunderProgramRule[],
  history: Record<string, LenderHistory> = {},
): RankedFunder[] {
  const byId = new Map(programs.map((p) => [p.programId, p]));
  const facts = deal.facts ?? {};
  const market = marketRecord(Object.values(history).map((h) => record(h, facts)));
  const basis = market.answered > 0 ? "record" : "sheet";
  const ranked = matchFunders(deal, programs, history).map((m) => {
    const fit = sheetFit(byId.get(m.programId)!, deal);
    const h = history[m.programId];
    const mine = record(h, facts);
    const reasons: string[] = [...m.failedRules];
    let chance = offerChance(mine, market);

    if (basis === "record") {
      if (mine?.answered) reasons.push(`approved ${mine.approved} of ${mine.answered} answered`);
      else reasons.push("no answers from this lender yet");
      // The two facts of this deal that move this lender most, where it has seen enough files.
      const told = FACT_KEYS.filter((key) => (mine?.like?.[key]?.answered ?? 0) >= ENOUGH)
        .map((key) => ({ key, pull: factPull(mine, market, key) }))
        .filter((f) => Math.abs(f.pull) >= 0.1)
        .sort((a, b) => Math.abs(b.pull) - Math.abs(a.pull))
        .slice(0, 2);
      for (const { key } of told) {
        const t = mine!.like![key]!;
        reasons.push(`approved ${t.approved} of ${t.answered} ${factLabel(key, facts[key]!)}`);
      }
    }
    // A lender that rarely answers costs a slot in the send.
    if (h?.settled && h.settled >= 4 && (h.silent ?? 0) / h.settled >= 0.6) {
      chance *= 1 - (h.silent ?? 0) / h.settled / 2;
      reasons.push(`no answer on ${h.silent} of ${h.settled}`);
    }
    // What this lender has said no to, in its own words, where this deal has the same weak spot.
    for (const spot of deal.weakSpots ?? []) {
      const times = h?.declinedFor?.[spot.kind] ?? 0;
      if (times >= HABIT) reasons.push(`declined ${times} files for ${WEAK_SPOT_LABEL[spot.kind]}`);
    }
    reasons.push(...m.waivedRules);
    const score = Math.round(basis === "record" ? chance * 100 : fit);
    return { ...m, basis, score, reasons, fit } satisfies RankedFunder & { fit: number };
  });
  return ranked
    .sort(
      (a, b) =>
        Number(b.eligible) - Number(a.eligible) ||
        b.score - a.score ||
        b.fit - a.fit ||
        a.funderName.localeCompare(b.funderName),
    )
    .map(({ fit: _fit, ...r }) => r);
}
