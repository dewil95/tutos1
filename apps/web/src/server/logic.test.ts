import { describe, expect, it } from "vitest";
import { classifyFileName, defaultPackage } from "./documents";
import {
  fundersAddressed,
  isLenderAddress,
  lenderKeyFor,
  looksLikeLenderMail,
  bestMention,
  mentionScore,
  merchantFromSubject,
  routeMessage,
  subjectMentions,
} from "./inbox/route";
import { advanceStage, forwardStage, statusForIntent } from "./jobs/parseReply";
import { nextStep, type NextStepInput } from "./nextStep";
import { isNoReason } from "./playbook";
import { quietDays } from "./quiet";
import { dealProfile, insightLine, matchBasis } from "./lenders";
import { duplicateStatements } from "./dealMerge";
import { buildUpdateEmail, newSince } from "./submissionUpdates";
import { latestOffer, latestReply, repliesFor } from "./replies";
import { parsePositions, positionsToText } from "./submissions";

const funders = [
  { id: "f1", name: "Mazal Funders", emailDomains: ["mazalfunders.com"] },
  { id: "f2", name: "Zlur", emailDomains: ["zlur.com"] },
];
const ctx = { ownDomain: "ascendfund.co", funders };

describe("inbox routing", () => {
  it("reads the merchant out of submission subjects, through Re:/Fwd:", () => {
    expect(merchantFromSubject("New Deal Submission - Joe's Pizza LLC")).toBe("Joe's Pizza LLC");
    expect(merchantFromSubject("RE: Fwd: New Deal Submission - Real Drip NYC")).toBe(
      "Real Drip NYC",
    );
    expect(merchantFromSubject("Deal funded")).toBeNull();
    // Lenders that put their decision in the subject (TMR).
    expect(merchantFromSubject("Decline: New Deal Submission - Acme Bistro")).toBe("Acme Bistro");
  });

  it("imports a forwarded re-shop as a submission, but not the team's replies", () => {
    const fwd = {
      from: "jonas@ascendfund.co",
      labelIds: ["SENT"],
      subject: "Fwd: New Deal Submission - Acme",
    };
    expect(routeMessage(fwd, ctx)).toEqual({ kind: "outbound_submission", merchantName: "Acme" });
    expect(routeMessage({ ...fwd, subject: "FW: RE: New Deal Submission - Acme" }, ctx)).toEqual({
      kind: "ignore",
    });
  });

  it("matches a lender on a free mailbox by its exact address only", () => {
    const keys = ["fundmefastllc@gmail.com"];
    expect(isLenderAddress("FundMeFastLLC@gmail.com", keys)).toBe(true);
    expect(isLenderAddress("someone.else@gmail.com", keys)).toBe(false);
    expect(isLenderAddress("uw@tmrnow.com", ["tmrnow.com"])).toBe(true);
    const gmailLender = [{ id: "f9", name: "Fund Me Fast", emailDomains: keys }];
    expect(
      routeMessage(
        { from: "owner@gmail.com", labelIds: ["INBOX"], subject: "x" },
        {
          ownDomain: "ascendfund.co",
          funders: gmailLender,
        },
      ),
    ).toEqual({ kind: "external" });
  });

  it("imports hand-sent submissions, ignores our replies, routes lender and outside mail", () => {
    const sent = {
      from: "funding@ascendfund.co",
      labelIds: ["SENT"],
      subject: "New Deal Submission - Acme",
    };
    expect(routeMessage(sent, ctx)).toEqual({ kind: "outbound_submission", merchantName: "Acme" });
    expect(routeMessage({ ...sent, subject: "Re: New Deal Submission - Acme" }, ctx)).toEqual({
      kind: "ignore",
    });
    expect(
      routeMessage({ from: "subs@mazalfunders.com", labelIds: ["INBOX"], subject: "x" }, ctx),
    ).toMatchObject({
      kind: "funder",
      funderId: "f1",
    });
    expect(
      routeMessage({ from: "owner@acme.com", labelIds: ["INBOX"], subject: "statements" }, ctx),
    ).toEqual({
      kind: "external",
    });
  });

  it("finds each lender addressed by a hand-sent email once", () => {
    const m = {
      to: ["subs@mazalfunders.com", "submissions@zlur.com"],
      cc: ["iso@mazalfunders.com", "jonas@ascendfund.co"],
    };
    expect(fundersAddressed(m, funders).map((f) => f.id)).toEqual(["f1", "f2"]);
  });

  it("matches merchant names in reply subjects regardless of LLC and punctuation", () => {
    expect(subjectMentions("RE: Approval - JOES PIZZA", ["Joe's Pizza LLC", null])).toBe(false);
    expect(subjectMentions("RE: Approval - Joe's Pizza", ["Joe's Pizza LLC", null])).toBe(true);
    expect(subjectMentions("Decline: Acme Landscaping Inc.", ["ACME LANDSCAPING, INC", null])).toBe(
      true,
    );
    expect(subjectMentions("Decline: Acme", ["Ac", null])).toBe(false);
  });
});

