import { declineCategoryFor } from "@mca/ai";
import type { EarlierAnswer } from "./bringBack";
import { buildRecipients } from "@mca/connectors";
import { MIN_REQUESTED_AMOUNT } from "./applicationData";
import { asList, type Funder, type FunderProgram, type PrismaClient, type Tenant } from "@mca/db";
import {
  dealFacts,
  tallyHistory,
  rankFunders,
  weakSpots,
  type BankMetrics,
  type DealFacts,
  type DealProfile,
  type FunderProgramRule,
  type LenderHistory,
  type PaperGrade,
  type PastSubmission,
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

/** The facts of a deal as stored, in the bands lenders' answers are compared on. */
export function storedFacts(input: {
  paperGrade: string | null;
  existingPositions: number;
  metrics: unknown;
  scrub: unknown;
}): DealFacts {
  const metrics = (input.metrics ?? null) as Partial<BankMetrics> | null;
  return dealFacts({
    paperGrade: input.paperGrade,
    avgMonthlyTrueRevenue: metrics?.avgMonthlyTrueRevenue ?? null,
    existingPositions: input.existingPositions,
    report: (input.scrub as { report?: ScrubReport } | null | undefined)?.report ?? null,
    nsfPer90Days: metrics?.nsfPer90Days ?? null,
    revenueTrend: metrics?.revenueTrend ?? null,
  });
}

/**
 * Lender history across all of the tenant's submissions, measured against one deal's facts.
 * The deal's own submissions are left out: what is learned comes from other files.
 */
export async function lenderHistory(
  prisma: PrismaClient,
  tenantId: string,
  facts: DealFacts | null = null,
  exceptDealId: string | null = null,
): Promise<Record<string, LenderHistory>> {
  const [rows, analyses, debiting] = await Promise.all([
    prisma.submission.findMany({
      where: {
        deal: { tenantId },
        status: { notIn: ["DRAFT", "WITHDRAWN"] },
        ...(exceptDealId ? { dealId: { not: exceptDealId } } : {}),
      },
      select: {
        funderId: true,
        status: true,
        sentAt: true,
        declineReason: true,
        dealId: true,
        deal: { select: { paperGrade: true, submissionPositions: true, requestedAmount: true } },
      },
    }),
    prisma.bankAnalysis.findMany({
      where: { deal: { tenantId } },
      select: { dealId: true, metrics: true, scrub: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.position.groupBy({
      by: ["dealId"],
      where: { isActive: true, deal: { tenantId } },
      _count: { _all: true },
    }),
  ]);
  const latest = new Map(analyses.map((a) => [a.dealId, a])); // the last one written wins
  const active = new Map(debiting.map((p) => [p.dealId, p._count._all]));
  const byDeal = new Map<string, Pick<PastSubmission, "facts" | "positions" | "revenue">>();
  // One decline can name several reasons; each kind counts once for the file.
  const kinds = (reason: string | null) => [
    ...new Set((reason ?? "").split(/;\s*/).map((p) => declineCategoryFor(p))),
  ];
  return tallyHistory(
    rows.map((r) => {
      let deal = byDeal.get(r.dealId);
      if (!deal) {
        const typed = Array.isArray(r.deal.submissionPositions)
          ? r.deal.submissionPositions.length
          : 0;
        // Typed positions or advances the scrub saw still debiting, whichever is more.
        const positions = Math.max(typed, active.get(r.dealId) ?? 0);
        const analysis = latest.get(r.dealId);
        const revenue = (analysis?.metrics as Partial<BankMetrics> | null | undefined)
          ?.avgMonthlyTrueRevenue;
        deal = {
          positions,
          revenue: typeof revenue === "number" ? revenue : null,
          facts: storedFacts({
            paperGrade: r.deal.paperGrade,
            existingPositions: positions,
            metrics: analysis?.metrics,
            scrub: analysis?.scrub,
          }),
        };
        byDeal.set(r.dealId, deal);
      }
      const requested = r.deal.requestedAmount ? Number(r.deal.requestedAmount) : null;
      return {
        funderId: r.funderId,
        // An offer that ran out is still a yes in the lender's record.
        status: r.status === "EXPIRED" ? "APPROVED" : r.status,
        sentAt: r.sentAt,
        declineKinds: r.status === "DECLINED" ? kinds(r.declineReason) : [],
        ...deal,
        requested: requested && requested >= MIN_REQUESTED_AMOUNT ? requested : null,
      };
    }),
    facts ?? {},
  );
}

export interface LenderRow {
  funder: FunderWithPrograms;
  to: string[];
  cc: string[];
  problem: string | null;
  already: boolean;
  /** What this lender said in an earlier round of the business, newest first. */
  before: EarlierAnswer[];
  eligible: boolean;
  /** "record": score is the chance of an offer in percent. "sheet": fit against the sheet. */
  basis: "record" | "sheet";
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
  before?: Map<string, EarlierAnswer[]>;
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
      before: opts.before?.get(f.id) ?? [],
      eligible: r?.eligible ?? true,
      basis: r?.basis ?? "sheet",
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
  /** The deal's stored bank metrics, for the NSF count and the revenue trend. */
  metrics?: unknown;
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
    facts: storedFacts({
      paperGrade: grade,
      existingPositions: input.existingPositions,
      metrics: {
        ...(input.metrics as object | null),
        avgMonthlyTrueRevenue: input.avgMonthlyTrueRevenue,
      },
      scrub: input.scrub,
    }),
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
