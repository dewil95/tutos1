import { getPrisma, purgeTenant, type PrismaClient } from "@mca/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  blocksSend,
  bringBackDeal,
  earlierAnswers,
  earlierLine,
  earlierRounds,
  roundLinks,
  roundsOf,
  type RoundFile,
} from "./bringBack";
import { queueSubmissions } from "./submissions";
import { databaseReady } from "./testDb";

// Made-up business and lenders throughout.
const file = (over: Partial<RoundFile>): RoundFile => ({
  dealId: "old",
  dealStage: "DEAD",
  funderId: "f1",
  funderName: "Lender One",
  status: "DECLINED",
  sentAt: new Date("2026-11-10T15:00:00Z"),
  lastFunderMessageAt: new Date("2026-11-12T15:00:00Z"),
  declineReason: null,
  rawStatusLog: [],
  ...over,
});

describe("a lender gets a business once per round", () => {
  it("blocks the deal itself and other deals still being shopped, not rounds that are over", () => {
    expect(blocksSend(file({ dealId: "new", dealStage: "SUBMITTED" }), "new")).toBe(true);
    expect(blocksSend(file({ dealId: "twin", dealStage: "OFFERS_RECEIVED" }), "new")).toBe(true);
    expect(blocksSend(file({ dealStage: "DEAD" }), "new")).toBe(false);
    expect(blocksSend(file({ dealStage: "DECLINED" }), "new")).toBe(false);
    expect(blocksSend(file({ dealStage: "FUNDED" }), "new")).toBe(false);
    // A withdrawn file never blocks, not even on the deal itself.
    expect(blocksSend(file({ dealId: "new", status: "WITHDRAWN" }), "new")).toBe(false);
  });

  it("says what each lender answered in the earlier rounds", () => {
    const offerReply = {
      id: "a1",
      occurredAt: new Date("2026-11-11T15:00:00Z"),
      aiSummary: {
        intent: "APPROVED",
        offers: [
          { advanceAmount: 15000, factorRate: 1.49 },
          { advanceAmount: 20000, factorRate: 1.45 },
        ],
        stips: [],
        summary: "Approved",
      },
    };
    const files = [
      file({ funderId: "f1", funderName: "Lender One", declineReason: "low revenue" }),
      file({
        funderId: "f2",
        funderName: "Lender Two",
        status: "EXPIRED",
        rawStatusLog: [{ activityId: "a1", intent: "APPROVED" }],
      }),
      file({
        funderId: "f3",
        funderName: "Lender Three",
        status: "SENT",
        lastFunderMessageAt: null,
      }),
      file({ funderId: "f4", funderName: "Lender Four", status: "STIPS_REQUESTED" }),
      file({ funderId: "f8", funderName: "Lender Eight", status: "IN_REVIEW" }),
      // Not history: this deal's own file, a draft, and a file on a deal still open.
      file({ funderId: "f5", dealId: "new", dealStage: "SUBMITTED", status: "SENT" }),
      file({ funderId: "f6", status: "DRAFT" }),
      file({ funderId: "f7", dealId: "twin", dealStage: "SUBMITTED", status: "SENT" }),
    ];
    const before = earlierAnswers(files, [offerReply], "new");
    expect([...before.keys()].sort()).toEqual(["f1", "f2", "f3", "f4", "f8"]);
    expect(earlierLine(before.get("f1")![0]!)).toBe("Declined Nov 12: low revenue");
    expect(earlierLine(before.get("f2")![0]!)).toBe("Offered $20,000 at 1.45 on Nov 11 (ran out)");
    expect(earlierLine(before.get("f3")![0]!)).toBe("Sent Nov 10, no answer");
    expect(earlierLine(before.get("f4")![0]!)).toBe("Asked for documents Nov 12, no decision");

    expect(earlierLine(before.get("f8")![0]!)).toBe("Was reviewing it Nov 12, no decision");

    expect(earlierRounds(files, "new")).toEqual([
      {
        dealId: "old",
        sentAt: new Date("2026-11-10T15:00:00Z"),
        offers: ["Lender Two"],
        declined: ["Lender One"],
        open: ["Lender Three", "Lender Four", "Lender Eight"],
      },
    ]);
  });

  it("puts a lender's newest answer first when it had the business in two rounds", () => {
    const before = earlierAnswers(
      [
        file({ dealId: "r1", lastFunderMessageAt: new Date("2026-10-05T15:00:00Z") }),
        file({ dealId: "r2", status: "SENT", sentAt: new Date("2026-11-20T15:00:00Z") }),
      ],
      [],
      "new",
    );
    expect(before.get("f1")!.map((a) => a.dealId)).toEqual(["r2", "r1"]);
  });
});

