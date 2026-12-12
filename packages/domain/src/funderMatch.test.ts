import { describe, expect, it } from "vitest";
import {
  matchFunders,
  positionBucket,
  rankFunders,
  revenueMinimum,
  type DealProfile,
  type FunderProgramRule,
} from "./funderMatch";

const programs: FunderProgramRule[] = [
  {
    programId: "a-core",
    funderName: "Funder A",
    programName: "Core",
    paperGrades: ["A", "B"],
    minMonthlyRevenue: 15_000,
    minTimeInBusinessMonths: 12,
    minFico: 550,
    maxExistingPositions: 1,
    positionAppetite: ["1st", "2nd"],
    preferredPositions: ["1st"],
    minAdvance: 10_000,
    maxAdvance: 250_000,
    allowedStates: ["ALL"],
    excludedStates: ["CA", "NY"],
    excludedNaics: ["7132"],
    excludedIndustries: ["trucking", "gas stations"],
    isActive: true,
  },
  {
    programId: "b-second",
    funderName: "Funder B",
    programName: "Second Position",
    paperGrades: ["B", "C"],
    minMonthlyRevenue: 10_000,
    minTimeInBusinessMonths: 6,
    minFico: 500,
    maxExistingPositions: 2,
    positionAppetite: ["2nd", "3rd"],
    preferredPositions: [],
    minAdvance: 5_000,
    maxAdvance: 100_000,
    allowedStates: [],
    excludedStates: [],
    excludedNaics: [],
    excludedIndustries: [],
    isActive: true,
  },
];

describe("the team's lender sheet", () => {
  const base: DealProfile = {
    paperGrade: "A",
    avgMonthlyTrueRevenue: 40_000,
    timeInBusinessMonths: 24,
    ficoEstimate: 600,
    existingPositions: 0,
    requestedAmount: 20_000,
    state: "FL",
    naics: null,
    industry: null,
  };
  it("keeps a lender off a merchant in an industry it does not fund", () => {
    const a = (industry: string | null) =>
      matchFunders({ ...base, industry }, programs).find((m) => m.programId === "a-core")!;
    expect(a("Trucking / Logistics").eligible).toBe(false);
    expect(a("Trucking / Logistics").failedRules).toEqual(["does not fund trucking"]);
    expect(a("Gas Station").eligible).toBe(false);
    expect(a("Restaurant").eligible).toBe(true);
    expect(a(null).eligible).toBe(true);
  });
  it("ranks the lender's preferred position up while there is no record to go on", () => {
    const first = rankFunders(base, programs).find((r) => r.programId === "a-core")!;
    const second = rankFunders({ ...base, existingPositions: 1 }, programs).find(
      (r) => r.programId === "a-core",
    )!;
    expect(first.basis).toBe("sheet");
    expect(second.score).toBeLessThan(first.score);
  });
});

describe("matchFunders", () => {
  it("admits the first-position A-paper deal only to Funder A", () => {
    const res = matchFunders(
      {
        paperGrade: "A",
        avgMonthlyTrueRevenue: 40_000,
        timeInBusinessMonths: 24,
        ficoEstimate: 650,
        existingPositions: 0,
        requestedAmount: 50_000,
        state: "FL",
        naics: "722511",
        industry: null,
      },
      programs,
    );
    expect(res.find((r) => r.programId === "a-core")?.eligible).toBe(true);
    const b = res.find((r) => r.programId === "b-second")!;
    expect(b.eligible).toBe(false);
    // The grade is Ascend's own measure: it rules no lender out.
    expect(b.failedRules).toEqual(["does not fund 1st position"]);
  });

  it("routes a second-position C-paper deal to Funder B and explains Funder A's decline", () => {
    const res = matchFunders(
      {
        paperGrade: "C",
        avgMonthlyTrueRevenue: 18_000,
        timeInBusinessMonths: 9,
        ficoEstimate: 520,
        existingPositions: 1,
        requestedAmount: 20_000,
        state: "NY",
        naics: "238220",
        industry: null,
      },
      programs,
    );
    expect(res.find((r) => r.programId === "b-second")?.eligible).toBe(true);
    const a = res.find((r) => r.programId === "a-core")!;
    expect(a.eligible).toBe(false);
    expect(a.failedRules).toEqual(
      expect.arrayContaining(["TIB below 12 months", "FICO below 550", "state NY excluded"]),
    );
  });

  it("ignores inactive programs", () => {
    const res = matchFunders(
      {
        paperGrade: "B",
        avgMonthlyTrueRevenue: 20_000,
        timeInBusinessMonths: 20,
        ficoEstimate: 600,
        existingPositions: 1,
        requestedAmount: 20_000,
        state: "TX",
        naics: "238220",
        industry: null,
      },
      programs.map((p) => ({ ...p, isActive: false })),
    );
    expect(res).toEqual([]);
  });
});