describe("deal profile for the lender ranking", () => {
  it('treats a misread "$1" request as unknown instead of ruling lenders out', () => {
    const base = {
      paperGrade: "B",
      avgMonthlyTrueRevenue: 40_000,
      startDate: null,
      existingPositions: 0,
      state: "NJ",
      naics: null,
    };
    expect(dealProfile({ ...base, requestedAmount: 1 }).requestedAmount).toBeNull();
    expect(dealProfile({ ...base, requestedAmount: 25_000 }).requestedAmount).toBe(25_000);
  });

  it("reads the deal's weak spots from the scrub as the scrub job stores it", () => {
    const base = {
      paperGrade: "C",
      avgMonthlyTrueRevenue: 88_000,
      startDate: null,
      existingPositions: 2,
      requestedAmount: null,
      state: "MI",
      naics: null,
    };
    const month = (m: string, negativeDays = 0) => ({
      month: m,
      accountLast4: "6331",
      deposits: 100_000,
      trueRevenue: 90_000,
      depositCount: 70,
      averageDailyBalance: 9_000,
      endingBalance: 10_000,
      nsfCount: 0,
      negativeDays,
      reconciliationGap: 0,
      isComplete: true,
    });
    // StatementAnalysis.scrub: the report under "report", beside the per-file checks.
    const stored = {
      report: {
        months: [month("2026-09"), month("2026-10"), month("2026-11", 4)],
        flags: [
          {
            code: "NEW_FUNDING",
            severity: "critical",
            month: "2026-11",
            message:
              "Looks like new financing deposited in 2026-11: 11/06 Sample Finance 13,900.50.",
          },
        ],
        missingMonths: [],
        financing: [],
        holdbackBurdenPct: 0.09,
        monthlyFinancingPayments: 8_250,
        latestMonth: "2026-11",
      },
      files: [],
      sourceByMonth: {},
    };
    const profile = dealProfile({ ...base, scrub: stored });
    expect(profile.weakSpots).toEqual([
      { kind: "BAD_BALANCES", detail: "4 negative days in 2026-11" },
      { kind: "NEW_FUNDING_MTD", detail: "new financing deposited in 2026-11" },
    ]);
    expect(matchBasis(profile).known).toContain("new financing deposited in 2026-11");
    // The same deal in the bands lenders' answers are compared on.
    expect(profile.facts).toEqual({
      positions: "2",
      grade: "C",
      revenue: "60-120k",
      negativeDays: "3+",
      holdback: "<20%",
    });
    expect(
      dealProfile({ ...base, scrub: stored, metrics: { nsfPer90Days: 22, revenueTrend: -0.2 } })
        .facts,
    ).toMatchObject({ nsf: "heavy", trend: "falling" });
    expect(dealProfile({ ...base, avgMonthlyTrueRevenue: null }).facts).toEqual({
      positions: "2",
      grade: "C",
    });
    // No scrub yet, or one stored before the report existed: no weak spots, no error.
    expect(dealProfile(base).weakSpots).toEqual([]);
    expect(dealProfile({ ...base, scrub: { files: [] } }).weakSpots).toEqual([]);
  });
});

describe("updated files to lenders that have the deal", () => {
  it("replies on the submission's subject and names the files", () => {
    const e = buildUpdateEmail({
      merchantName: " Sample Tacos LLC ",
      fileNames: ["Nov statement.pdf", "MTD.pdf"],
      note: "November and month-to-date attached.",
    });
    expect(e.subject).toBe("Re: New Deal Submission - Sample Tacos LLC");
    expect(e.text).toContain("- Nov statement.pdf\n- MTD.pdf");
    expect(e.text).toContain("November and month-to-date attached.");
    expect(e.text).toContain("Confidentiality Notice");
  });

  it("preselects only the files that arrived after the last send", () => {
    const at = (d: string) => ({ createdAt: new Date(d) });
    const docs = [at("2026-11-01"), at("2026-11-20"), at("2026-12-04")];
    expect(newSince(docs, new Date("2026-11-10"))).toHaveLength(2);
    expect(newSince(docs, null)).toHaveLength(0);
  });
});

