import type { PaperGrade } from "./qualification";
import { WEAK_SPOT_LABEL, type WeakSpot } from "./weakSpots";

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
}

const ORDINALS = ["1st", "2nd", "3rd", "4th", "5th"];

/** The monthly revenue a lender asks for on this position (some ask for more on a 1st or 2nd). */
export function revenueMinimum(
  p: Pick<FunderProgramRule, "minMonthlyRevenue" | "minRevenueByPosition">,
  position: string,
): number | null {
  return p.minRevenueByPosition?.[position] ?? p.minMonthlyRevenue;
}

/**
 * Hard appetite filter. rankFunders() orders only the programs this returns as eligible and
 * explains why; it never re-admits a program that failed a hard rule.
 */
export function matchFunders(deal: DealProfile, programs: FunderProgramRule[]): FunderMatch[] {
  const nextPosition = ORDINALS[Math.min(deal.existingPositions, ORDINALS.length - 1)]!;
  return programs
    .filter((p) => p.isActive)
    .map((p) => {
      const failed: string[] = [];
      const minRevenue = revenueMinimum(p, nextPosition);
      const forPosition = p.minRevenueByPosition?.[nextPosition] != null;
      if (deal.paperGrade && p.paperGrades.length && !p.paperGrades.includes(deal.paperGrade))
        failed.push(`grade ${deal.paperGrade} not in ${p.paperGrades.join("/")}`);
      if (
        minRevenue !== null &&
        deal.avgMonthlyTrueRevenue !== null &&
        deal.avgMonthlyTrueRevenue < minRevenue
      )
        failed.push(
          `revenue below $${minRevenue.toLocaleString()}${forPosition ? ` for a ${nextPosition} position` : ""}`,
        );
      if (
        p.minTimeInBusinessMonths !== null &&
        deal.timeInBusinessMonths !== null &&
        deal.timeInBusinessMonths < p.minTimeInBusinessMonths
      )
        failed.push(`TIB below ${p.minTimeInBusinessMonths} months`);
      if (p.minFico !== null && deal.ficoEstimate !== null && deal.ficoEstimate < p.minFico)
        failed.push(`FICO below ${p.minFico}`);
      if (p.maxExistingPositions !== null && deal.existingPositions > p.maxExistingPositions)
        failed.push(`more than ${p.maxExistingPositions} existing positions`);
      if (p.positionAppetite.length && !p.positionAppetite.includes(nextPosition))
        failed.push(`does not fund ${nextPosition} position`);
      if (deal.requestedAmount !== null) {
        if (p.minAdvance !== null && deal.requestedAmount < p.minAdvance)
          failed.push(`requested below min advance $${p.minAdvance.toLocaleString()}`);
        if (p.maxAdvance !== null && deal.requestedAmount > p.maxAdvance)
          failed.push(`requested above max advance $${p.maxAdvance.toLocaleString()}`);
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
      };
    });
}

/** What happened the last times this lender saw Ascend's files. */
export interface LenderHistory {
  submitted: number;
  approved: number;
  declined: number;
  /** Approvals on deals of the same paper grade (when known). */
  approvedSameGrade?: number;
  submittedSameGrade?: number;
  /** Most existing positions on a file this lender approved (null: never approved one). */
  maxPositionsApproved?: number | null;
  /** Answers (approved or declined) on files with the same number of positions as this deal. */
  answeredLike?: number;
  approvedLike?: number;
  /** Files sent more than a week ago, and how many of those the lender never answered. */
  settled?: number;
  silent?: number;
  /** How many files this lender declined for each kind of reason ("BAD_BALANCES": 12). */
  declinedFor?: Record<string, number>;
}

/** A lender has to have passed for a reason this often before it counts against a deal. */
const HABIT = 3;

/** Files are compared by how many advances the merchant already has: 0, 1, 2, or 3 and more. */
export function positionBucket(positions: number): string {
  return positions >= 3 ? "3+" : String(Math.max(0, positions));
}
const bucketLabel = (positions: number) =>
  positions <= 0
    ? "no positions"
    : positions === 1
      ? "1 position"
      : `${positionBucket(positions)} positions`;

export interface RankedFunder extends FunderMatch {
  /** 0–100; eligible lenders always rank above ineligible ones. */
  score: number;
  /** Plain-language reasons shown next to the lender. */
  reasons: string[];
}

/**
 * Orders lenders for a deal: hard appetite rules first (matchFunders), then how comfortably the
 * deal clears each lender's minimums and how often that lender has approved Ascend's files.
 * Deterministic and explainable; the rep still picks.
 */
