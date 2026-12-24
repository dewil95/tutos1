import { getPrisma, purgeTenant, type PrismaClient } from "@mca/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dealStatus, type ListDeal } from "./dealList";
import {
  businessDaysAfter,
  fundedProgress,
  fundedTerms,
  markRenewals,
  paymentsDue,
  type FundedTerms,
  type SavedFunding,
} from "./fundedProgress";
import { formatTelegramEvent } from "./telegram";
import { databaseReady } from "./testDb";

// Made-up deals and lenders. 2026-11-02 is a Monday.
const at = (s: string) => new Date(`${s}T17:00:00Z`);
const NOTHING: SavedFunding = {
  fundedAt: null,
  amount: null,
  payback: null,
  payment: null,
  frequency: null,
  lender: null,
};
const terms = (over: Partial<FundedTerms>): FundedTerms => ({
  fundedAt: at("2026-11-02"),
  amount: 20000,
  payback: 30000,
  payment: 300,
  frequency: "DAILY",
  payments: null,
  lender: "Lender One",
  guessed: false,
  ...over,
});

describe("how much of a funded deal is paid (an estimate)", () => {
  it("counts business days after the funding", () => {
    expect(businessDaysAfter(at("2026-11-02"), at("2026-11-02"))).toBe(0);
    expect(businessDaysAfter(at("2026-11-02"), at("2026-11-06"))).toBe(4); // Tue to Fri
    expect(businessDaysAfter(at("2026-11-02"), at("2026-11-09"))).toBe(5); // the weekend adds none
    expect(businessDaysAfter(at("2026-11-06"), at("2026-11-08"))).toBe(0); // Fri to Sun
    expect(businessDaysAfter(at("2026-11-02"), at("2026-12-28"))).toBe(40);
    expect(paymentsDue(at("2026-11-02"), "WEEKLY", at("2026-12-28"))).toBe(8);
    expect(paymentsDue(at("2026-11-02"), "BIWEEKLY", at("2026-12-28"))).toBe(4);
    expect(paymentsDue(at("2026-11-02"), "MONTHLY", at("2026-12-28"))).toBe(1);
  });

  it("works out the percent, the dollars and the renewal marks from payment and payback", () => {
    // 40 business days at $300 = $12,000 of $30,000.
    const p = fundedProgress(terms({}), at("2026-12-28"))!;
    expect(p).toMatchObject({ pct: 40, paid: 12000, remaining: 18000, mark: 40, nextMark: 50 });
    expect(p.assumedDaily).toBe(false);
    // 60 payments left, one a business day.
    expect(p.payoffAt?.toISOString().slice(0, 10)).toBe("2027-03-22");
    expect(fundedProgress(terms({}), at("2026-11-20"))).toMatchObject({
      pct: 14,
      mark: null,
      nextMark: 40,
    });
    expect(fundedProgress(terms({}), at("2027-01-20"))).toMatchObject({
      pct: 57,
      mark: 50,
      nextMark: 60,
    });
    // Never over 100, and nothing left to pay.
    expect(fundedProgress(terms({}), at("2027-09-01"))).toMatchObject({
      pct: 100,
      remaining: 0,
      mark: 100,
      nextMark: null,
      payoffAt: null,
    });
  });

  it("falls back to the number of payments, and says when daily payments are assumed", () => {
    const p = fundedProgress(
      terms({ payment: null, frequency: null, payments: 80 }),
      at("2026-12-28"),
    )!;
    expect(p).toMatchObject({ pct: 50, paid: 15000, mark: 50, assumedDaily: true });
    expect(
      fundedProgress(terms({ payment: 1500, frequency: "WEEKLY" }), at("2026-12-28")),
    ).toMatchObject({ pct: 40 });
    // Neither a payment with its payback nor a number of payments: no guess.
    expect(fundedProgress(terms({ payment: null, payments: null }), at("2026-12-28"))).toBeNull();
    expect(fundedProgress(terms({ payback: null, payments: null }), at("2026-12-28"))).toBeNull();
  });
});

