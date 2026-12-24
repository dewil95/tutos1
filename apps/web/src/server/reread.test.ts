import type { FunderReply, OfferOption } from "@mca/ai";
import type { InboundEmail } from "@mca/connectors";
import { getPrisma, purgeTenant, type PrismaClient } from "@mca/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { databaseReady } from "./testDb";

// Made-up merchants, lenders and addresses; the messages follow real misreads.
const model = vi.hoisted(() => ({
  answer: null as unknown,
  /** Answers for the next calls, in order; when empty, `answer` is given. */
  next: [] as unknown[],
  calls: 0,
  files: 0,
}));
vi.mock("@mca/ai", async (orig) => ({
  ...(await orig<typeof import("@mca/ai")>()),
  runFunderReplyParsing: vi.fn(async (_c: unknown, input: { attachments?: unknown[] }) => {
    model.calls++;
    model.files = input.attachments?.length ?? 0;
    return { data: model.next.length ? model.next.shift() : model.answer, record: {} };
  }),
}));
vi.mock("./ai", () => ({ llmClient: () => ({ provider: "gemini", structured: vi.fn() }) }));
vi.mock("@mca/connectors", async (orig) => ({
  ...(await orig<typeof import("@mca/connectors")>()),
  imagesToPdf: async () => Buffer.from("pdf"),
}));

const mail = vi.hoisted(() => ({ messages: new Map<string, unknown>(), stored: [] as string[] }));
vi.mock("./google", async (orig) => ({
  ...(await orig<typeof import("./google")>()),
  tenantMailbox: async () => ({
    connection: {},
    gmail: {
      getMessage: async (id: string) => {
        const m = mail.messages.get(id);
        if (!m) throw new Error("not found");
        return m as InboundEmail;
      },
      getAttachment: async () => Buffer.from("picture"),
    },
    drive: { download: async () => Buffer.from("picture") },
  }),
}));
vi.mock("./documents", async (orig) => ({
  ...(await orig<typeof import("./documents")>()),
  storeDealFile: async (
    prisma: PrismaClient,
    _m: unknown,
    input: {
      tenantId: string;
      dealId: string;
      merchantId: string;
      file: { fileName: string; mimeType: string };
      gmailMessageId?: string;
    },
  ) => {
    mail.stored.push(input.file.fileName);
    return prisma.document.create({
      data: {
        tenantId: input.tenantId,
        dealId: input.dealId,
        merchantId: input.merchantId,
        type: "OTHER",
        fileName: input.file.fileName,
        mimeType: input.file.mimeType,
        sizeBytes: 90_000,
        driveFileId: `drive-${mail.stored.length}`,
        sha256: `sha-${mail.stored.length}`,
        uploadedVia: "funder_email",
        gmailMessageId: input.gmailMessageId,
      },
    });
  },
}));

const { handleParseReply } = await import("./jobs/parseReply");
const { rereadReplies } = await import("./reread");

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
  merchantName: "Sample Diner LLC",
  funderName: null,
  declineReasons: [],
  declineCategory: null,
  offers,
  offerBaseline: {
    approvalAmount: null,
    numberOfPayments: null,
    paymentFrequency: null,
    buyRate: null,
  },
  stips: intent === "STIP_REQUEST" ? ["Government ID"] : [],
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
  summary: "as first read",
  confidence: 0.8,
});

