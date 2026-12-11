import { describe, expect, it } from "vitest";
import type { LlmClient } from "../llm";
import type { FunderReply, OfferOption } from "../schemas/funderReply";
import { runFunderReplyParsing } from "./a8FunderReplyParsing";
import {
  describeOffer,
  guardReply,
  hasNumbers,
  labelledOffer,
  shorthandOffer,
  splitReply,
} from "./replyGuard";

// Every case here is a real lender message the CRM misread, with the names changed.

const row = (o: Partial<OfferOption>): OfferOption => ({
  advanceAmount: 0,
  factorRate: null,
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

const read = (intent: FunderReply["intent"], offers: OfferOption[] = []): FunderReply => ({
  intent,
  isAutomated: false,
  merchantName: "Sample Tacos LLC",
  funderName: "Lender",
  declineReasons: [],
  declineCategory: null,
  offers,
  offerBaseline: {
    approvalAmount: offers[0]?.advanceAmount ?? null,
    numberOfPayments: null,
    paymentFrequency: null,
    buyRate: null,
  },
  stips: [],
  questionsForBroker: [],
  links: [],
  funded: {
    amount: null,
    commissionAmount: null,
    clawbackDays: null,
    requiresConfirmationReply: false,
  },
  forwardedToAlternateFunder: null,
  offerInImage: false,
  summary: "x",
  confidence: 0.8,
});

const SUBJECT = "Re: New Deal Submission - Sample Tacos LLC";
const QUOTED =
  "\n\nOn Fri, 13 Nov 2026 12:07:34 +0000, Alex Owens subs@lender.com\nwrote:\nFunding approval\nApproval amount\n$15,000.00\nNumber of payments\n100\n$207.00\n1.38\n";
const check = (
  reply: FunderReply,
  body: string,
  extra: { attachments?: number; previousOffer?: OfferOption[] } = {},
) => guardReply(reply, { subject: SUBJECT, body, attachments: 0, ...extra });

describe("the newest message and the quoted history", () => {
  it("cuts at a quote header that wraps onto a second line", () => {
    const { newest, quoted } = splitReply(
      "Team any movement here ?\n\nOn Wed, Nov 4, 2026 at 9:14 AM Lender Underwriting <subs@lender.com>\nwrote:\n> Approved - $20K $599 daily 50 days.",
    );
    expect(newest.trim()).toBe("Team any movement here ?");
    expect(quoted).toContain("$20K $599 daily");
  });

  it("cuts at quoted lines and keeps a bare forward whole", () => {
    expect(splitReply("Docs out\n> $7,000 70 days").newest.trim()).toBe("Docs out");
    const forward =
      "\n---------- Forwarded message ---------\nFrom: Lender <a@b.com>\n$10k 40 days";
    expect(splitReply(forward).newest).toBe(forward);
  });

  it("does not take phone numbers, links or picture ids for terms", () => {
    expect(
      hasNumbers(
        "Whats needed here team?\n--\nThe Team\n+1 (929) 691-4342\n[cid:9e00ec42-f1ab]\nhttps://lender.com/a1",
      ),
    ).toBe(false);
    expect(hasNumbers("50 days max")).toBe(true);
  });
});

describe("offers copied from the quoted history", () => {
  const copied = [row({ advanceAmount: 15000, factorRate: 1.38, termDays: 100 })];

  it("a chase is a follow-up with no offer of its own", () => {
    for (const text of [
      "Whats needed here team?",
      "In competition, first to sign docs wins!",
      "REQ DOCS",
    ]) {
      const { reply, changes } = check(read("APPROVED", copied), text + QUOTED);
      expect(reply.intent).toBe("FOLLOW_UP");
      expect(reply.offers).toEqual([]);
      expect(reply.offerBaseline.approvalAmount).toBeNull();
      expect(changes).toContain("offer copied from the quoted history removed");
    }
  });

  it("an approval with no numbers stays an approval, without rows", () => {
    const { reply } = check(read("APPROVED", copied), "Team, we got approved here." + QUOTED);
    expect(reply.intent).toBe("APPROVED");
    expect(reply.offers).toEqual([]);
  });

  it("docs out or a funding call keeps its meaning and loses the copied rows", () => {
    const { reply } = check(
      read("FUNDING_CALL", copied),
      "The UW is not available until 1:45, pls confirm" + QUOTED,
    );
    expect(reply.intent).toBe("FUNDING_CALL");
    expect(reply.offers).toEqual([]);
  });

  it("keeps a short change to the earlier offer", () => {
    const revised = [row({ advanceAmount: 15000, factorRate: 1.38, termDays: 50 })];
    const { reply, changes } = check(read("OFFER_REVISED", revised), "50 days max" + QUOTED);
    expect(reply.offers).toEqual(revised);
    expect(changes).toEqual([]);
  });

  it("keeps rows read from an attached file", () => {
    const { reply } = check(read("APPROVED", copied), "Here is the current approval", {
      attachments: 1,
    });
    expect(reply.offers).toEqual(copied);
  });
});

describe("rows without an amount", () => {
  it("takes the amount already offered", () => {
    const { reply } = check(
      read("APPROVED", [row({ numberOfPayments: 9, paymentFrequency: "WEEKLY" })]),
      "9 weeks",
      { previousOffer: [row({ advanceAmount: 8000, factorRate: 1.55 })] },
    );
    expect(reply.offers[0]).toMatchObject({ advanceAmount: 8000, numberOfPayments: 9 });
  });

  it("drops the row when no amount is known", () => {
    const { reply } = check(read("APPROVED", [row({ numberOfPayments: 9 })]), "9 weeks");
    expect(reply.offers).toEqual([]);
  });
});

describe("one-line offers", () => {
  it("reads the shorthand lenders use", () => {
    expect(shorthandOffer("$50k @ 26 weeks competing here\n--")).toMatchObject({
      advanceAmount: 50000,
      numberOfPayments: 26,
      paymentFrequency: "WEEKLY",
      termDays: null,
    });
    expect(shorthandOffer("$12 @ 25 weeks")).toMatchObject({ advanceAmount: 12000 });
    expect(shorthandOffer("20K 599 daily\nSubmissions")).toMatchObject({
      advanceAmount: 20000,
      paymentAmount: 599,
      paymentFrequency: "DAILY",
      numberOfPayments: null,
    });
    expect(shorthandOffer("Approved - $20K $599 daily 50 days.")).toMatchObject({
      advanceAmount: 20000,
      paymentAmount: 599,
      termDays: 50,
    });
    expect(shorthandOffer("*Offer: $20k, 13w*")).toMatchObject({
      advanceAmount: 20000,
      numberOfPayments: 13,
      paymentFrequency: "WEEKLY",
    });
    expect(shorthandOffer("35K 110d\nNeed CC's")).toMatchObject({
      advanceAmount: 35000,
      termDays: 110,
    });
  });

  it("leaves everything else alone", () => {
    for (const text of [
      "9 weeks",
      "50 days max",
      "Pass- no room",
      "Merchant got funded 30K 85 days in MTD",
      "Current Balance is $775.00",
      "Any updates on this offer?",
      "Request Code 75F46P",
      "1.50 10%",
    ])
      expect(shorthandOffer(text)).toBeNull();
  });

  it("turns a missed one-line offer into an approval", () => {
    const { reply, changes } = check(read("FOLLOW_UP"), "$50k @ 26 weeks competing here\n--");
    expect(reply.intent).toBe("APPROVED");
    expect(reply.offers).toHaveLength(1);
    expect(reply.offerBaseline.approvalAmount).toBe(50000);
    expect(changes).toEqual(["one-line offer read by rule", "read as an offer"]);
  });

  it("never turns a decline into an offer", () => {
    const { reply } = check(read("DECLINED"), "$50k @ 26 weeks was the max, we pass");
    expect(reply.intent).toBe("DECLINED");
    expect(reply.offers).toEqual([]);
  });
});

describe("an approval notice that lists required documents", () => {
  const notice =
    "[image: logo] <https://lender.com/>\nPending final verification\nApproval Notice\n[image: Image] Merchant:  SAMPLE TACOS LLC\n[image: Image] Approved Amount\n$20,000.00\n[image: Image] Daily Payment\n[image: Image] Term\n30 Days\n      Final terms are subject to underwriting and verification.\nDocumentation Required\n1. Government ID\n2. Voided check";

  it("is read as an offer", () => {
    expect(labelledOffer(notice)).toMatchObject({
      advanceAmount: 20000,
      termDays: 30,
      paymentFrequency: "DAILY",
      paymentAmount: null,
    });
    const stips = { ...read("STIP_REQUEST"), stips: ["Government ID", "Voided check"] };
    const { reply } = check(stips, notice);
    expect(reply.intent).toBe("APPROVED");
    expect(reply.offers[0]!.advanceAmount).toBe(20000);
    expect(reply.stips).toEqual(["Government ID", "Voided check"]);
  });

  it("reads the payment when the notice gives it, and needs both amount and term", () => {
    expect(
      labelledOffer("Approval Amount: $15,000\nDaily Payment: $312.50\nTerm: 60 Days"),
    ).toMatchObject({ advanceAmount: 15000, paymentAmount: 312.5, termDays: 60 });
    expect(labelledOffer("Amount requested $20,000, term 30 days")).toBeNull();
    expect(labelledOffer("Approved Amount $20,000.00")).toBeNull();
  });
});

describe("what the model is given", () => {
  it("gets the newest message, the history and the earlier offer as separate parts", async () => {
    let prompt = "";
    const client = {
      provider: "gemini",
      structured: async (input: { user: { type: string; text?: string }[] }) => {
        prompt = input.user[0]!.text ?? "";
        return { data: read("FOLLOW_UP"), record: { costUsd: 0 }, raw: null };
      },
    } as unknown as LlmClient;
    const previous = [row({ advanceAmount: 15000, factorRate: 1.38, termDays: 100 })];
    const res = await runFunderReplyParsing(client, {
      subject: SUBJECT,
      from: "subs@lender.com",
      body: "$50k @ 26 weeks competing here" + QUOTED,
      previousOffer: previous,
    });
    expect(prompt).toContain("--- NEWEST MESSAGE ---\n$50k @ 26 weeks competing here");
    expect(prompt).toContain("--- EARLIER MESSAGES (context only) ---");
    expect(prompt).toContain("--- LAST OFFER FROM THIS LENDER ON THIS FILE ---\n$15,000");
    expect(describeOffer(previous)).toBe("$15,000, factor 1.38, 100 days");
    // The checks run on what the model answered.
    expect(res.data.intent).toBe("APPROVED");
    expect(res.data.offers[0]!.advanceAmount).toBe(50000);
  });
});
