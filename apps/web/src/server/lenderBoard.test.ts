import { describe, expect, it } from "vitest";
import {
  ago,
  declineLine,
  declineSummary,
  isSettledNo,
  lenderAddresses,
  lenderGroup,
} from "./lenderBoard";

describe("the lender list as a scoreboard", () => {
  it("puts offers first, then stips, in review, no reply, and declines last", () => {
    const order = ["DECLINED", "SENT", "IN_REVIEW", "APPROVED", "STIPS_REQUESTED", "ACKNOWLEDGED"];
    expect([...order].sort((a, b) => lenderGroup(a) - lenderGroup(b))).toEqual([
      "APPROVED",
      "STIPS_REQUESTED",
      "IN_REVIEW",
      "ACKNOWLEDGED",
      "SENT",
      "DECLINED",
    ]);
    expect(["DECLINED", "EXPIRED", "SENT", "APPROVED"].map(isSettledNo)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it("counts declines by kind of reason, most common first", () => {
    expect(
      declineSummary([
        "too many positions",
        "low revenue; too many positions",
        "negative days in November",
        null,
        "",
      ]),
    ).toEqual([
      { label: "No reason given", count: 2 },
      { label: "Too much existing debt", count: 2 },
      { label: "Low or negative balances", count: 1 },
      { label: "Low revenue", count: 1 },
    ]);
  });

  it("says why in one line, and never shows a heading as the reason", () => {
    expect(declineLine("low revenue; too many positions", "Declined.")).toEqual({
      text: "low revenue; too many positions",
      read: true,
    });
    expect(declineLine("Reason(s):", "Declined for low balances.")).toEqual({
      text: "Declined for low balances.",
      read: true,
    });
    expect(declineLine("Reason(s):", null)).toEqual({ text: "Reason not read", read: false });
    expect(declineLine(null, "  ")).toEqual({ text: "Reason not read", read: false });
  });

  it("leaves the team's standing CCs out of a lender's addresses", () => {
    expect(
      lenderAddresses(
        ["subs@lender.test"],
        ["Team@Ascend.test", "rep@lender.test"],
        ["team@ascend.test"],
      ),
    ).toEqual({ to: ["subs@lender.test"], cc: ["rep@lender.test"] });
  });

  it("gives dates the way a rep thinks of them", () => {
    const now = new Date("2026-12-12T12:00:00Z").getTime();
    const at = (d: number) => new Date(now - d * 86_400_000);
    expect([0, 1, 27, 28, 70].map((d) => ago(at(d), now))).toEqual([
      "today",
      "1d ago",
      "27d ago",
      "4w ago",
      "10w ago",
    ]);
  });
});