describe("rankFunders", () => {
  const second: DealProfile = {
    paperGrade: "B",
    avgMonthlyTrueRevenue: 30_000,
    timeInBusinessMonths: 24,
    ficoEstimate: null,
    existingPositions: 1,
    requestedAmount: 25_000,
    state: "FL",
    naics: "722511",
    industry: null,
  };

  it("puts eligible lenders first, with reasons for the rest", () => {
    const tight = {
      ...programs[1]!,
      programId: "c-tight",
      funderName: "Funder C",
      minMonthlyRevenue: 29_000,
    };
    const r = rankFunders({ ...second, existingPositions: 2 }, [...programs, tight]);
    expect(r.map((x) => [x.funderName, x.eligible])).toEqual([
      ["Funder B", true],
      ["Funder C", true],
      ["Funder A", false],
    ]);
    // B clears its revenue minimum by far more than C does.
    expect(r[0]!.score).toBeGreaterThan(r[1]!.score);
    expect(r[2]!.reasons).toContain("more than 1 existing positions");
  });

  it("ranks by the chance of an offer once lenders have answered files", () => {
    const twin = { ...programs[1]!, programId: "b-twin", funderName: "Funder B2" };
    const r = rankFunders(second, [programs[1]!, twin], {
      "b-twin": { submitted: 10, approved: 7, declined: 3 },
      "b-second": { submitted: 10, approved: 1, declined: 9 },
    });
    expect(r.map((x) => [x.funderName, x.basis])).toEqual([
      ["Funder B2", "record"],
      ["Funder B", "record"],
    ]);
    expect(r[0]!.reasons).toContain("approved 7 of 10 answered");
    // Percentages, kept away from the extremes: neither a sure thing nor a lost cause.
    expect(r[0]!.score).toBeGreaterThan(40);
    expect(r[0]!.score).toBeLessThan(70);
    expect(r[1]!.score).toBeGreaterThan(10);
    expect(r[1]!.score).toBeLessThan(30);
  });

  it("keeps a lender nobody has heard from near the average, and says so", () => {
    const twin = { ...programs[1]!, programId: "b-twin", funderName: "Funder B2" };
    const quiet = { ...programs[1]!, programId: "b-new", funderName: "Funder New" };
    const r = rankFunders(second, [programs[1]!, twin, quiet], {
      "b-twin": { submitted: 20, approved: 12, declined: 8 },
      "b-second": { submitted: 20, approved: 1, declined: 19 },
    });
    expect(r.map((x) => x.funderName)).toEqual(["Funder B2", "Funder New", "Funder B"]);
    expect(r[1]!.reasons).toContain("no answers from this lender yet");
  });

  it("weighs what a lender did with files like this one, and quotes it", () => {
    const twin = { ...programs[1]!, programId: "b-twin", funderName: "Funder B2" };
    const overall = { submitted: 10, approved: 5, declined: 5 };
    const deal = { ...second, facts: { positions: "1", negativeDays: "3+" } };
    const r = rankFunders(deal, [programs[1]!, twin], {
      "b-second": { ...overall, like: { negativeDays: { answered: 4, approved: 0 } } },
      "b-twin": { ...overall, like: { negativeDays: { answered: 4, approved: 4 } } },
    });
    expect(r.map((x) => x.funderName)).toEqual(["Funder B2", "Funder B"]);
    expect(r[0]!.reasons).toContain("approved 4 of 4 with 3 or more negative days");
    expect(r[1]!.reasons).toContain("approved 0 of 4 with 3 or more negative days");
    // Two answers on similar files are not a pattern worth quoting.
    const two = rankFunders(deal, [programs[1]!], {
      "b-second": { ...overall, like: { negativeDays: { answered: 2, approved: 2 } } },
    });
    expect(two[0]!.reasons.some((x) => x.includes("negative days"))).toBe(false);
    expect([0, 1, 2, 3, 7].map(positionBucket)).toEqual(["0", "1", "2", "3+", "3+"]);
  });

  it("where a lender has seen few files like this one, goes by what all lenders did", () => {
    const twin = { ...programs[1]!, programId: "b-twin", funderName: "Funder B2" };
    const others = { ...programs[1]!, programId: "b-rest", funderName: "Everyone Else" };
    const deal = { ...second, facts: { negativeDays: "3+" } };
    const history = {
      "b-second": { submitted: 10, approved: 5, declined: 5 },
      "b-twin": { submitted: 10, approved: 5, declined: 5 },
      // Lenders at large approve almost nothing with negative days.
      "b-rest": {
        submitted: 80,
        approved: 40,
        declined: 40,
        like: { negativeDays: { answered: 30, approved: 1 } },
      },
    };
    const clean = rankFunders(second, [programs[1]!, twin, others], history);
    const weak = rankFunders(deal, [programs[1]!, twin, others], history);
    const score = (r: typeof clean, id: string) => r.find((x) => x.programId === id)!.score;
    expect(score(weak, "b-twin")).toBeLessThan(score(clean, "b-twin"));
  });

  it("lets a lender's own approvals go past the sheet's positions, revenue and amount", () => {
    const strict = {
      ...programs[1]!,
      minMonthlyRevenue: 40_000,
      maxExistingPositions: 1,
      maxAdvance: 20_000,
    };
    const deal = { ...second, existingPositions: 2 };
    const out = rankFunders(deal, [strict])[0]!;
    expect(out.eligible).toBe(false);
    expect(out.failedRules).toEqual([
      "revenue below $40,000",
      "more than 1 existing positions",
      "requested above max advance $20,000",
    ]);
    const seen = rankFunders(deal, [strict], {
      "b-second": {
        submitted: 6,
        approved: 2,
        declined: 4,
        maxPositionsApproved: 3,
        minRevenueApproved: 31_000,
        maxRequestApproved: 60_000,
      },
    })[0]!;
    expect(seen.eligible).toBe(true);
    expect(seen.reasons).toEqual(
      expect.arrayContaining([
        "sheet minimum $40,000, but it approved a file at $31,000",
        "sheet says more than 1 existing positions, but it approved a file with 3 positions",
        "sheet maximum $20,000, but it approved a file asking $60,000",
      ]),
    );
    // Not for a file well under anything it has approved, or under half of what it asks for.
    const lower = (lowest: number, revenue: number) =>
      rankFunders(
        { ...second, avgMonthlyTrueRevenue: revenue },
        [{ ...strict, maxAdvance: null }],
        {
          "b-second": { submitted: 6, approved: 2, declined: 4, minRevenueApproved: lowest },
        },
      )[0]!;
    expect(lower(31_000, 25_000).failedRules).toEqual(["revenue below $40,000"]);
    expect(lower(4_000, 19_000).failedRules).toEqual(["revenue below $40,000"]);
    expect(lower(4_000, 21_000).eligible).toBe(true);
  });

  it("never lets a record go past the state, the industry or a minimum for one position", () => {
    const deal = { ...second, state: "NY", industry: "Trucking", existingPositions: 0 };
    const a = rankFunders(deal, [{ ...programs[0]!, minRevenueByPosition: { "1st": 90_000 } }], {
      "a-core": {
        submitted: 9,
        approved: 9,
        declined: 0,
        maxPositionsApproved: 4,
        minRevenueApproved: 10_000,
        maxRequestApproved: 900_000,
      },
    })[0]!;
    expect(a.eligible).toBe(false);
    expect(a.failedRules).toEqual([
      "revenue below $90,000 for a 1st position",
      "state NY excluded",
      "does not fund trucking",
    ]);
  });

  it("ranks down a lender that rarely answers", () => {
    const twin = { ...programs[1]!, programId: "b-twin", funderName: "Funder B2" };
    const overall = { submitted: 10, approved: 3, declined: 2 };
    const r = rankFunders(second, [programs[1]!, twin], {
      "b-second": { ...overall, settled: 10, silent: 7 },
      "b-twin": { ...overall, settled: 10, silent: 1 },
    });
    expect(r.map((x) => x.funderName)).toEqual(["Funder B2", "Funder B"]);
    expect(r[1]!.score).toBeLessThan(r[0]!.score);
    expect(r[1]!.reasons).toContain("no answer on 7 of 10");
  });

  it("still ranks before statements are analysed (no grade or revenue yet)", () => {
    const r = rankFunders({ ...second, paperGrade: null, avgMonthlyTrueRevenue: null }, programs);
    expect(r.find((x) => x.programId === "b-second")!.eligible).toBe(true);
    expect(r.every((x) => !x.failedRules.some((f) => /grade|revenue/.test(f)))).toBe(true);
  });
});

