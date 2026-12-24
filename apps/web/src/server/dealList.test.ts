import { describe, expect, it } from "vitest";
import {
  columnOf,
  dealStatus,
  isTestName,
  filterDeals,
  lenderSummary,
  parseListQuery,
  sortDeals,
  type ListDeal,
} from "./dealList";

const day = 86_400_000;
const now = new Date("2026-12-05T12:00:00Z");
const ago = (d: number) => new Date(now.getTime() - d * day);

const deal = (over: Partial<ListDeal> & { id: string }): ListDeal => ({
  stage: "SUBMITTED",
  paperGrade: null,
  requestedAmount: 50_000,
  merchantName: over.id,
  legalName: `${over.id} LLC`,
  ownerId: null,
  ownerName: null,
  updatedAt: ago(10),
  stageChangedAt: ago(10),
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

describe("a business in default with a funder", () => {
  const offers = { sent: 3, replied: 2, offers: 1, declined: 1, expired: 0 };
  it("is asked about after 30 days, not 3", () => {
    const waiting = (d: number, defaulted: boolean) =>
      dealStatus(
        deal({
          id: "x",
          stage: "OFFERS_RECEIVED",
          stageChangedAt: ago(d),
          lenders: offers,
          defaulted,
        }),
        now.getTime(),
      )?.label ?? null;
    expect(waiting(5, false)).toBe("Offer unanswered 5d");
    expect(waiting(5, true)).toBeNull();
    expect(waiting(29, true)).toBeNull();
    expect(waiting(31, true)).toBe("Offer unanswered 31d");
  });

  it("can be shown alone or left out, and stays on the list by default", () => {
    const deals = [deal({ id: "a", defaulted: true }), deal({ id: "b" })];
    const ids = (p: Record<string, string>) =>
      filterDeals(deals, parseListQuery(p)).map((d) => d.id);
    expect(ids({})).toEqual(["a", "b"]);
    expect(ids({ default: "only" })).toEqual(["a"]);
    expect(ids({ default: "hide" })).toEqual(["b"]);
    expect(parseListQuery({ default: "bogus" }).inDefault).toBeNull();
  });
});

describe("deal list", () => {
  it("summarises where the lenders stand", () => {
    expect(
      lenderSummary(["SENT", "SENT", "DECLINED", "APPROVED", "DRAFT", "WITHDRAWN", "EXPIRED"]),
    ).toEqual({ sent: 5, replied: 3, offers: 1, declined: 1, expired: 1 });
  });

  it("puts a signed, unsent file in Ready to shop and a sent one in Submitted", () => {
    expect(columnOf({ stage: "DOCS_RECEIVED", signed: true, sent: false })).toBe("ready");
    expect(columnOf({ stage: "DOCS_RECEIVED", signed: false, sent: false })).toBe("preparing");
    expect(columnOf({ stage: "SUBMITTED", signed: true, sent: true })).toBe("submitted");
    expect(columnOf({ stage: "RENEWAL_ELIGIBLE", signed: true, sent: true })).toBe("funded");
  });

  it("reads the filters from the URL and ignores nonsense", () => {
    expect(parseListQuery({ back: "1" }).back).toBe(true);
    expect(parseListQuery({})).toEqual({
      back: false,
      stage: null,
      rep: null,
      q: "",
      quiet: false,
      attention: false,
      offer: false,
      grade: null,
      amount: null,
      inDefault: null,
      test: false,
      sort: "attention",
      dir: "desc",
    });
    expect(parseListQuery({ stage: "offers", rep: "none", q: " surf ", quiet: "1" })).toMatchObject(
      { stage: "offers", rep: "none", q: "surf", quiet: true },
    );
    expect(parseListQuery({ stage: "bogus", sort: "bogus", dir: "sideways" })).toMatchObject({
      stage: null,
      sort: "attention",
      dir: "desc",
    });
    expect(parseListQuery({ sort: "name" }).dir).toBe("asc");
  });

  it("filters by stage, rep, search and quiet", () => {
    const deals = [
      deal({ id: "Surf's Up", ownerId: "u1", quietDays: 9 }),
      deal({ id: "Tacos", stage: "OFFERS_RECEIVED", ownerId: "u2" }),
      deal({ id: "Nails", stage: "DOCS_RECEIVED", sent: false, signed: false }),
    ];
    const base = parseListQuery({});
    expect(filterDeals(deals, { ...base, stage: "offers" }).map((d) => d.id)).toEqual(["Tacos"]);
    expect(filterDeals(deals, { ...base, rep: "none" }).map((d) => d.id)).toEqual(["Nails"]);
    expect(filterDeals(deals, { ...base, rep: "u1" }).map((d) => d.id)).toEqual(["Surf's Up"]);
    expect(filterDeals(deals, { ...base, q: "surf" }).map((d) => d.id)).toEqual(["Surf's Up"]);
    expect(filterDeals(deals, { ...base, q: "tacos llc" }).map((d) => d.id)).toEqual(["Tacos"]);
    expect(filterDeals(deals, { ...base, quiet: true }).map((d) => d.id)).toEqual(["Surf's Up"]);
  });

  it("sorts by what moved last, by name, by amount and by days in stage", () => {
    const deals = [
      // B's record was touched today by the CRM itself; that is not movement.
      deal({ id: "B", updatedAt: ago(0), requestedAmount: 10_000, stageChangedAt: ago(30) }),
      deal({ id: "A", lastActivityAt: ago(1), requestedAmount: null }),
      deal({ id: "C", lastSentAt: ago(2), requestedAmount: 90_000, stageChangedAt: ago(3) }),
    ];
    const ids = (xs: ListDeal[]) => xs.map((d) => d.id);
    expect(ids(sortDeals(deals, "activity", "desc"))).toEqual(["A", "C", "B"]);
    expect(ids(sortDeals(deals, "name", "asc"))).toEqual(["A", "B", "C"]);
    expect(ids(sortDeals(deals, "amount", "desc"))).toEqual(["C", "B", "A"]);
    expect(ids(sortDeals(deals, "days", "desc"))).toEqual(["B", "A", "C"]);
  });

  it("says one thing about a deal, the most urgent first", () => {
    const offers = { sent: 5, replied: 3, offers: 1, declined: 2, expired: 0 };
    // An offer nobody has acted on for three days comes before a quiet deal.
    expect(
      dealStatus(
        deal({
          id: "a",
          stage: "OFFERS_RECEIVED",
          lenders: offers,
          stageChangedAt: ago(4),
          quietDays: 9,
        }),
        now.getTime(),
      ),
    ).toMatchObject({ label: "Offer unanswered 4d", tone: "good", rank: 60 });
    expect(
      dealStatus(
        deal({ id: "b", stage: "OFFERS_RECEIVED", lenders: offers, stageChangedAt: ago(1) }),
        now.getTime(),
      ),
    ).toBeNull();
    expect(dealStatus(deal({ id: "c", unread: true, quietDays: 20 }), now.getTime())?.label).toBe(
      "Application not read · open to retry",
    );
    expect(dealStatus(deal({ id: "d", quietDays: 16 }), now.getTime())).toMatchObject({
      rank: 40,
      tone: "warn",
    });
    expect(dealStatus(deal({ id: "e", quietDays: 8 }), now.getTime())).toMatchObject({
      rank: 30,
      label: "Quiet 8d · follow up",
    });
    // Where a deal is waiting is information, not a call to act.
    expect(
      dealStatus(
        deal({ id: "f", stage: "DOCS_RECEIVED", sent: false, signed: false, linkSent: true }),
        now.getTime(),
      ),
    ).toEqual({ rank: 0, tone: "wait", label: "Waiting for the merchant to sign" });
    expect(dealStatus(deal({ id: "g" }), now.getTime())).toBeNull();
  });

  it("sorts by what needs a person unless told otherwise, and keeps test deals off the list", () => {
    expect(parseListQuery({}).sort).toBe("attention");
    const deals = [
      deal({ id: "moving", stageChangedAt: ago(1) }),
      deal({ id: "quiet", quietDays: 9 }),
      deal({ id: "very quiet", quietDays: 30 }),
      deal({ id: "TEST one", legalName: "TEST one LLC", isTest: true, quietDays: 40 }),
    ];
    const base = parseListQuery({});
    expect(sortDeals(filterDeals(deals, base), "attention", "desc").map((d) => d.id)).toEqual([
      "very quiet",
      "quiet",
      "moving",
    ]);
    expect(filterDeals(deals, parseListQuery({ test: "1" }))).toHaveLength(4);
    expect(
      ["TEST Sample Grill LLC", "test co", "Testa Rossa Cafe", "Contest LLC"].map(isTestName),
    ).toEqual([true, true, false, false]);
  });

  it("puts the deal that has waited longest first among equally urgent ones", () => {
    const offers = { sent: 3, replied: 2, offers: 1, declined: 1, expired: 0 };
    const waiting = (id: string, days: number) =>
      deal({
        id,
        stage: "OFFERS_RECEIVED",
        lenders: offers,
        stageChangedAt: new Date(Date.now() - days * 86_400_000),
        lastActivityAt: null,
        lastSentAt: null,
      });
    const deals = [waiting("4 days", 4), waiting("38 days", 38), waiting("12 days", 12)];
    expect(sortDeals(deals, "attention", "desc").map((d) => d.id)).toEqual([
      "38 days",
      "12 days",
      "4 days",
    ]);
    expect(sortDeals(deals, "attention", "asc").map((d) => d.id)).toEqual([
      "4 days",
      "12 days",
      "38 days",
    ]);
  });

  it("filters by grade, requested amount, offers and what needs a person", () => {
    const deals = [
      deal({ id: "small A", paperGrade: "A", requestedAmount: 10_000 }),
      deal({ id: "mid C", paperGrade: "C", requestedAmount: 25_000, quietDays: 9 }),
      deal({
        id: "big offer",
        requestedAmount: 250_000,
        lenders: { sent: 4, replied: 2, offers: 1, declined: 1, expired: 0 },
      }),
      deal({ id: "no amount", requestedAmount: null }),
    ];
    const ids = (p: Record<string, string>) =>
      filterDeals(deals, parseListQuery(p)).map((d) => d.id);
    expect(ids({ grade: "C" })).toEqual(["mid C"]);
    expect(ids({ grade: "Z" })).toHaveLength(4);
    expect(ids({ amount: "lt25" })).toEqual(["small A"]);
    expect(ids({ amount: "25to100" })).toEqual(["mid C"]);
    expect(ids({ amount: "gt100" })).toEqual(["big offer"]);
    expect(ids({ amount: "bogus" })).toHaveLength(4);
    expect(ids({ offer: "1" })).toEqual(["big offer"]);
    expect(ids({ attention: "1" })).toEqual(["mid C"]);
  });
});