describe("the same statement twice on a deal", () => {
  const st = (id: string, last4: string | null, from: string, to: string, at: string) => ({
    id,
    fileName: `${id}.pdf`,
    type: "BANK_STATEMENT",
    accountLast4: last4,
    periodStart: new Date(from),
    periodEnd: new Date(to),
    createdAt: new Date(at),
  });
  it("flags the later file of the same account and period, and nothing else", () => {
    const dupes = duplicateStatements([
      st("oct", "1234", "2026-10-01", "2026-10-31", "2026-11-02"),
      st("oct-again", "1234", "2026-10-01", "2026-10-31", "2026-11-20"),
      st("oct-other-account", "9999", "2026-10-01", "2026-10-31", "2026-11-20"),
      st("nov", "1234", "2026-11-01", "2026-11-30", "2026-12-01"),
      { ...st("unread", null, "2026-10-01", "2026-10-31", "2026-12-02"), periodStart: null },
    ]);
    expect([...dupes]).toEqual([["oct-again", "oct.pdf"]]);
  });
});

describe("decline reasons worth showing", () => {
  it("drops placeholders and template lead-ins, keeps real reasons", () => {
    for (const junk of ["", "no reason given", "none", "other", "the following reason/s:"])
      expect(isNoReason(junk)).toBe(true);
    for (const real of ["excessive mca inquiries", "too many positions", "no bank activity"])
      expect(isNoReason(real)).toBe(false);
  });
});

describe("where to shop: what the match is based on", () => {
  it("names what is known and what is missing", () => {
    const b = matchBasis(
      dealProfile({
        paperGrade: null,
        avgMonthlyTrueRevenue: null,
        startDate: null,
        existingPositions: 2,
        requestedAmount: 60_000,
        state: "fl",
        naics: null,
        industry: "Restaurant",
      }),
    );
    expect(b.known).toEqual(["2 existing positions", "$60,000 requested", "FL", "restaurant"]);
    expect(b.missing).toEqual(["grade", "monthly revenue", "start date"]);
  });

  it("says what a lender usually does only once there is enough to say", () => {
    const base = {
      funderId: "f",
      name: "Sample Capital",
      sent: 9,
      approved: 3,
      declined: 4,
      pending: 2,
      funded: 0,
      forwarded: 0,
      approvalRate: 3 / 7,
      declineReasons: [{ reason: "Too many positions", count: 3 }],
      typicalOffer: { offers: 3, amount: 45_000, factor: 1.32, termDays: null, points: null },
      medianReplyHours: 5.2,
      approvedGrades: [],
      approvedStates: [],
      maxPositionsApproved: 1,
      lastSentAt: null,
    };
    expect(insightLine(base)).toBe(
      "typical offer $45,000 at 1.32 · answers in about 5 h · declines mostly for too many positions (3)",
    );
    expect(
      insightLine({
        ...base,
        approved: 1,
        declined: 0,
        declineReasons: [],
        typicalOffer: { ...base.typicalOffer, offers: 1 },
      }),
    ).toBe("");
    expect(insightLine(undefined)).toBe("");
  });
});

