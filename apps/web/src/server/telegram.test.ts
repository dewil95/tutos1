import { describe, expect, it } from "vitest";
import {
  appendOffer,
  formatOfferBlock,
  formatOfferTerms,
  formatTelegramEvent,
  portalLinkFrom,
  telegramConfig,
  telegramEventFor,
} from "./telegram";

const option = (o: Partial<Parameters<typeof formatOfferTerms>[0]>) => ({
  advanceAmount: 15000,
  factorRate: 1.45,
  paybackAmount: null,
  paymentAmount: null,
  paymentFrequency: null,
  numberOfPayments: null,
  termDays: null,
  commissionPoints: null,
  commissionAmount: null,
  originationFeePct: null,
  originationFeeAmount: null,
  otherFees: [],
  netFundingAmount: null,
  ...o,
});

describe("telegram updates", () => {
  const deal = {
    id: "d1",
    merchantName: "Surf's Up <Pool>",
    requestedAmount: 40000,
    paperGrade: "B",
  };

  it("maps deal events to what a chat subscribed to", () => {
    expect(telegramEventFor("funder_approved")).toBe("offer");
    expect(telegramEventFor("funder_offer_revised")).toBe("offer");
    expect(telegramEventFor("bank_scrub_completed")).toBe("scrubbed");
    expect(telegramEventFor("application_edited")).toBeNull();
  });

  it("writes the offer as business, lender, then one line per option", () => {
    const line = formatTelegramEvent(
      {
        type: "funder_approved",
        payload: { funder: "Mazal Funders", summary: "Approved" },
        deal,
        offers: [
          option({
            termDays: 80,
            paymentAmount: 224,
            paymentFrequency: "DAILY",
            commissionPoints: 12,
          }),
          option({
            advanceAmount: 20000,
            factorRate: 1.49,
            numberOfPayments: 100,
            paymentFrequency: "DAILY",
            paymentAmount: 298,
          }),
        ],
      },
      "https://crm.example",
      false,
    );
    expect(line).toBe(
      [
        '💰 <b>Offer</b> · <a href="https://crm.example/deals/d1">Surf\'s Up &lt;Pool&gt;</a> · Mazal Funders',
        "  • $15,000 · × 1.45 · $224 daily · 80 days · 12 pts",
        "  • $20,000 · × 1.49 · $298 daily · 100 payments",
      ].join("\n"),
    );
  });

  it("says so when the terms are in a picture, and falls back to the summary", () => {
    const base = {
      type: "funder_approved",
      payload: { funder: "Loan23", summary: "Approved, see grid" },
      deal,
    };
    expect(formatTelegramEvent({ ...base, offerInImage: true }, "x", true)).toBe(
      "💰 <b>Offer</b> · a deal · Loan23\n  • terms in a picture or portal link: open the email",
    );
    expect(formatTelegramEvent(base, "x", true)).toBe(
      "💰 <b>Offer</b> · a deal · Loan23\n  • Approved, see grid",
    );
    expect(
      formatOfferTerms(
        option({ paybackAmount: 21750, originationFeePct: 10, netFundingAmount: 13500 }),
      ),
    ).toBe("$15,000 · × 1.45 · → $21,750 · 10% orig · net $13,500");
  });

  it("hides the merchant and the request for outsiders, keeps lender and terms", () => {
    const line = formatTelegramEvent(
      { type: "funder_declined", payload: { funder: "Zlur", summary: "Industry" }, deal },
      "https://crm.example",
      true,
    );
    expect(line).toBe("❌ <b>Declined</b> · a deal · Zlur · Industry");
    expect(line).not.toContain("Surf");
    expect(
      formatTelegramEvent({ type: "application_uploaded", payload: {}, deal }, "x", true),
    ).toBe("🆕 <b>New deal</b> · a deal");
  });

  it("keeps one Offers message per business and adds each lender under the last", () => {
    const header = '💰 <b>Offers</b> · <a href="x/deals/d1">Surf\'s Up</a>';
    const mazal = formatOfferBlock({
      type: "funder_approved",
      funder: "Mazal Funders",
      offers: [option({ termDays: 80, commissionPoints: 12 })],
      summary: "Approved",
    });
    const first = appendOffer(null, header, mazal);
    expect(first).toEqual({
      body: `${header}\n\n<b>Mazal Funders</b>\n  • $15,000 · × 1.45 · 80 days · 12 pts`,
      fresh: true,
    });
    const zlur = formatOfferBlock({
      type: "funder_offer_revised",
      funder: "Zlur",
      offers: [option({ advanceAmount: 9000, factorRate: 1.52 })],
      summary: null,
    });
    const second = appendOffer(first.body, header, zlur);
    expect(second.fresh).toBe(false);
    expect(second.body.split("\n\n")).toHaveLength(3);
    expect(second.body.endsWith("<b>Zlur</b> · revised\n  • $9,000 · × 1.52")).toBe(true);
    // Near Telegram's limit, the next lender starts a fresh message with the header again.
    expect(appendOffer("x".repeat(3790), header, zlur).fresh).toBe(true);
  });

  it("points at the lender's portal when the terms live there", () => {
    const body =
      "Your PreApproved offers are ready. Review & accept: https://portal.fundingmetrics.com/offers/abc123?x=1. Logo: https://cdn.x.com/logo.png — unsubscribe https://x.com/unsubscribe";
    expect(portalLinkFrom(body)).toBe("https://portal.fundingmetrics.com/offers/abc123?x=1");
    expect(portalLinkFrom("no links here")).toBeNull();
    const withLink = formatOfferBlock({
      type: "funder_approved",
      funder: "Lendini",
      offerInImage: true,
      portalUrl: "https://portal.fundingmetrics.com/offers/abc123",
      summary: "Offers ready in the portal",
    });
    expect(withLink).toBe(
      '<b>Lendini</b>\n  • offer received: the terms are in the lender\'s portal → <a href="https://portal.fundingmetrics.com/offers/abc123">open it</a>',
    );
    expect(
      formatOfferBlock({
        type: "funder_approved",
        funder: "Lendini",
        offerInImage: true,
        summary: null,
      }),
    ).toContain("no link in the email");
  });

  it("reads the config out of the tenant settings blob, tolerating absence", () => {
    expect(telegramConfig(null)).toEqual({ token: null, chats: [], cursorAt: null });
    expect(
      telegramConfig({
        telegram: {
          token: "v1.x",
          chats: [{ id: "1", label: "me", hideNames: false, events: ["offer"] }],
        },
      }).chats[0]!.events,
    ).toEqual(["offer"]);
  });
});
