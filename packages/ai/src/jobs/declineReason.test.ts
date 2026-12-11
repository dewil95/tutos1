import { describe, expect, it } from "vitest";
import {
  cleanReason,
  declineCategoryFor,
  isReasonLabel,
  reasonsUnderHeading,
} from "./declineReason";

describe("a heading kept in place of the reason", () => {
  it("knows a heading from a reason", () => {
    for (const label of [
      "the following reason/s:",
      "the following reason(s):",
      "(s):",
      "Rejection Details:",
      "Reason",
      ":*",
      "*",
      "the",
      "FOR DECLINE",
      "Decline Reason(s)",
      "*Lead Name:* New Deal Submission - Sample Tacos LLC",
      "Unfortunately your submission has been declined.",
    ])
      expect(isReasonLabel(label), label).toBe(true);
    for (const real of ["Low rev", "pass balances", "3 new MCA within 45 days", "RAM", "no room"])
      expect(isReasonLabel(real), real).toBe(false);
  });
});

describe("reasons printed under a heading", () => {
  it("reads the line under a portal's 'Rejection Details / Lead Name / Reason'", () => {
    const body = [
      "We regret to inform you",
      "that we are unable to proceed with your request for the following reasons:",
      "",
      "Rejection Details:",
      "",
      "*Lead Name:* New Deal Submission - Sample Insurance Agency of",
      "Florida, Inc",
      "",
      "*Reason:*",
      "3 new MCA within 45 days",
      "",
      "We appreciate your understanding and will keep your information on file.",
    ].join("\n");
    expect(reasonsUnderHeading(body)).toEqual(["3 new MCA within 45 days"]);
  });

  it("reads a bulleted reason and drops the emphasis marks", () => {
    expect(
      reasonsUnderHeading(
        "This submission has been declined for one or more of the following reason(s):\n\n* *-Restricted Industry*\n\n\nIf you feel we made this decision in error, reach out.",
      ),
    ).toEqual(["Restricted Industry"]);
    expect(
      reasonsUnderHeading(
        "declined by the Underwriting\nDepartment for the following reasons:*\n\n- Insufficient revenue in August + low previous funding + bad balances\n\nIf you believe this submission has been declined incorrectly please resend.",
      ),
    ).toEqual(["Insufficient revenue in August + low previous funding + bad balances"]);
  });

  it("reads a reason under a lead-in that wraps onto the next line", () => {
    expect(
      reasonsUnderHeading(
        "Unfortunately, we are unable to approve it at this time due to the\nfollowing reason(s):\n\nDecline Reason(s)\nWEAK LEDGER ACTIVITY\nWe look forward to receiving your next submission!",
      ),
    ).toEqual(["WEAK LEDGER ACTIVITY"]);
  });

  it("reads past blank and padded lines, and a 'Decline:' or 'Pass -' in front", () => {
    expect(
      reasonsUnderHeading(
        "we are going to pass on this file due to the following reason/s:\n                \n\n                \n          Low and negative ending daily balances\n            \n\n We appreciate your continued business.",
      ),
    ).toEqual(["Low and negative ending daily balances"]);
    expect(
      reasonsUnderHeading(
        "SAMPLE MARKET LLC has been Declined due to the following reason(s):\n\nDecline: EXCESSIVE SUBMISSIONS\n\n\n\nSincerely,\nSample Funding",
      ),
    ).toEqual(["EXCESSIVE SUBMISSIONS"]);
    expect(
      reasonsUnderHeading(
        "The deal below was DECLINED\n\n*REASON *\n\nPass - low balances in september\n\nThank you for your continued partnership.",
      ),
    ).toEqual(["low balances in september"]);
    expect(
      reasonsUnderHeading(
        "we will pass on this submission for the following reason:\n\nReason\n\nLow revenue\n\nThank you for submitting the file.",
      ),
    ).toEqual(["Low revenue"]);
  });

  it("finds nothing when the lender gave no reason", () => {
    expect(
      reasonsUnderHeading("Unfortunately your submission has been declined.\n\nThank you,\nZlur"),
    ).toEqual([]);
    expect(
      reasonsUnderHeading("declined for the following reason(s):\n\n\nSincerely,\nSample Funding"),
    ).toEqual([]);
  });

  it("leaves a reason on the heading's own line to the same-line reader", () => {
    expect(reasonsUnderHeading("Declined due to low revenue and bad balances.")).toEqual([]);
  });
});