describe("quiet deals", () => {
  const day = 86_400_000;
  const now = new Date("2026-12-05T12:00:00Z");
  const ago = (d: number) => new Date(now.getTime() - d * day);

  it("lets a business in default sit for 30 days before it counts as quiet", () => {
    const still = (d: number, defaulted: boolean) =>
      quietDays(
        {
          stage: "SUBMITTED",
          stageChangedAt: ago(d),
          lastActivityAt: null,
          lastSentAt: null,
          defaulted,
        },
        now,
      );
    expect(still(9, false)).toBe(9);
    expect(still(9, true)).toBeNull();
    expect(still(29, true)).toBeNull();
    expect(still(30, true)).toBe(30);
  });

  it("counts the days since the last thing that happened, only on shopped deals", () => {
    expect(
      quietDays(
        { stage: "SUBMITTED", stageChangedAt: ago(9), lastActivityAt: null, lastSentAt: null },
        now,
      ),
    ).toBe(9);
    expect(
      quietDays(
        { stage: "SUBMITTED", stageChangedAt: ago(9), lastActivityAt: ago(2), lastSentAt: null },
        now,
      ),
    ).toBeNull();
    expect(
      quietDays(
        {
          stage: "SUBMITTED",
          stageChangedAt: ago(20),
          lastActivityAt: ago(12),
          lastSentAt: ago(8),
        },
        now,
      ),
    ).toBe(8);
    expect(
      quietDays(
        { stage: "SUBMITTED", stageChangedAt: ago(6), lastActivityAt: null, lastSentAt: null },
        now,
      ),
    ).toBeNull();
    expect(
      quietDays(
        { stage: "DOCS_RECEIVED", stageChangedAt: ago(30), lastActivityAt: null, lastSentAt: null },
        now,
      ),
    ).toBeNull();
    expect(
      quietDays(
        { stage: "FUNDED", stageChangedAt: ago(30), lastActivityAt: null, lastSentAt: null },
        now,
      ),
    ).toBeNull();
  });
});

describe("next step on the deal page", () => {
  const base: NextStepInput = {
    stage: "DOCS_RECEIVED",
    reading: "done",
    missing: [],
    signed: true,
    signatureFromUploadPending: false,
    statements: 3,
    pendingStatements: 0,
    scrubbed: true,
    contractsRequested: false,
    submissions: [],
  };
  it("a quiet deal says so on top of the usual step, with who to chase", () => {
    const quiet = nextStep({
      ...base,
      stage: "SUBMITTED",
      quietDays: 9,
      submissions: [sub("Mazal", "SENT"), sub("Essential", "DECLINED")],
    });
    expect(quiet?.tone).toBe("warn");
    expect(quiet?.title).toContain("Sent to 1 lender");
    expect(quiet?.detail).toContain("Quiet for 9 days: Follow up with the lenders");
    const moving = nextStep({ ...base, stage: "SUBMITTED", submissions: [sub("Mazal", "SENT")] });
    expect(moving?.detail ?? "").not.toContain("Quiet");
  });

  const sub = (
    funder: string,
    status: NextStepInput["submissions"][number]["status"],
    extra = {},
  ) => ({
    funder,
    status,
    latest: null,
    offer: null,
    ...extra,
  });

  it("walks the file from reading to shopping", () => {
    expect(nextStep({ ...base, reading: "reading" })?.title).toMatch(/Reading/);
    expect(nextStep({ ...base, missing: ["EIN", "Owner SSN"] })).toMatchObject({
      tone: "warn",
      title: "2 details missing before the merchant can sign:",
      detail: "EIN, Owner SSN.",
    });
    expect(nextStep({ ...base, signed: false, signatureFromUploadPending: true })?.action).toEqual({
      label: "Apply the signature",
      href: "#ascend-application",
    });
    expect(nextStep({ ...base, signed: false })?.title).toBe("Not signed yet.");
    expect(nextStep({ ...base, statements: 0 })?.title).toBe("No bank statements yet.");
    expect(nextStep(base)).toMatchObject({ tone: "ok", action: { href: "#ship" } });
  });

  it("follows the lenders' answers", () => {
    const sent = [sub("Mazal Funders", "SENT"), sub("Zlur", "ACKNOWLEDGED")];
    expect(nextStep({ ...base, submissions: sent })?.title).toBe(
      "Sent to 2 lenders · 1 replied · waiting on 1.",
    );
    expect(
      nextStep({
        ...base,
        submissions: [sub("Mazal Funders", "APPROVED", { offer: { amount: 15000, factor: 1.45 } })],
      }),
    ).toMatchObject({
      tone: "ok",
      title: "Offer from Mazal Funders.",
      detail: /^\$15,000 at 1.45/,
    });
    // Two lenders: the line quotes the larger offer, whichever came first.
    const two = nextStep({
      ...base,
      submissions: [
        sub("MS Equities", "APPROVED", { offer: { amount: 3000, factor: null } }),
        sub("Spier Capital", "APPROVED", { offer: { amount: 25000, factor: 1.4 } }),
        sub("Zlur", "APPROVED"),
      ],
    });
    expect(two?.title).toBe("Offers from MS Equities, Spier Capital and 1 more.");
    expect(two?.detail).toBe(
      "Largest: $25,000 at 1.4 from Spier Capital. Request contracts when the merchant accepts.",
    );
    expect(
      nextStep({
        ...base,
        contractsRequested: true,
        submissions: [sub("Mazal Funders", "APPROVED")],
      })?.title,
    ).toBe("Contracts requested.");
    expect(
      nextStep({ ...base, submissions: [sub("Zlur", "DECLINED"), sub("TMR Now", "DECLINED")] }),
    ).toMatchObject({ tone: "bad", title: "All 2 lenders declined." });
    expect(nextStep({ ...base, stage: "DEAD" })).toBeNull();
    expect(nextStep({ ...base, stage: "FUNDED" })?.title).toBe("Funded.");
  });
});