describe("a revenue minimum that depends on the position", () => {
  const lender: FunderProgramRule = {
    programId: "biz",
    funderName: "Lender",
    programName: "Core",
    paperGrades: [],
    minMonthlyRevenue: 45_000,
    minRevenueByPosition: { "1st": 100_000, "2nd": 50_000 },
    minTimeInBusinessMonths: null,
    minFico: null,
    maxExistingPositions: 4,
    positionAppetite: ["1st", "2nd", "3rd", "4th", "5th"],
    preferredPositions: [],
    minAdvance: null,
    maxAdvance: null,
    allowedStates: ["ALL"],
    excludedStates: [],
    excludedNaics: [],
    excludedIndustries: [],
    isActive: true,
  };
  const deal = (revenue: number | null, existingPositions: number): DealProfile => ({
    paperGrade: null,
    avgMonthlyTrueRevenue: revenue,
    timeInBusinessMonths: null,
    ficoEstimate: null,
    existingPositions,
    requestedAmount: null,
    state: null,
    naics: null,
    industry: null,
  });
  const result = (revenue: number | null, positions: number) =>
    matchFunders(deal(revenue, positions), [lender])[0]!;

  it("asks for the first-position minimum when the merchant has no advance", () => {
    expect(revenueMinimum(lender, "1st")).toBe(100_000);
    expect(result(80_000, 0).failedRules).toEqual(["revenue below $100,000 for a 1st position"]);
    expect(result(100_000, 0).eligible).toBe(true);
  });

  it("asks for the second-position minimum when the merchant has one advance", () => {
    expect(result(80_000, 1).eligible).toBe(true);
    expect(result(49_000, 1).failedRules).toEqual(["revenue below $50,000 for a 2nd position"]);
  });

  it("uses the general minimum on later positions", () => {
    expect(revenueMinimum(lender, "3rd")).toBe(45_000);
    expect(result(46_000, 2).eligible).toBe(true);
    expect(result(40_000, 2).failedRules).toEqual(["revenue below $45,000"]);
  });

  it("does not judge revenue before it is known", () => {
    expect(result(null, 0).eligible).toBe(true);
  });

  it("measures headroom against the minimum for that position", () => {
    const fit = (revenue: number, positions: number) =>
      rankFunders(deal(revenue, positions), [lender])[0]!.score;
    // $110K clears a 2nd position's minimum with room to spare, and a 1st's barely.
    expect(fit(110_000, 1)).toBeGreaterThan(fit(110_000, 0));
  });
});