export function rankFunders(
  deal: DealProfile,
  programs: FunderProgramRule[],
  history: Record<string, LenderHistory> = {},
): RankedFunder[] {
  const byId = new Map(programs.map((p) => [p.programId, p]));
  const nextPositionIndex = Math.min(deal.existingPositions, ORDINALS.length - 1);
  const ranked = matchFunders(deal, programs).map((m): RankedFunder => {
    const p = byId.get(m.programId)!;
    const reasons: string[] = [];
    let score = 50;

    const minRevenue = revenueMinimum(p, ORDINALS[nextPositionIndex]!);
    if (minRevenue && deal.avgMonthlyTrueRevenue !== null) {
      const headroom = deal.avgMonthlyTrueRevenue / minRevenue - 1;
      if (headroom >= 0) {
        score += Math.min(15, headroom * 15);
        if (headroom >= 0.5) reasons.push("revenue well above minimum");
      }
    }
    if (p.maxExistingPositions !== null) {
      const spare = p.maxExistingPositions - deal.existingPositions;
      if (spare >= 0) score += Math.min(10, spare * 5);
      if (spare === 0) reasons.push("at max positions");
    }
    if (p.positionAppetite.includes(ORDINALS[nextPositionIndex]!)) {
      score += 5;
    }
    if (p.preferredPositions.length) {
      const next = ORDINALS[nextPositionIndex]!;
      if (p.preferredPositions.includes(next)) {
        score += 8;
        reasons.push(`prefers ${next} position`);
      } else {
        score -= 3;
        reasons.push(`prefers ${p.preferredPositions.join("/")} position`);
      }
    }
    if (deal.paperGrade && p.paperGrades.includes(deal.paperGrade)) score += 5;
    if (
      deal.requestedAmount !== null &&
      p.maxAdvance !== null &&
      deal.requestedAmount <= p.maxAdvance
    ) {
      score += 3;
    }

    const h = history[m.programId];
    if (h && h.submitted > 0) {
      // Smoothed approval rate so one result does not swing the ranking.
      const sameGrade = h.submittedSameGrade
        ? (h.approvedSameGrade ?? 0) / h.submittedSameGrade
        : null;
      const rate = (h.approved + 1) / (h.submitted + 2);
      score += (rate - 0.5) * 30 + (sameGrade !== null ? (sameGrade - 0.5) * 10 : 0);
      reasons.push(`approved ${h.approved} of ${h.submitted} sent`);
      // What it did with files like this one says more than its overall record.
      if (h.answeredLike && h.answeredLike >= 2) {
        const like = ((h.approvedLike ?? 0) + 1) / (h.answeredLike + 2);
        score += (like - 0.5) * 24;
        reasons.push(
          `approved ${h.approvedLike ?? 0} of ${h.answeredLike} with ${bucketLabel(deal.existingPositions)}`,
        );
      }
      // A lender that rarely answers costs a slot in the send.
      if (h.settled && h.settled >= 4 && (h.silent ?? 0) / h.settled >= 0.6) {
        score -= 6;
        reasons.push(`no answer on ${h.silent} of ${h.settled}`);
      }
      // Two or more approvals show what the lender actually takes.
      if (h.approved >= 2 && h.maxPositionsApproved != null) {
        if (deal.existingPositions > h.maxPositionsApproved) {
          score -= 8;
          reasons.push(`has approved up to ${h.maxPositionsApproved} positions`);
        } else if (deal.existingPositions > 0) {
          score += 4;
        }
      }
    }

    // The deal's weak spots against what this lender has said no to, in its own words.
    for (const spot of deal.weakSpots ?? []) {
      const times = h?.declinedFor?.[spot.kind] ?? 0;
      if (times < HABIT) continue;
      // Weighed by how much of what the lender answered ended that way, so a lender that sees
      // many files is not marked down for its volume: 6 points at the least, 18 at the most.
      const answered = Math.max(times, (h?.approved ?? 0) + (h?.declined ?? 0));
      score -= Math.min(18, 6 + (40 * times) / answered);
      reasons.push(`declined ${times} files for ${WEAK_SPOT_LABEL[spot.kind]}; ${spot.detail}`);
    }

    if (!m.eligible) {
      score = Math.max(0, 20 - 10 * m.failedRules.length);
      reasons.unshift(...m.failedRules);
    }
    return { ...m, score: Math.round(Math.max(0, Math.min(100, score))), reasons };
  });
  return ranked.sort(
    (a, b) =>
      Number(b.eligible) - Number(a.eligible) ||
      b.score - a.score ||
      a.funderName.localeCompare(b.funderName),
  );
}