describe("which reply speaks for a submission", () => {
  const act = (id: string, day: number, intent: string, offers: unknown[] = []) => ({
    id,
    occurredAt: new Date(2026, 10, day),
    aiSummary: { intent, summary: `${intent} (${id})`, offers },
  });
  const log = [{ activityId: "a1" }, { activityId: "a2" }, { activityId: "a3" }];
  const activities = [
    act("a1", 1, "ACKNOWLEDGED"),
    act("a2", 3, "APPROVED", [{ advanceAmount: 15000, factorRate: 1.45 }]),
    act("a3", 5, "STIP_REQUEST"),
    act("other", 6, "APPROVED", [{ advanceAmount: 1 }]), // another submission's reply
  ];

  it("keeps the offer visible after a later acknowledgement or stip request", () => {
    expect(repliesFor(log, activities).map((x) => x.a.id)).toEqual(["a3", "a2", "a1"]);
    expect(latestReply(log, activities)?.a.id).toBe("a3");
    expect(latestOffer(log, activities)?.a.id).toBe("a2");
    expect(latestOffer([{ activityId: "a1" }], activities)).toBeUndefined();
    expect(latestReply(null, activities)).toBeUndefined();
  });
});

describe("merchant names lenders shorten", () => {
  it("matches a subject that cuts the business name short", () => {
    const full = "ADVANCED CHIROPRACTIC A JIMMY WANG PROFESSIONAL CORPORATION";
    expect(
      mentionScore(
        "Application ineligible: ADVANCED CHIROPRACTIC A JIMMY WANG PRO C - Lendini",
        full,
      ),
    ).toBeGreaterThan(0);
    expect(
      mentionScore(
        "Application submission for ADVANCED CHIROPRACTIC A JIMMY WANG PRO C with ID 946240",
        full,
      ),
    ).toBeGreaterThan(0);
    // "DBA" is noise like "LLC"; two distinctive words of a long name are enough.
    expect(
      mentionScore(
        "Application submission for Marias Mexican Food with ID 1381331",
        "DBA MARIAS MEXICAN FOOD",
      ),
    ).toBeGreaterThan(0);
    expect(
      mentionScore(
        "Application ineligible: MONCADA CLEANING - Lendini",
        "MONCADA CLEANING SERVICES LLC",
      ),
    ).toBeGreaterThan(0);
    expect(mentionScore("Re: ABC Trucking", "ABC Trucking Services LLC")).toBe(0); // "abc" is too short
    // Short names still need the whole name: "ABC Trucking" is not "ABC Transport".
    expect(mentionScore("Re: ABC Transport LLC", "ABC Trucking LLC")).toBe(0);
    expect(mentionScore("Re: ABC Trucking", "ABC Trucking LLC")).toBeGreaterThan(0);
  });
  it("prefers the candidate whose name matches best", () => {
    const deals = [
      { id: "short", names: ["Surf's Up Pool", null] },
      { id: "long", names: ["Surf's Up Pool and Spa Services LLC", null] },
    ];
    expect(
      bestMention("Decline: Surf's Up Pool and Spa Services LLC", deals, (d) => d.names)?.id,
    ).toBe("long");
    expect(bestMention("Approved: Joe's Pizza", deals, (d) => d.names)).toBeNull();
  });
});