const reply = (id: string, day: string, intent: string, extra: object = {}) => ({
  id,
  occurredAt: at(day),
  aiSummary: {
    intent,
    offers: [],
    stips: [],
    summary: "as read",
    funded: {
      amount: null,
      commissionAmount: null,
      clawbackDays: null,
      requiresConfirmationReply: false,
    },
    ...extra,
  },
});
const ladder = [
  {
    advanceAmount: 15000,
    factorRate: 1.49,
    paybackAmount: 22350,
    paymentAmount: 279,
    paymentFrequency: "DAILY",
    termDays: 80,
  },
  {
    advanceAmount: 20000,
    factorRate: 1.45,
    paybackAmount: 29000,
    paymentAmount: 290,
    paymentFrequency: "DAILY",
    termDays: 100,
  },
];

describe("the funded terms, typed or worked out", () => {
  const files = [
    {
      status: "APPROVED",
      funderName: "Lender One",
      rawStatusLog: [
        { activityId: "o1", intent: "APPROVED" },
        { activityId: "f1", intent: "FUNDED" },
      ],
    },
    {
      status: "APPROVED",
      funderName: "Lender Two",
      rawStatusLog: [{ activityId: "o2", intent: "APPROVED" }],
    },
  ];
  const replies = [
    reply("o1", "2026-10-26", "APPROVED", { offers: ladder }),
    reply("f1", "2026-11-02", "FUNDED", {
      funded: {
        amount: 15000,
        commissionAmount: 900,
        clawbackDays: 30,
        requiresConfirmationReply: false,
      },
    }),
    reply("o2", "2026-10-27", "APPROVED", { offers: [{ advanceAmount: 40000, factorRate: 1.3 }] }),
  ];
  const noSold = { amount: null, factor: null, termDays: null };

  it("takes the lender that sent the funded email, its funded amount and the matching offer row", () => {
    const t = fundedTerms(NOTHING, noSold, at("2026-11-05"), files, replies);
    expect(t).toMatchObject({
      lender: "Lender One",
      fundedAt: at("2026-11-02"),
      amount: 15000,
      payback: 22350,
      payment: 279,
      frequency: "DAILY",
      guessed: true,
    });
  });

  it("uses the terms sold to the merchant when contracts were requested", () => {
    const t = fundedTerms(
      NOTHING,
      { amount: 20000, factor: 1.45, termDays: 100 },
      at("2026-11-05"),
      [files[1]!],
      [],
    );
    // No funded email: the date the deal moved to Funded, and a payback from the factor.
    expect(t).toMatchObject({
      fundedAt: at("2026-11-05"),
      amount: 20000,
      payback: 29000,
      payments: 100,
    });
    expect(fundedProgress(t, at("2026-12-31"))).toMatchObject({ pct: 40 });
  });

  it("lets what the team typed win, and guesses no lender between two plain offers", () => {
    const typed = fundedTerms(
      {
        fundedAt: at("2026-11-03"),
        amount: 18000,
        payback: 26000,
        payment: 1300,
        frequency: "WEEKLY",
        lender: "Lender Two",
      },
      noSold,
      at("2026-11-05"),
      files,
      replies,
    );
    expect(typed).toMatchObject({
      lender: "Lender Two",
      fundedAt: at("2026-11-03"),
      amount: 18000,
      payback: 26000,
      payment: 1300,
      frequency: "WEEKLY",
      guessed: false,
    });
    const two = files.map((f) => ({ ...f, rawStatusLog: [f.rawStatusLog[0]!] }));
    const open = fundedTerms(NOTHING, noSold, at("2026-11-05"), two, replies);
    expect(open.lender).toBeNull();
    expect(fundedProgress(open, at("2026-12-28"))).toBeNull();
  });
});