describe.runIf(await databaseReady())("re-reading lender replies already read", () => {
  let prisma: PrismaClient;
  let tenantId = "";
  let dealId = "";
  const subs: Record<string, string> = {};
  const acts: Record<string, string> = {};
  const grid = [row({ advanceAmount: 15000, factorRate: 1.38, termDays: 100 })];

  /** A lender, its submission and the replies the CRM stored for it, oldest first. */
  async function lender(
    name: string,
    status: "SENT" | "APPROVED" | "STIPS_REQUESTED" | "DECLINED",
    replies: { key: string; body: string; was: FunderReply; gmail?: string }[],
  ) {
    const funder = await prisma.funder.create({ data: { tenantId, name } });
    const log: { activityId: string; intent: string }[] = [];
    let minute = 0;
    for (const r of replies) {
      const a = await prisma.activity.create({
        data: {
          tenantId,
          dealId,
          type: "EMAIL",
          direction: "INBOUND",
          subject: "Re: New Deal Submission - Sample Diner LLC",
          body: r.body,
          externalId: r.gmail ?? null,
          aiSummary: r.was as never,
          occurredAt: new Date(Date.now() - 86_400_000 + minute++ * 60_000),
        },
      });
      acts[r.key] = a.id;
      log.push({ activityId: a.id, intent: r.was.intent });
    }
    const s = await prisma.submission.create({
      data: { dealId, funderId: funder.id, channel: "EMAIL", status, rawStatusLog: log },
    });
    subs[name] = s.id;
  }
  const stored = async (key: string) =>
    (await prisma.activity.findUniqueOrThrow({ where: { id: acts[key]! } }))
      .aiSummary as unknown as FunderReply;
  const submission = (name: string) =>
    prisma.submission.findUniqueOrThrow({ where: { id: subs[name]! } });

  beforeAll(async () => {
    prisma = getPrisma();
    tenantId = (
      await prisma.tenant.create({ data: { name: "Reread Test", slug: `reread-${Date.now()}` } })
    ).id;
    const merchant = await prisma.merchant.create({
      data: { tenantId, legalName: "Sample Diner LLC" },
    });
    dealId = (
      await prisma.deal.create({ data: { tenantId, merchantId: merchant.id, stage: "SUBMITTED" } })
    ).id;

    await lender("Notice Lender", "STIPS_REQUESTED", [
      {
        key: "notice",
        body: "Approval Notice\nApproved Amount\n$20,000.00\nDaily Payment\nTerm\n30 Days\nDocumentation Required\n1. Government ID",
        was: read("STIP_REQUEST"),
      },
    ]);
    await lender("Chasing Lender", "APPROVED", [
      {
        key: "grid",
        body: "Approval amount $15,000.00\n100 payments\n1.38",
        was: read("APPROVED", grid),
      },
      {
        key: "chase",
        body: "Whats needed here team?\n\nOn Fri, 13 Nov 2026 12:07:34 +0000, Alex subs@lender.test\nwrote:\nApproval amount $15,000.00\n100 payments 1.38",
        was: read("APPROVED", grid),
      },
    ]);
    await lender("One Line Lender", "DECLINED", [
      { key: "oneline", body: "$50k @ 26 weeks competing here\n--", was: read("FOLLOW_UP") },
    ]);
    await lender("Heading Lender", "DECLINED", [
      {
        key: "heading",
        body: "SAMPLE DINER LLC has been Declined due to the following reason(s):\n\nDecline: Too many negative days\n\n\nSincerely,\nHeading Lender",
        was: { ...read("DECLINED"), declineReasons: ["the following reason(s):"] },
      },
    ]);
    await lender("Picture Lender", "SENT", [
      {
        key: "picture",
        body: "Hi team,\nHere is the current approval\n[cid:9e00ec42-f1ab]\nYou are competing.",
        was: { ...read("APPROVED"), offerInImage: true },
        gmail: "gmail-picture",
      },
      {
        key: "logo",
        body: "Thanks, looking into it.\n[cid:logo-1234]",
        was: read("IN_REVIEW"),
        gmail: "gmail-logo",
      },
    ]);
    const part = (fileName: string, sizeBytes: number) => ({
      fileName,
      mimeType: "image/png",
      sizeBytes,
      attachmentId: fileName,
    });
    mail.messages.set("gmail-picture", { inlineImages: [part("image001.png", 180_000)] });
    mail.messages.set("gmail-logo", { inlineImages: [part("lender-logo.png", 180_000)] });
    // A compact screenshot of an offer grid, under the size kept on arrival, beside a tiny icon.
    mail.messages.set("gmail-small", {
      inlineImages: [part("image.png", 22_000), part("dot.png", 900)],
    });
  });
  afterAll(async () => {
    await purgeTenant(prisma, tenantId);
  });

  it("finds missed offers and removes copied ones, without an AI call", async () => {
    const r = await rereadReplies(prisma, tenantId);
    expect(r).toMatchObject({
      checked: 7,
      changed: 4,
      offersFound: 2,
      copiesRemoved: 1,
      reasonsFixed: 1,
    });
    expect(model.calls).toBe(0);

    // An approval notice with a document list is an offer: the submission is approved.
    expect(await stored("notice")).toMatchObject({ intent: "APPROVED", stips: ["Government ID"] });
    expect((await stored("notice")).offers[0]).toMatchObject({
      advanceAmount: 20000,
      termDays: 30,
    });
    const notice = await submission("Notice Lender");
    expect(notice.status).toBe("APPROVED");
    expect((notice.rawStatusLog as { intent: string }[])[0]!.intent).toBe("APPROVED");

    // The chase loses the copied offer; the real offer above it is untouched.
    expect(await stored("chase")).toMatchObject({ intent: "FOLLOW_UP", offers: [] });
    expect((await stored("grid")).offers).toEqual(grid);
    expect((await submission("Chasing Lender")).status).toBe("APPROVED");

    // The offer is found, but a lender that declined afterwards stays declined.
    expect((await stored("oneline")).summary).toMatch(/^Offer: \$50,000, 26 weekly payments\./);
    expect((await submission("One Line Lender")).status).toBe("DECLINED");

    expect((await prisma.deal.findUniqueOrThrow({ where: { id: dealId } })).stage).toBe(
      "OFFERS_RECEIVED",
    );
    // Nothing a second reading must not repeat.
    expect(await prisma.stipulation.count({ where: { dealId } })).toBe(0);
    const events = await prisma.dealEvent.findMany({ where: { dealId } });
    expect(events.map((e) => e.type)).toEqual([
      "reply_reread",
      "reply_reread",
      "reply_reread",
      "reply_reread",
    ]);

    // A decline stored with the heading in place of the reason now holds the reason.
    expect(await stored("heading")).toMatchObject({
      intent: "DECLINED",
      declineReasons: ["Too many negative days"],
      declineCategory: "BAD_BALANCES",
    });
    expect((await submission("Heading Lender")).declineReason).toBe("Too many negative days");
  });

  it("changes nothing the second time", async () => {
    const r = await rereadReplies(prisma, tenantId);
    expect(r).toMatchObject({ changed: 0, offersFound: 0, copiesRemoved: 0 });
  });

  it("fetches a pasted picture and has the AI read that reply again", async () => {
    const jobs = await prisma.job.findMany({ where: { tenantId, type: "PARSE_REPLY" } });
    expect(jobs.map((j) => (j.payload as { activityId: string }).activityId).sort()).toEqual(
      [acts.picture, acts.logo].sort(),
    );
    model.answer = read("APPROVED", [row({ advanceAmount: 42000, factorRate: 1.35 })]);
    for (const j of jobs) await handleParseReply(prisma, j as never);

    // Only the real picture was kept and read; the logo cost no AI call.
    expect(mail.stored).toEqual(["image001.png"]);
    expect(model.calls).toBe(1);
    expect(model.files).toBe(1);
    expect((await stored("picture")).offers[0]!.advanceAmount).toBe(42000);
    expect(await stored("logo")).toMatchObject({ intent: "IN_REVIEW", summary: "as first read" });
    const sub = await submission("Picture Lender");
    expect(sub.status).toBe("APPROVED");
    // One line per reply in the log, not a second one for the second reading.
    expect((sub.rawStatusLog as unknown[]).length).toBe(2);
    expect(await prisma.stipulation.count({ where: { dealId } })).toBe(0);
  });

  it("looks again with every picture when a new reply's offer is in one that was not kept", async () => {
    const funder = await prisma.funder.create({ data: { tenantId, name: "Small Picture Lender" } });
    const sub = await prisma.submission.create({
      data: { dealId, funderId: funder.id, channel: "EMAIL", status: "SENT" },
    });
    const reply = (gmail: string | null) =>
      prisma.activity.create({
        data: {
          tenantId,
          dealId,
          type: "EMAIL",
          direction: "INBOUND",
          subject: "Re: New Deal Submission - Sample Diner LLC",
          body: "Good news, approved. Terms below.\n[cid:0b7c11d2-55aa-4e0f]\nLet us know.",
          externalId: gmail,
          occurredAt: new Date(),
        },
      });
    const job = (activityId: string) =>
      ({ tenantId, payload: { activityId, submissionId: sub.id } }) as never;
    const blind = { ...read("APPROVED"), offerInImage: true };
    const seen = read("APPROVED", [row({ advanceAmount: 31000, factorRate: 1.42, termDays: 90 })]);

    const a = await reply("gmail-small");
    model.calls = 0;
    const kept = mail.stored.length;
    model.next = [blind, seen];
    await handleParseReply(prisma, job(a.id));
    // The 22 KB screenshot is fetched (the 900-byte icon is not) and the reply read once more.
    expect(mail.stored.slice(kept)).toEqual(["image.png"]);
    expect(model.calls).toBe(2);
    expect(model.files).toBe(1);
    const after = (await prisma.activity.findUniqueOrThrow({ where: { id: a.id } }))
      .aiSummary as unknown as FunderReply;
    expect(after.offers[0]).toMatchObject({ advanceAmount: 31000, termDays: 90 });
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe(
      "APPROVED",
    );
    // One event for the one reply, whatever number of readings it took.
    expect(
      await prisma.dealEvent.count({
        where: { dealId, type: "funder_approved", payload: { path: "$.activityId", equals: a.id } },
      }),
    ).toBe(1);

    // No picture in the message at all: the first reading stands, at the cost of one call.
    const b = await reply(null);
    model.calls = 0;
    model.next = [blind];
    await handleParseReply(prisma, job(b.id));
    expect(model.calls).toBe(1);
    expect(
      (await prisma.activity.findUniqueOrThrow({ where: { id: b.id } })).aiSummary,
    ).toMatchObject({ offerInImage: true, offers: [] });
  });
});
