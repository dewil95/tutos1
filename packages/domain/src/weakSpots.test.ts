import { describe, expect, it } from "vitest";
import { rankFunders, type DealProfile, type FunderProgramRule } from "./funderMatch";
import { scrubStatements, type ScrubRow } from "./scrub";
import { weakSpots } from "./weakSpots";

function row(month: string, o: Partial<ScrubRow> = {}): ScrubRow {
  return {
    month,
    accountLast4: "1234",
    beginningBalance: 10_000,
    endingBalance: 12_000,
    totalDeposits: 50_000,
    depositCount: 60,
    totalWithdrawals: 48_000,
    nonRevenueDeposits: 0,
    averageDailyBalance: 8_000,
    nsfCount: 0,
    overdraftFeeCount: 0,
    negativeDays: 0,
    minDailyBalance: 2_000,
    isComplete: true,
    ...o,
  };
}
const pack = (last: Partial<ScrubRow> = {}) =>
  scrubStatements([
    row("2026-09", { beginningBalance: 10_000, endingBalance: 12_000 }),
    row("2026-10", { beginningBalance: 12_000, endingBalance: 14_000 }),
    row("2026-11", { beginningBalance: 14_000, endingBalance: 16_000, ...last }),
  ]);

describe("a deal's weak spots, from the bank scrub", () => {
  it("finds none on a clean pack, or before there is a scrub", () => {
    expect(weakSpots(pack())).toEqual([]);
    expect(weakSpots(null)).toEqual([]);
    expect(weakSpots({} as never)).toEqual([]);
  });

  it("counts a few negative days in the latest month, before the scrub's own flag", () => {
    expect(weakSpots(pack({ negativeDays: 4 }))).toEqual([
      { kind: "BAD_BALANCES", detail: "4 negative days in 2026-11" },
    ]);
  });

  it("sees new financing, heavy payments and falling revenue", () => {
    const spots = weakSpots(
      pack({
        totalDeposits: 40_000,
        totalWithdrawals: 38_000,
        nonRevenueDeposits: 15_000,
        nonRevenueDepositNotes: ["11/06 Sample Capital 15000.00 (loan funding)"],
        recurringDebits: [
          {
            descriptor: "SAMPLE CAPITAL",
            amount: 700,
            frequency: "daily",
            occurrences: 20,
            firstDate: "2026-09-02",
            lastDate: "2026-11-28",
            looksLikeFinancing: true,
          },
        ],
      }),
    );
    expect(spots.map((s) => s.kind)).toEqual([
      "NEW_FUNDING_MTD",
      "TOO_MANY_POSITIONS",
      "DECLINING_DEPOSITS",
    ]);
    expect(spots[0]!.detail).toBe("new financing deposited in 2026-11");
    expect(spots[1]!.detail).toMatch(/^advances take \d+% of revenue$/);
    expect(spots[2]!.detail).toBe("revenue down 50% in 2026-11");
  });
});

describe("ranking a deal against what each lender has said no to", () => {
  const lender = (programId: string, funderName: string): FunderProgramRule => ({
    programId,
    funderName,
    programName: "Core",
    paperGrades: [],
    minMonthlyRevenue: 10_000,
    minTimeInBusinessMonths: null,
    minFico: null,
    maxExistingPositions: null,
    positionAppetite: [],
    preferredPositions: [],
    minAdvance: null,
    maxAdvance: null,
    allowedStates: ["ALL"],
    excludedStates: [],
    excludedNaics: [],
    excludedIndustries: [],
    isActive: true,
  });
  const deal: DealProfile = {
    paperGrade: null,
    avgMonthlyTrueRevenue: 40_000,
    timeInBusinessMonths: 36,
    ficoEstimate: null,
    existingPositions: 1,
    requestedAmount: null,
    state: "FL",
    naics: null,
    industry: null,
  };
  const programs = [lender("waits", "Lender That Waits"), lender("open", "Open Lender")];
  // The same record overall; one of them has passed nine times for recent funding.
  const history = {
    waits: { submitted: 20, approved: 4, declined: 16, declinedFor: { NEW_FUNDING_MTD: 9 } },
    open: { submitted: 20, approved: 4, declined: 16, declinedFor: { LOW_REVENUE: 9 } },
  };
  const funded = { kind: "NEW_FUNDING_MTD" as const, detail: "new financing deposited in 2026-11" };

  it("ranks down the lender that keeps passing for this deal's weak spot, and says why", () => {
    const r = rankFunders({ ...deal, weakSpots: [funded] }, programs, history);
    expect(r.map((x) => x.funderName)).toEqual(["Open Lender", "Lender That Waits"]);
    expect(r[1]!.eligible).toBe(true); // lower in the list, never hidden
    expect(r[0]!.score - r[1]!.score).toBe(18); // 9 of its 20 answers: the full weight
    expect(r[1]!.reasons).toContain(
      "declined 9 files for recent funding; new financing deposited in 2026-11",
    );
  });

  it("weighs the habit by how much of the lender's answers it is", () => {
    const r = rankFunders({ ...deal, weakSpots: [funded] }, programs, {
      ...history,
      // Nine again, but out of two hundred answers.
      waits: { submitted: 200, approved: 40, declined: 160, declinedFor: { NEW_FUNDING_MTD: 9 } },
      open: { submitted: 200, approved: 40, declined: 160 },
    });
    expect(r[0]!.score - r[1]!.score).toBe(8);
  });

  it("changes nothing for a deal without that weak spot", () => {
    const r = rankFunders(deal, programs, history);
    expect(r[0]!.score).toBe(r[1]!.score);
  });

  it("does not hold one or two declines against a lender", () => {
    const r = rankFunders({ ...deal, weakSpots: [funded] }, programs, {
      ...history,
      waits: { ...history.waits, declinedFor: { NEW_FUNDING_MTD: 2 } },
    });
    expect(r[0]!.score).toBe(r[1]!.score);
  });
});