describe("a funded deal on the list and in Telegram", () => {
  const deal = (funded: ListDeal["funded"]) =>
    ({
      stage: "FUNDED",
      lenders: { sent: 1, replied: 1, offers: 1, declined: 0, expired: 0 },
      quietDays: null,
      funded,
    }) as unknown as ListDeal;

  it("says the percent, and calls for the renewal past a mark", () => {
    expect(dealStatus(deal({ pct: 23, mark: null, renewalStarted: false }))).toMatchObject({
      label: "About 23% paid",
      tone: "wait",
    });
    expect(dealStatus(deal({ pct: 52, mark: 50, renewalStarted: false }))).toMatchObject({
      label: "Renewal · about 52% paid",
      tone: "good",
    });
    expect(dealStatus(deal({ pct: 52, mark: 50, renewalStarted: true }))?.label).toBe(
      "About 52% paid · renewal started",
    );
  });

  it("writes the renewal mark as its own Telegram line", () => {
    const line = formatTelegramEvent(
      {
        type: "renewal_mark",
        payload: { mark: 50, pct: 52, funder: "Lender One", remaining: 14400 },
        deal: { id: "d1", merchantName: "Sample Diner", requestedAmount: null, paperGrade: null },
      },
      "https://crm.test",
      false,
    );
    expect(line).toBe(
      '🔁 <b>Renewal · about 50% paid</b> · <a href="https://crm.test/deals/d1">Sample Diner</a> · Lender One · about $14,400 left · estimate',
    );
  });
});

describe.runIf(await databaseReady())("renewal marks on the timeline", () => {
  let prisma: PrismaClient;
  let tenantId = "";
  let dealId = "";

  beforeAll(async () => {
    prisma = getPrisma();
    tenantId = (
      await prisma.tenant.create({ data: { name: "Renewal Test", slug: `renewal-${Date.now()}` } })
    ).id;
    const merchant = await prisma.merchant.create({
      data: { tenantId, legalName: "Sample Diner LLC" },
    });
    dealId = (
      await prisma.deal.create({
        data: {
          tenantId,
          merchantId: merchant.id,
          stage: "FUNDED",
          fundedAt: at("2026-11-02"),
          fundedAmount: 20000,
          fundedPayback: 30000,
          fundedPayment: 300,
          fundedFrequency: "DAILY",
          fundedLender: "Lender One",
        },
      })
    ).id;
    // A deal still in offers is not looked at.
    await prisma.deal.create({
      data: {
        tenantId,
        merchantId: merchant.id,
        stage: "OFFERS_RECEIVED",
        fundedAt: at("2026-01-02"),
      },
    });
  });
  afterAll(async () => {
    await purgeTenant(prisma, tenantId);
  });
  const marks = async () =>
    (
      await prisma.dealEvent.findMany({
        where: { dealId, type: "renewal_mark" },
        orderBy: { createdAt: "asc" },
      })
    ).map((e) => (e.payload as { mark: number }).mark);

  it("writes each mark once, as the estimate passes it", async () => {
    expect(await markRenewals(prisma, tenantId, at("2026-11-20"))).toBe(0); // 14%
    expect(await markRenewals(prisma, tenantId, at("2026-12-28"))).toBe(1); // 40%
    expect(await markRenewals(prisma, tenantId, at("2026-12-29"))).toBe(0);
    // Past 50 and 60 since the last look: one line, for the highest.
    expect(await markRenewals(prisma, tenantId, at("2027-01-27"))).toBe(1); // 61%
    expect(await marks()).toEqual([40, 60]);
    const last = await prisma.dealEvent.findFirstOrThrow({
      where: { dealId, type: "renewal_mark" },
      orderBy: { createdAt: "desc" },
    });
    expect(last.payload).toMatchObject({ mark: 60, funder: "Lender One", guessed: false });
  });

  it("stops once the renewal deal was started", async () => {
    const funded = await prisma.deal.findUniqueOrThrow({ where: { id: dealId } });
    await prisma.deal.create({
      data: {
        tenantId,
        merchantId: funded.merchantId,
        parentDealId: dealId,
        isRenewal: true,
        stage: "DOCS_RECEIVED",
      },
    });
    expect(await markRenewals(prisma, tenantId, at("2027-09-01"))).toBe(0);
    expect(await marks()).toEqual([40, 60]);
  });
});
