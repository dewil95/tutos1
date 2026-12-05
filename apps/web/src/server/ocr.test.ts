import { describe, expect, it } from "vitest";
import { isScan, pageTexts } from "./ocr";

const page = (n: number, body: string) => `\n--- Page ${n} ---\n${body}\n`;

describe("scan reader", () => {
  it("splits the reader's output into pages", () => {
    expect(pageTexts(page(1, "Checking summary") + page(2, "  08/03   790.91  "))).toEqual([
      "Checking summary",
      "08/03   790.91",
    ]);
    expect(pageTexts("")).toEqual([]);
  });

  it("calls a file a scan when its pages carry no real text", () => {
    expect(isScan(page(1, "") + page(2, "") + page(3, ""))).toBe(true);
    expect(isScan(page(1, "Scanned by CamScanner") + page(2, ""))).toBe(true);
    expect(isScan("")).toBe(true);
  });

  it("leaves a bank-produced PDF alone", () => {
    const body = "08/03 790.91 MTOT DEP BANKCARD 026215006703801CCD\n".repeat(20);
    expect(isScan(page(1, body) + page(2, body))).toBe(false);
  });
});