describe.runIf(await databaseReady())("bringing a business back", () => {
  let prisma: PrismaClient;
  let tenantId = "";
  let userId = "";
  let oldId = "";
  let freshId = "";
  let merchantId = "";
  const funderIds: string[] = [];
  const docs: Record<string, string> = {};

  beforeAll(async () => {
    process.env.MCA_EMAIL_DRY_RUN = "true";
    prisma = getPrisma();
    const stamp = Date.now();
    tenantId = (
      await prisma.tenant.create({
        data: { name: "Back Test", slug: `back-${stamp}`, fromAddress: "funding@team.test" },
      })
    ).id;
    userId = (
      await prisma.user.create({ data: { tenantId, email: `rep${stamp}@team.test`, name: "Rep" } })
    ).id;
    merchantId = (
      await prisma.merchant.create({ data: { tenantId, legalName: "Sample Bakery LLC" } })
    ).id;
    oldId = (
      await prisma.deal.create({
        data: {
          tenantId,
          merchantId,
          ownerId: userId,
          stage: "OFFERS_RECEIVED",
          requestedAmount: 40000,
          paperGrade: "B",
          createdAt: new Date("2026-11-01T12:00:00Z"),
        },
      })
    ).id;
    const doc = async (
      key: string,
      type: "APPLICATION" | "BANK_STATEMENT" | "OTHER" | "CONTRACT",
      internalOnly = false,
    ) => {
      docs[key] = (
        await prisma.document.create({
          data: {
            tenantId,
            dealId: oldId,
            merchantId,
            type,
            internalOnly,
            driveFileId: `drive-${stamp}-${key}`,
            fileName: `${key}.pdf`,
            mimeType: "application/pdf",
            sizeBytes: 1000,
            sha256: `sha-${key}`,
          },
        })
      ).id;
    };
    await doc("application", "APPLICATION");
    await doc("october", "BANK_STATEMENT");
    await doc("risk-report", "OTHER", true);
    await doc("contract", "CONTRACT");
    await prisma.applicationSignature.create({
      data: {
        tenantId,
        dealId: oldId,
        channel: "web",
        signerName: "Pat Sample",
        ownerName: "Pat Sample",
        phone: "",
        consentText: "I agree",
        consentSha256: "c",
        documentId: docs.application!,
        pdfSha256: "p",
        signedAt: new Date("2026-11-01T12:00:00Z"),
      },
    });
    await prisma.dealEvent.create({
      data: {
        dealId: oldId,
        type: "signed_at_upload",
        actorType: "merchant",
        payload: { image: "aW1hZ2U=", at: "2026-11-01T12:00:00.000Z", ip: null, userAgent: null },
      },
    });
    for (const [name, status] of [
      ["Lender One", "DECLINED"],
      ["Lender Two", "APPROVED"],
    ] as const) {
      const funder = await prisma.funder.create({
        data: { tenantId, name, submissionTo: `subs@${name.replace(" ", "").toLowerCase()}.test` },
      });
      funderIds.push(funder.id);
      await prisma.submission.create({
        data: {
          dealId: oldId,
          funderId: funder.id,
          channel: "EMAIL",
          status,
          sentAt: new Date("2026-11-02T12:00:00Z"),
        },
      });
    }
  });
  afterAll(async () => {
    await purgeTenant(prisma, tenantId);
  });

  const send = (dealId: string) =>
    queueSubmissions(prisma, {
      tenantId,
      userId,
      dealId,
      funderIds,
      documentIds: [docs.application!],
      positions: [],
      note: null,
    });

  it("does not send a lender the same deal twice", async () => {
    const plan = await send(oldId);
    expect(plan.jobIds).toEqual([]);
    expect(plan.skipped.map((s) => s.reason)).toEqual([
      "already submitted (declined)",
      "already submitted (approved)",
    ]);
  });

  it("starts a new deal with the application, the statements and the signature", async () => {
    freshId = await bringBackDeal(prisma, { dealId: oldId, tenantId, actorId: userId });
    const fresh = await prisma.deal.findUniqueOrThrow({ where: { id: freshId } });
    expect(fresh).toMatchObject({
      merchantId,
      ownerId: userId,
      parentDealId: oldId,
      stage: "DOCS_RECEIVED",
      paperGrade: "B",
      source: "brought_back",
    });
    expect(Number(fresh.requestedAmount)).toBe(40000);
    const at = async (key: string) =>
      (await prisma.document.findUniqueOrThrow({ where: { id: docs[key]! } })).dealId;
    expect(await at("application")).toBe(freshId);
    expect(await at("october")).toBe(freshId);
    // What the team and the lenders produced for the old round stays with it.
    expect(await at("risk-report")).toBe(oldId);
    expect(await at("contract")).toBe(oldId);
    // The signature record is never changed: the old deal keeps it and the new one has a copy.
    const signed = await prisma.applicationSignature.findMany({ where: { tenantId } });
    expect(signed.map((s) => s.dealId).sort()).toEqual([oldId, freshId].sort());
    expect(new Set(signed.map((s) => s.signedAt.toISOString())).size).toBe(1);

    expect(
      await prisma.dealEvent.count({ where: { dealId: freshId, type: "signed_at_upload" } }),
    ).toBe(1);

    // The old deal is closed and keeps its lenders and their answers.
    const old = await prisma.deal.findUniqueOrThrow({
      where: { id: oldId },
      include: { submissions: true },
    });
    expect(old.stage).toBe("DEAD");
    expect(old.lostReason).toMatch(/Brought back/);
    expect(old.submissions.map((s) => s.status).sort()).toEqual(["APPROVED", "DECLINED"]);
    expect(await roundLinks(prisma, oldId)).toEqual({ next: freshId, previous: null });
    expect(await roundLinks(prisma, freshId)).toEqual({ next: null, previous: oldId });
  });

  it("lets every lender be sent again on the new deal, once", async () => {
    const plan = await send(freshId);
    expect(plan.skipped).toEqual([]);
    expect(plan.submissionIds).toHaveLength(2);
    const again = await send(freshId);
    expect(again.jobIds).toEqual([]);
    expect(again.skipped).toHaveLength(2);
  });

  it("marks the new deal as round 2 on the list, and not the first one", async () => {
    const deals = await prisma.deal.findMany({ where: { tenantId } });
    const rounds = await roundsOf(prisma, tenantId, deals);
    expect(rounds.get(freshId)).toBe(2);
    expect(rounds.has(oldId)).toBe(false);
  });

  it("starts the renewal of a funded deal, which stays funded", async () => {
    const merchant = await prisma.merchant.create({
      data: { tenantId, legalName: "Sample Gym LLC" },
    });
    const funded = await prisma.deal.create({
      data: { tenantId, merchantId: merchant.id, stage: "FUNDED" },
    });
    await prisma.submission.create({
      data: { dealId: funded.id, funderId: funderIds[0]!, channel: "EMAIL", status: "APPROVED" },
    });
    const renewalId = await bringBackDeal(prisma, { dealId: funded.id, tenantId });
    expect(await prisma.deal.findUniqueOrThrow({ where: { id: renewalId } })).toMatchObject({
      isRenewal: true,
      parentDealId: funded.id,
      source: "renewal",
    });
    expect((await prisma.deal.findUniqueOrThrow({ where: { id: funded.id } })).stage).toBe(
      "FUNDED",
    );
  });

  it("refuses a deal that was never sent and a business with another open deal", async () => {
    // The new round is open: the old deal cannot be brought back a second time.
    await expect(bringBackDeal(prisma, { dealId: oldId, tenantId })).rejects.toThrow(
      /another open deal/,
    );
    const other = await prisma.merchant.create({
      data: { tenantId, legalName: "Sample Cafe LLC" },
    });
    const unsent = await prisma.deal.create({ data: { tenantId, merchantId: other.id } });
    await expect(bringBackDeal(prisma, { dealId: unsent.id, tenantId })).rejects.toThrow(
      /not been sent/,
    );
    await expect(
      bringBackDeal(prisma, { dealId: oldId, tenantId: "someone-else" }),
    ).rejects.toThrow(/not found/);
  });
});
