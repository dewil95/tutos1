import { declineCategoryFor } from "@mca/ai";
import { buildRecipients } from "@mca/connectors";
import { MIN_REQUESTED_AMOUNT } from "./applicationData";
import { asList, type Funder, type FunderProgram, type PrismaClient, type Tenant } from "@mca/db";
import {
  positionBucket,
  rankFunders,
  weakSpots,
  type DealProfile,
  type FunderProgramRule,
  type LenderHistory,
  type PaperGrade,
  type ScrubReport,
} from "@mca/domain";

import { loadPlaybook, type LenderPlaybook } from "./playbook";

export type FunderWithPrograms = Funder & { programs: FunderProgram[] };

/** The stored per-position revenue minimums as numbers; anything else is ignored. */
export function revenueByPosition(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .map(([pos, amount]) => [pos, Number(amount)] as const)
      .filter(([, amount]) => Number.isFinite(amount) && amount > 0),
  );
}

export function programRules(funders: FunderWithPrograms[]): FunderProgramRule[] {
  // Keyed by funder id: a lender with several programs is ranked by its best-fitting one.
  return funders.flatMap((f) =>
    (f.programs.length ? f.programs : [null]).map((p) => ({
      programId: f.id,
      funderName: f.name,
      programName: p?.name ?? "Core",
      paperGrades: asList(p?.paperGrades),
      minMonthlyRevenue: p?.minMonthlyRevenue ? Number(p.minMonthlyRevenue) : null,
      minRevenueByPosition: revenueByPosition(p?.minRevenueByPosition),
      minTimeInBusinessMonths: p?.minTimeInBusinessMonths ?? null,
      minFico: p?.minFico ?? null,
      maxExistingPositions: p?.maxExistingPositions ?? null,
      positionAppetite: asList(p?.positionAppetite),
      preferredPositions: asList(p?.preferredPositions),
      minAdvance: p?.minAdvance ? Number(p.minAdvance) : null,
      maxAdvance: p?.maxAdvance ? Number(p.maxAdvance) : null,
      allowedStates: asList(p?.allowedStates),
      excludedStates: asList(p?.excludedStates),
      excludedNaics: asList(p?.excludedNaics),
      excludedIndustries: asList(p?.excludedIndustries),
      isActive: p?.isActive ?? true,
    })),
  );
}

/**
 * What the team's lender sheet says about a lender, in one line for the lender list: minimum
 * monthly revenue, states it does not fund, the position it prefers, industries it avoids.
 */
export function appetiteSummary(f: FunderWithPrograms): string {
  const p = f.programs.find((x) => x.isActive) ?? f.programs[0];
  if (!p) return "";
  const parts: string[] = [];
  if (p.minMonthlyRevenue)
    parts.push(`min revenue $${Number(p.minMonthlyRevenue).toLocaleString()}`);
  for (const [pos, amount] of Object.entries(revenueByPosition(p.minRevenueByPosition)))
    parts.push(`$${amount.toLocaleString()} for a ${pos}`);
  const excluded = asList(p.excludedStates);
  if (excluded.length) parts.push(`not in ${excluded.join(", ")}`);
  const allowed = asList(p.allowedStates).filter((s) => s !== "ALL");
  if (allowed.length) parts.push(`only ${allowed.join(", ")}`);
  const preferred = asList(p.preferredPositions);
  if (preferred.length) parts.push(`prefers ${preferred.join("/")} position`);
  const industries = asList(p.excludedIndustries);
  if (industries.length) parts.push(`no ${industries.join(", ")}`);
  return parts.join(" · ");
}

