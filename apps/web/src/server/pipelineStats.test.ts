import { describe, expect, it } from "vitest";
import type { ListDeal } from "./dealList";
import { pipelineStats, shortMoney } from "./pipelineStats";
import { namesAnotherBusiness, offerDoubt } from "./lenderBoard";

const now = new Date("2026-12-12T12:00:00");
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
const deal = (over: Partial<ListDeal> & { id: string; soldAmount?: number | null }) => ({
  stage: "SUBMITTED" as const,
  paperGrade: null,
  requestedAmount: 50_000,
  merchantName: over.id,
  legalName: `${over.id} LLC`,
  ownerId: null,
  ownerName: null,
  updatedAt: ago(1),
  stageChangedAt: ago(1),
  createdAt: ago(20),
  lastActivityAt: null,
  lastSentAt: null,
  lostReason: null,
  signed: true,
  sent: true,
  linkSent: false,
  whatsapp: null,
  quietDays: null,
  lenders: { sent: 0, replied: 0, offers: 0, declined: 0, expired: 0 },
  ...over,
});
const offers = { sent: 5, replied: 3, offers: 1, declined: 2, expired: 0 };
const best = (amount: number) => ({ amount, factor: 1.4, term: null, at: ago(2) });

describe("the figures above the deals list", () => {
  it("adds up the offers in hand, the quiet deals and what funded this month", () => {
    const stats = pipelineStats(
      [
        deal({ id: "a", stage: "OFFERS_RECEIVED", lenders: offers, bestOffer: best(40_000) }),
        deal({ id: "b", stage: "OFFER_ACCEPTED", lenders: offers, bestOffer: best(25_000) }),
        deal({ id: "c", quietDays: 9 }),
        deal({ id: "d", quietDays: 30 }),
        deal({ id: "e", stage: "FUNDED", stageChangedAt: ago(3), soldAmount: 60_000 }),
        deal({ id: "f", stage: "FUNDED", stageChangedAt: ago(20) }), // November
        deal({ id: "g", stage: "FUNDED", stageChangedAt: ago(25) }),
        // A deal made to try the CRM out counts nowhere.
        deal({ id: "t", isTest: true, stage: "OFFERS_RECEIVED", lenders: offers, quietDays: 50 }),
      ],
      [],
      now,
    );
    expect(stats.offers).toEqual({ deals: 2, amount: 65_000 });
    expect(stats.quiet).toEqual({ total: 2, recent: 1, old: 1 });
    expect(stats.funded).toEqual({ thisMonth: 1, lastMonth: 2, amount: 60_000 });
  });

  it("measures the offer rate on files sent in the last 30 days against the 30 before", () => {
    const sent = [
      ...Array.from({ length: 8 }, () => ({ status: "DECLINED", sentAt: ago(5) })),
      { status: "APPROVED", sentAt: ago(6) },
      { status: "APPROVED", sentAt: ago(29) },
      { status: "APPROVED", sentAt: ago(40) },
      ...Array.from({ length: 3 }, () => ({ status: "SENT", sentAt: ago(45) })),
      { status: "APPROVED", sentAt: ago(90) }, // too old to count
      { status: "APPROVED", sentAt: null },
    ];
    const { offerRate } = pipelineStats([], sent, now);
    expect(offerRate).toEqual({ sent: 10, approved: 2, rate: 0.2, before: 0.25 });
    expect(pipelineStats([], [], now).offerRate).toMatchObject({ rate: null, before: null });
  });

  it("writes money short", () => {
    expect([900, 45_000, 1_240_000, 10_700_000].map(shortMoney)).toEqual([
      "$900",
      "$45K",
      "$1.2M",
      "$11M",
    ]);
  });
});

describe("an offer that may belong to another deal", () => {
  const names = ["Sample Grill", "Sample Grill & Bar LLC"];
  it("accepts the ways a lender shortens or misspells the same name", () => {
    expect(namesAnotherBusiness("SAMPLE GRILL LLC", names)).toBe(false);
    expect(namesAnotherBusiness("Sample Grill and Bar", names)).toBe(false);
    expect(namesAnotherBusiness("The Grill", names)).toBe(false);
    expect(namesAnotherBusiness(null, names)).toBe(false);
    expect(namesAnotherBusiness("LLC", names)).toBe(false);
  });
  it("flags a name with nothing in common, and a low-confidence read", () => {
    expect(namesAnotherBusiness("Harbor Street Bakery", names)).toBe(true);
    expect(offerDoubt({ merchantName: "Harbor Street Bakery", confidence: 0.9 }, names)).toBe(
      'The reply names "Harbor Street Bakery": check it is this deal',
    );
    expect(offerDoubt({ merchantName: "Sample Grill", confidence: 0.6 }, names)).toBe(
      "Read with low confidence",
    );
    expect(offerDoubt({ merchantName: "Sample Grill", confidence: 0.9 }, names)).toBeNull();
  });
});
