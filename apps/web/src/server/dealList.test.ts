import { describe, expect, it } from "vitest";
import {
  columnOf,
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
  lenders: { sent: 0, replied: 0, offers: 0, declined: 0 },
  ...over,
});

describe("deal list", () => {
  it("summarises where the lenders stand", () => {
    expect(
      lenderSummary(["SENT", "SENT", "DECLINED", "APPROVED", "DRAFT", "WITHDRAWN", "EXPIRED"]),
    ).toEqual({ sent: 5, replied: 3, offers: 1, declined: 2 });
  });

  it("puts a signed, unsent file in Ready to shop and a sent one in Submitted", () => {
    expect(columnOf({ stage: "DOCS_RECEIVED", signed: true, sent: false })).toBe("ready");
    expect(columnOf({ stage: "DOCS_RECEIVED", signed: false, sent: false })).toBe("preparing");
    expect(columnOf({ stage: "SUBMITTED", signed: true, sent: true })).toBe("submitted");
    expect(columnOf({ stage: "RENEWAL_ELIGIBLE", signed: true, sent: true })).toBe("funded");
  });

  it("reads the filters from the URL and ignores nonsense", () => {
    expect(parseListQuery({})).toEqual({
      stage: null,
      rep: null,
      q: "",
      quiet: false,
      sort: "activity",
      dir: "desc",
    });
    expect(parseListQuery({ stage: "offers", rep: "none", q: " surf ", quiet: "1" })).toMatchObject(
      { stage: "offers", rep: "none", q: "surf", quiet: true },
    );
    expect(parseListQuery({ stage: "bogus", sort: "bogus", dir: "sideways" })).toMatchObject({
      stage: null,
      sort: "activity",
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
});