/** Approval history per lender across all of the tenant's submissions. */
export async function lenderHistory(
  prisma: PrismaClient,
  tenantId: string,
  grade: string | null,
  /** Existing positions on the deal being shopped: files with the same count are "like this". */
  positions: number | null = null,
): Promise<Record<string, LenderHistory>> {
  const rows = await prisma.submission.findMany({
    where: { deal: { tenantId }, status: { notIn: ["DRAFT", "WITHDRAWN"] } },
    select: {
      funderId: true,
      status: true,
      sentAt: true,
      declineReason: true,
      deal: { select: { paperGrade: true, submissionPositions: true } },
    },
  });
  const out: Record<string, LenderHistory> = {};
  const weekAgo = Date.now() - 7 * 86_400_000;
  for (const r of rows) {
    const h = (out[r.funderId] ??= {
      submitted: 0,
      approved: 0,
      declined: 0,
      submittedSameGrade: 0,
      approvedSameGrade: 0,
      answeredLike: 0,
      approvedLike: 0,
      settled: 0,
      silent: 0,
      declinedFor: {},
    });
    h.submitted++;
    const onFile = Array.isArray(r.deal.submissionPositions)
      ? r.deal.submissionPositions.length
      : 0;
    if (
      positions !== null &&
      positionBucket(onFile) === positionBucket(positions) &&
      (r.status === "APPROVED" || r.status === "DECLINED")
    ) {
      h.answeredLike!++;
      if (r.status === "APPROVED") h.approvedLike!++;
    }
    if (r.sentAt && r.sentAt.getTime() < weekAgo) {
      h.settled!++;
      if (r.status === "SENT") h.silent!++;
    }
    if (r.status === "APPROVED") {
      h.approved++;
      const n = Array.isArray(r.deal.submissionPositions) ? r.deal.submissionPositions.length : 0;
      h.maxPositionsApproved = Math.max(h.maxPositionsApproved ?? 0, n);
    }
    if (r.status === "DECLINED") {
      h.declined++;
      // One decline can name several reasons; each kind counts once for the file.
      const kinds = new Set(
        (r.declineReason ?? "").split(/;\s*/).map((p) => declineCategoryFor(p)),
      );
      for (const k of kinds) h.declinedFor![k] = (h.declinedFor![k] ?? 0) + 1;
    }
    if (grade && r.deal.paperGrade === grade) {
      h.submittedSameGrade!++;
      if (r.status === "APPROVED") h.approvedSameGrade!++;
    }
  }
  return out;
}

export interface LenderRow {
  funder: FunderWithPrograms;
  to: string[];
  cc: string[];
  problem: string | null;
  already: boolean;
  eligible: boolean;
  score: number;
  reasons: string[];
}