describe("the kind of reason", () => {
  it("sorts lenders' own words into one fixed list", () => {
    const cases: [string, string][] = [
      ["Does not meet our minimum true revenue requirement of $30k each month", "LOW_REVENUE"],
      ["Low rev for industry", "LOW_REVENUE"],
      ["pass rev", "LOW_REVENUE"],
      ["inconsistent revenue", "DECLINING_DEPOSITS"],
      ["Poor Daily Ending Balances", "BAD_BALANCES"],
      ["6 low and 8 negative balances in latest month", "BAD_BALANCES"],
      ["WEAK LEDGER ACTIVITY", "BAD_BALANCES"],
      ["Overleveraged - 58%", "TOO_MANY_POSITIONS"],
      ["tight for another position", "TOO_MANY_POSITIONS"],
      ["no room", "TOO_MANY_POSITIONS"],
      ["3 new MCA within 45 days", "NEW_FUNDING_MTD"],
      ["Recent funding- We have a 30-day post-funding waiting period", "NEW_FUNDING_MTD"],
      ["Recent open default", "PAYMENT_HISTORY"],
      ["Max MCA Payment Bounces (weekly)", "PAYMENT_HISTORY"],
      ["stop payment on 09/02", "PAYMENT_HISTORY"],
      ["Has recent NYSCEF submission", "PAYMENT_HISTORY"],
      ["PRIOR DEFAULT AND/OR ACTIVE COLLECTIONS IDENTIFIED.", "PAYMENT_HISTORY"],
      ["merchant paying debt consolidation", "DEBT_SETTLEMENT"],
      ["pass no mca", "NO_MCA_HISTORY"],
      ["Minimum 2 months MCA history required", "NO_MCA_HISTORY"],
      ["we are not able to offer a first-position structure", "NO_MCA_HISTORY"],
      ["small funding", "DEAL_TOO_SMALL"],
      ["Decline - Low previous funding (1.5k)", "DEAL_TOO_SMALL"],
      ["Recent funding amount too low", "DEAL_TOO_SMALL"],
      ["Excessive Submissions", "OVER_SHOPPED"],
      ["excessive MCA inquiries", "OVER_SHOPPED"],
      ["Restricted SIC", "INDUSTRY"],
      ["Home Based Business", "INDUSTRY"],
      ["Not Funding Trucking Currently", "INDUSTRY"],
      ["we are not currently funding Texas files", "STATE"],
      ["Black list, State - CA", "STATE"],
      ["TIB less than 1 year", "TIME_IN_BUSINESS"],
      ["the merchant has a bad credit history", "CREDIT"],
      ["max leverage", "TOO_MANY_POSITIONS"],
      ["Total DTI is over 70%", "TOO_MANY_POSITIONS"],
      ["9 neg days in sept declined", "BAD_BALANCES"],
      ["slow pay", "PAYMENT_HISTORY"],
      ["altered bank statements", "DOCUMENTS"],
      ["Inconsistent Business Documents", "DOCUMENTS"],
      ["can't go behind small deals", "DEAL_TOO_SMALL"],
      ["1st pos", "NO_MCA_HISTORY"],
      ["the merchant has signed docs with another ISO", "OVER_SHOPPED"],
      ["Doesn’t meet underwriting guidelines", "OTHER"],
      ["", "NO_REASON_GIVEN"],
      ["the following reason(s):", "NO_REASON_GIVEN"],
      ["NO_REASON_GIVEN", "NO_REASON_GIVEN"],
    ];
    for (const [reason, kind] of cases) expect(declineCategoryFor(reason), reason).toBe(kind);
  });

  it("cleans a reason for showing", () => {
    expect(cleanReason("* *-Credit History*")).toBe("Credit History");
    expect(cleanReason("Decline: Too many negative days")).toBe("Too many negative days");
    expect(cleanReason("New Deal - Diane&#039;s Agency")).toBe("New Deal - Diane's Agency");
  });
});
