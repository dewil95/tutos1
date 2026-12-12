import { describe, expect, it } from "vitest";
import {
  dealFacts,
  factLabel,
  factPull,
  marketRecord,
  offerChance,
  type OfferRecord,
} from "./offerChance";
import type { ScrubReport } from "./scrub";

const report = (negativeDays: number, holdbackBurdenPct: number): ScrubReport =>
  ({
    months: [
      { month: "2026-10", negativeDays: 9 },
      { month: "2026-11", negativeDays },
    ],
    latestMonth: "2026-11",
    holdbackBurdenPct,
    flags: [],
  }) as unknown as ScrubReport;

describe("a deal in the bands lenders' answers are compared on", () => {
  it("bands what is known and leaves out what is not", () => {
    expect(
      dealFacts({
        paperGrade: "C",
        avgMonthlyTrueRevenue: 34_999,
        existingPositions: 5,
        report: report(2, 0.2),
        nsfPer90Days: 15,
        revenueTrend: -0.11,
      }),
    ).toEqual({
      grade: "C",
      revenue: "20-35k",
      positions: "3+",
      negativeDays: "1-2", // the latest month only
      holdback: "20%+",
      nsf: "heavy",
      trend: "falling",
    });
    expect(
      dealFacts({ paperGrade: "?", avgMonthlyTrueRevenue: null, existingPositions: 0 }),
    ).toEqual({ positions: "0" });
  });

  it("puts each band in words", () => {
    expect(factLabel("revenue", "20-35k")).toBe("at $20K to $35K a month");
    expect(factLabel("revenue", "<20k")).toBe("under $20K a month");
    expect(factLabel("positions", "3+")).toBe("with 3+ positions");
    expect(factLabel("negativeDays", "3+")).toBe("with 3 or more negative days");
  });
});

describe("the chance of an offer", () => {
  // Lenders at large: one answer in five is an approval; with negative days, one in fifteen.
  const market: OfferRecord = marketRecord([
    { answered: 300, approved: 60, like: { negativeDays: { answered: 90, approved: 6 } } },
  ]);
  const plain: OfferRecord = { answered: 300, approved: 60 };

  it("is the average for a lender nobody has heard from", () => {
    expect(offerChance(undefined, plain)).toBeCloseTo(0.2, 2);
  });

  it("follows the lender's own record, more closely the more it has answered", () => {
    const few = offerChance({ answered: 2, approved: 2 }, plain);
    const many = offerChance({ answered: 40, approved: 40 }, plain);
    expect(few).toBeGreaterThan(0.2);
    expect(many).toBeGreaterThan(few);
    expect(many).toBeLessThan(0.95); // never a sure thing
    expect(offerChance({ answered: 40, approved: 0 }, plain)).toBeGreaterThan(0); // nor a lost cause
  });

  it("moves with what the lender did on files like this one", () => {
    const overall = { answered: 40, approved: 12 };
    const takes = { ...overall, like: { negativeDays: { answered: 10, approved: 6 } } };
    const avoids = { ...overall, like: { negativeDays: { answered: 10, approved: 0 } } };
    expect(offerChance(takes, market)).toBeGreaterThan(offerChance(avoids, market));
    expect(factPull(takes, market, "negativeDays")).toBeGreaterThan(0);
    expect(factPull(avoids, market, "negativeDays")).toBeLessThan(0);
  });

  it("goes by what all lenders did where this one has seen no such file", () => {
    const overall = { answered: 40, approved: 12 };
    expect(offerChance(overall, market)).toBeLessThan(offerChance(overall, plain));
    expect(factPull(overall, plain, "negativeDays")).toBe(0);
  });
});