describe("learning where lenders write from", () => {
  it("remembers a domain, or the full address on a free mailbox", () => {
    expect(lenderKeyFor("Underwriting@LimestoneAdvance.com")).toBe("limestoneadvance.com");
    expect(lenderKeyFor("fundmefastllc@gmail.com")).toBe("fundmefastllc@gmail.com");
    expect(lenderKeyFor("x@outlook.com")).toBe("x@outlook.com");
  });
  it("keeps lender-looking mail from unknown senders for the team to file", () => {
    const names = ["Surf's Up Pool and Spa Services", null];
    expect(looksLikeLenderMail("Approved! see terms", [])).toBe(true);
    expect(looksLikeLenderMail("Re: Surf's Up Pool and Spa Services LLC", names)).toBe(true);
    expect(looksLikeLenderMail("Your invoice is ready", names)).toBe(false);
  });
});

describe("positions block", () => {
  it("parses the lines reps type and formats them back", () => {
    const p = parsePositions("Mazal: $12,500\nFundzilla 8k\nUnknown lender\n\n");
    expect(p).toEqual([
      { funder: "Mazal", balance: 12500 },
      { funder: "Fundzilla", balance: 8000 },
      { funder: "Unknown lender", balance: null },
    ]);
    expect(positionsToText(p)).toBe("Mazal: $12,500\nFundzilla: $8,000\nUnknown lender");
  });
});

describe("reply → status", () => {
  it("never moves a submission backwards", () => {
    expect(statusForIntent("ACKNOWLEDGED", "SENT")).toBe("ACKNOWLEDGED");
    expect(statusForIntent("ACKNOWLEDGED", "APPROVED")).toBeNull();
    expect(statusForIntent("DECLINED", "IN_REVIEW")).toBe("DECLINED");
    expect(statusForIntent("STIP_REQUEST", "APPROVED")).toBeNull();
    expect(statusForIntent("MARKETING", "SENT")).toBeNull();
  });

  it("a contract request never pulls a deal back from stips, contract out or funded", () => {
    expect(forwardStage("OFFERS_RECEIVED", "OFFER_ACCEPTED")).toBe("OFFER_ACCEPTED");
    expect(forwardStage("OFFER_ACCEPTED", "OFFER_ACCEPTED")).toBeNull();
    expect(forwardStage("STIPS", "OFFER_ACCEPTED")).toBeNull();
    expect(forwardStage("CONTRACT_OUT", "OFFER_ACCEPTED")).toBeNull();
    expect(forwardStage("FUNDED", "OFFER_ACCEPTED")).toBeNull();
    expect(forwardStage("FUNDED", "RENEWAL_ELIGIBLE")).toBe("RENEWAL_ELIGIBLE");
    expect(forwardStage("SUBMITTED", "RENEWAL_ELIGIBLE")).toBe("RENEWAL_ELIGIBLE");
    expect(forwardStage("DEAD", "OFFER_ACCEPTED")).toBeNull();
  });

  it("advances the deal stage forward only", () => {
    expect(advanceStage("SUBMITTED", "APPROVED")).toBe("OFFERS_RECEIVED");
    expect(advanceStage("CONTRACT_OUT", "APPROVED")).toBeNull();
    expect(advanceStage("CONTRACT_OUT", "FUNDED")).toBe("FUNDED");
    expect(advanceStage("DEAD", "FUNDED")).toBeNull();
  });
});

describe("documents", () => {
  it("guesses type and Drive subfolder from the file name", () => {
    expect(classifyFileName("Ascend-Fund-Application-Acme.pdf").type).toBe("APPLICATION");
    expect(classifyFileName("Chase June 2026.pdf")).toEqual({
      type: "BANK_STATEMENT",
      subfolder: "Statements",
    });
    expect(classifyFileName("MTD.docx").subfolder).toBe("MTD");
    expect(classifyFileName("voided check.jpg").type).toBe("VOIDED_CHECK");
    expect(classifyFileName("scan001.pdf").type).toBe("OTHER");
  });

  it("pre-selects the newest application and the latest four statements", () => {
    const d = (id: string, type: "APPLICATION" | "BANK_STATEMENT" | "OTHER", month: number) => ({
      id,
      type,
      createdAt: new Date(2026, 0, 1),
      periodEnd: new Date(2026, month, 28),
    });
    const docs = [d("a1", "APPLICATION", 1), d("a2", "APPLICATION", 5), d("o", "OTHER", 9)];
    for (let m = 0; m < 6; m++) docs.push(d(`s${m}`, "BANK_STATEMENT", m));
    expect(defaultPackage(docs)).toEqual(["a2", "s5", "s4", "s3", "s2"]);
  });
});