/** Lenders for one deal in recommended order, each with its exact To/CC. */
export function lenderRows(opts: {
  funders: FunderWithPrograms[];
  tenant: Pick<Tenant, "teamCc" | "fromAddress">;
  profile: DealProfile;
  history: Record<string, LenderHistory>;
  alreadySubmitted: Set<string>;
}): LenderRow[] {
  const ranked = rankFunders(opts.profile, programRules(opts.funders), opts.history);
  const best = new Map<string, (typeof ranked)[number]>();
  for (const r of ranked) if (!best.has(r.programId)) best.set(r.programId, r); // first = best
  const rows = opts.funders.map((f): LenderRow => {
    let to: string[] = [];
    let cc: string[] = [];
    let problem: string | null = null;
    try {
      ({ to, cc } = buildRecipients(
        { emails: [f.submissionTo, ...asList(f.submissionCc)].filter((e): e is string => !!e) },
        { teamCc: asList(opts.tenant.teamCc), from: opts.tenant.fromAddress ?? undefined },
      ));
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    const r = best.get(f.id);
    return {
      funder: f,
      to,
      cc,
      problem,
      already: opts.alreadySubmitted.has(f.id),
      eligible: r?.eligible ?? true,
      score: r?.score ?? 0,
      reasons: r?.reasons ?? [],
    };
  });
  const sendable = (r: LenderRow) => !r.already && !r.problem;
  return rows.sort(
    (a, b) =>
      Number(sendable(b)) - Number(sendable(a)) ||
      Number(b.eligible) - Number(a.eligible) ||
      b.score - a.score ||
      a.funder.name.localeCompare(b.funder.name),
  );
}

export function dealProfile(input: {
  paperGrade: string | null;
  avgMonthlyTrueRevenue: number | null;
  startDate: Date | null;
  existingPositions: number;
  requestedAmount: number | null;
  state: string | null;
  naics: string | null;
  industry?: string | null;
  /** The deal's stored bank scrub (StatementAnalysis.scrub: the report sits under "report"). */
  scrub?: unknown;
}): DealProfile {
  const grade =
    input.paperGrade && /^[ABCD]$/.test(input.paperGrade) ? (input.paperGrade as PaperGrade) : null;
  return {
    paperGrade: grade,
    avgMonthlyTrueRevenue: input.avgMonthlyTrueRevenue,
    timeInBusinessMonths: input.startDate
      ? Math.floor((Date.now() - input.startDate.getTime()) / (30.44 * 86_400_000))
      : null,
    ficoEstimate: null,
    existingPositions: input.existingPositions,
    // A misread "$1" must not rule every lender out for "requested below min advance".
    requestedAmount:
      input.requestedAmount && input.requestedAmount >= MIN_REQUESTED_AMOUNT
        ? input.requestedAmount
        : null,
    state: input.state,
    naics: input.naics,
    industry: input.industry ?? null,
    weakSpots: weakSpots((input.scrub as { report?: ScrubReport } | null | undefined)?.report),
  };
}

/** What the deal is being matched on, and what is still unknown, in words for the rep. */
export function matchBasis(p: DealProfile): { known: string[]; missing: string[] } {
  const known: string[] = [];
  const missing: string[] = [];
  known.push(
    p.existingPositions === 0
      ? "no existing positions"
      : `${p.existingPositions} existing position${p.existingPositions === 1 ? "" : "s"}`,
  );
  if (p.paperGrade) known.push(`grade ${p.paperGrade}`);
  else missing.push("grade");
  if (p.avgMonthlyTrueRevenue !== null)
    known.push(`$${Math.round(p.avgMonthlyTrueRevenue).toLocaleString("en-US")} a month`);
  else missing.push("monthly revenue");
  if (p.requestedAmount !== null)
    known.push(`$${Math.round(p.requestedAmount).toLocaleString("en-US")} requested`);
  if (p.state) known.push(p.state.toUpperCase());
  else missing.push("state");
  if (p.industry) known.push(p.industry.toLowerCase());
  else missing.push("industry");
  for (const spot of p.weakSpots ?? []) known.push(spot.detail);
  if (p.timeInBusinessMonths !== null)
    known.push(
      p.timeInBusinessMonths >= 24
        ? `${Math.floor(p.timeInBusinessMonths / 12)} years in business`
        : `${p.timeInBusinessMonths} months in business`,
    );
  else missing.push("start date");
  return { known, missing };
}

const insightCache = new Map<string, { at: number; byFunder: Map<string, LenderPlaybook> }>();

/** Each lender's playbook (typical offer, reply speed, decline reasons), kept for five minutes. */
export async function lenderInsights(
  prisma: PrismaClient,
  tenantId: string,
): Promise<Map<string, LenderPlaybook>> {
  const hit = insightCache.get(tenantId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.byFunder;
  const { lenders } = await loadPlaybook(prisma, tenantId);
  const byFunder = new Map(lenders.map((l) => [l.funderId, l]));
  insightCache.set(tenantId, { at: Date.now(), byFunder });
  return byFunder;
}

/** One line of what this lender usually does, or "" when it has not answered enough to say. */
export function insightLine(l: LenderPlaybook | undefined): string {
  if (!l) return "";
  const parts: string[] = [];
  const o = l.typicalOffer;
  if (o.offers >= 2 && o.amount)
    parts.push(
      `typical offer $${Math.round(o.amount).toLocaleString("en-US")}${o.factor ? ` at ${o.factor.toFixed(2)}` : ""}`,
    );
  if (l.medianReplyHours !== null && l.approved + l.declined >= 2) {
    const h = l.medianReplyHours;
    parts.push(
      h < 1
        ? "answers within the hour"
        : h < 48
          ? `answers in about ${Math.round(h)} h`
          : `answers in about ${Math.round(h / 24)} days`,
    );
  }
  const reason = l.declineReasons[0];
  if (reason && reason.count >= 2)
    parts.push(`declines mostly for ${reason.reason.toLowerCase()} (${reason.count})`);
  return parts.join(" · ");
}
