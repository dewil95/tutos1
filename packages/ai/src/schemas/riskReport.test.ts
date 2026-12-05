import { describe, expect, it } from "vitest";
import { RiskNarrativeSchema, trimNarrative, type RiskNarrative } from "./riskReport";

const long = (n: number) => "word ".repeat(n).trim();
const big: RiskNarrative = {
  headline: "Thin balances, two advances",
  summary: long(60),
  topRisks: Array.from({ length: 8 }, (_, i) => ({
    title: `Risk ${i + 1}`,
    detail: long(100),
    severity: "high" as const,
  })),
  mitigants: Array.from({ length: 7 }, (_, i) => `Strength ${i + 1}`),
  questionsForMerchant: Array.from({ length: 9 }, (_, i) => `Question ${i + 1}?`),
  lenderStrategy: long(150),
  confidence: 0.7,
};

describe("risk narrative", () => {
  it("accepts an answer that runs over the asked sizes", () => {
    expect(RiskNarrativeSchema.safeParse(big).success).toBe(true);
  });

  it("cuts an oversized answer to size, keeping the first items", () => {
    const n = trimNarrative(big);
    expect(n.topRisks).toHaveLength(6);
    expect(n.topRisks[0]!.title).toBe("Risk 1");
    expect(n.topRisks[0]!.detail.length).toBeLessThanOrEqual(300);
    expect(n.mitigants).toHaveLength(5);
    expect(n.questionsForMerchant).toHaveLength(6);
    expect(n.lenderStrategy.length).toBeLessThanOrEqual(500);
    expect(n.lenderStrategy.endsWith("word…")).toBe(true);
    expect(n.summary).toBe(big.summary);
  });
});
