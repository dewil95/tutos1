import { describe, expect, it } from "vitest";
import {
  appendOffer,
  formatOfferBlock,
  formatOfferTerms,
  formatStipsBlock,
  formatTelegramEvent,
  hasPastedPicture,
  portalLinkFrom,
  stipList,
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

  it("says a pasted picture is a picture, not a portal", () => {
    const body = "Hi team,\nHere is the approval\n[cid:9e00ec42-f1ab-4c1d]\nhttps://lender.test";
    expect(hasPastedPicture(body)).toBe(true);
    expect(hasPastedPicture("Offers ready: https://portal.lender.test/offers/1")).toBe(false);
    const block = formatOfferBlock({
      type: "funder_approved",
      funder: "Picture Lender",
      offerInImage: true,
      portalUrl: "https://lender.test",
      pastedPicture: true,
      summary: "Approved",
    });
    expect(block).toBe(
      "<b>Picture Lender</b>\n  • offer received: the terms are in a picture the CRM could not read (open the email)",
    );
    expect(block).not.toContain("portal");
  });

  it("puts a request for documents in the deal's message, one line per document", () => {
    const header = '📎 <b>Stips</b> · <a href="x/deals/d1">Sample Diner</a>';
    const asks = formatStipsBlock({
      funder: "Sample Lender",
      stips: ["Voided check", " Driver's  license ", "", "MTD <November>"],
      summary: "Needs three documents",
    });
    expect(asks).toBe(
      "<b>Sample Lender</b> · 📎 asks for documents\n  • Voided check\n  • Driver's license\n  • MTD &lt;November&gt;",
    );
    // The same message keeps growing: the offer that follows goes under the request.
    const first = appendOffer(null, header, asks);
    const offer = formatOfferBlock({
      type: "funder_approved",
      funder: "Other Lender",
      offers: [option({ termDays: 80 })],
      stips: ["Proof of ownership", "Landlord contact"],
      summary: null,
    });
    expect(offer).toBe(
      "<b>Other Lender</b>\n  • $15,000 · × 1.45 · 80 days\n  📎 needs: Proof of ownership; Landlord contact",
    );
    expect(appendOffer(first.body, header, offer)).toMatchObject({ fresh: false });
    // No list read from the email: the summary stands in; a long list is cut.
    expect(formatStipsBlock({ funder: null, stips: [], summary: "See the email" })).toBe(
      "<b>Lender</b> · 📎 asks for documents\n  • See the email",
    );
    const many = stipList(Array.from({ length: 11 }, (_, i) => `Document ${i + 1}`));
    expect(many).toHaveLength(9);
    expect(many[8]).toBe("and 3 more");
    expect(stipList(["x".repeat(200)])[0]).toHaveLength(90);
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
