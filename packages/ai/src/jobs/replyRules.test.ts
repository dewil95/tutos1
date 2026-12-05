import { describe, expect, it } from "vitest";
import { FunderReplySchema } from "../schemas/funderReply";
import { classifyReplyByRules, newestPart } from "./replyRules";

const reply = (subject: string, body: string, funder = "Mazal Funders") =>
  classifyReplyByRules({
    subject,
    body,
    from: "subs@lender.com",
    knownFunderName: funder,
    merchantName: "Sample Tacos LLC",
  });

describe("lender replies read by rules, not the model", () => {
  it("reads templated receipts", () => {
    const r = reply(
      "Re: New Deal Submission - Sample Tacos LLC",
      "SUBMISSION RECEIVED / FILE IN REVIEW\n\nThank you for your submission.\n\nOn Tue, Nov 4, 2026 Jonas wrote:\n> New Deal Submission - Sample Tacos LLC $40,000 requested at 1.45",
    );
    expect(r?.intent).toBe("ACKNOWLEDGED");
    expect(r?.summary).toBe(
      "Mazal Funders acknowledged receipt of the submission for Sample Tacos LLC.",
    );
    expect(FunderReplySchema.safeParse(r).success).toBe(true);
    expect(
      reply(
        "Application submission for Sample Tacos with ID 946240",
        "Thank you. Application received and being processed; update expected within 2-4 hours.",
        "Extra Business Funding",
      )?.intent,
    ).toBe("ACKNOWLEDGED");
  });

  it("reads templated declines with the reason and its category", () => {
    const lendini = reply(
      "Application ineligible: SAMPLE TACOS LL - Lendini",
      "Hi Cristian,\n\nApplication ineligible: Sample Tacos LL - Industry\n\nRegards, Lendini",
      "Lendini / Funding Metrics",
    );
    expect(lendini).toMatchObject({ intent: "DECLINED", declineCategory: "INDUSTRY" });
    const essential = reply(
      "SAMPLE TACOS LLC has been Declined",
      "The file has been declined. Reason: DQ - INDUSTRY",
      "Essential Funding",
    );
    expect(essential).toMatchObject({ intent: "DECLINED", declineCategory: "INDUSTRY" });
    expect(essential?.declineReasons[0]).toMatch(/INDUSTRY/);
    const zlur = reply(
      "Re: New Deal Submission - Sample Tacos LLC",
      "Unfortunately your submission has been declined.\n\nThank you,\nZlur",
      "Zlur",
    );
    expect(zlur).toMatchObject({ intent: "DECLINED", declineCategory: "NO_REASON_GIVEN" });
    expect(
      reply(
        "Decline: New Deal Submission - Sample Tacos LLC",
        "Declined due to low revenue and bad balances.",
        "TMR Now",
      ),
    ).toMatchObject({ intent: "DECLINED", declineCategory: "LOW_REVENUE" });
  });

  it("reads a renewal notice", () => {
    const r = reply(
      "Re: The Merchant ASK FRANKIE LLC is Now Eligible For Renewal!",
      "Good news: the merchant is now eligible for renewal. Reply to request terms.",
      "Mazal Funders",
    );
    expect(r?.intent).toBe("OTHER");
    expect(r?.summary).toContain("eligible for renewal");
  });

  it("recognises marketing blasts and leaves them out of the deal", () => {
    expect(
      reply(
        "🔥 It's the 1st: here's exactly what we're funding (and paying) this month",
        "We are open and funding! 12 points on every deal. Unsubscribe here.",
        "Palisades Advance",
      )?.intent,
    ).toBe("MARKETING");
  });

  it("hands anything with terms, asks or a decision it cannot read to the model", () => {
    expect(
      reply(
        "Re: New Deal Submission - Sample Tacos LLC",
        "Approved: $15,000 at 1.45, 80 daily payments of $272, 12 points.",
      ),
    ).toBeNull();
    expect(
      reply(
        "Re: New Deal Submission - Sample Tacos LLC",
        "Please send the September statement and a voided check.",
      ),
    ).toBeNull();
    // A decline that still carries numbers may be a counter: the model decides.
    expect(
      reply(
        "Re: New Deal Submission - Sample Tacos LLC",
        "We can't do $40k but can offer $15,000 at 1.49 instead.",
      ),
    ).toBeNull();
    // A "Re:" with marketing words is still a reply about a file, not a blast.
    expect(
      reply(
        "Re: New Deal Submission - Sample Tacos LLC",
        "We're open and funding, update later today.",
      ),
    ).toBeNull();
  });

  it("looks only at the newest message, not the quoted history", () => {
    const body =
      "Declined.\n\nOn Mon, Nov 3, 2026 at 2:00 PM Jonas <j@x.co> wrote:\n> Approved $15,000 at 1.45";
    expect(newestPart(body).trim()).toBe("Declined.");
    expect(reply("Re: New Deal Submission - Sample Tacos LLC", body)?.intent).toBe("DECLINED");
  });
});
