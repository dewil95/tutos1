"use server";

import { createHash } from "node:crypto";
import { enqueueJob, getPrisma, type Prisma } from "@mca/db";
import { headers } from "next/headers";
import { after } from "next/server";
import { redirect } from "next/navigation";
import {
  SIGNED_AT_UPLOAD,
  autoApplyUploadSignature,
  clientIp,
  hasSignedApplication,
  parseDrawing,
  type UploadSignature,
} from "@/server/webApplication";
import { READING_PLACEHOLDER, applicationUploadToPdf } from "@/server/ascendApplication";
import { requireUser } from "@/server/auth";
import { assertNoWatermark, storeDealFile } from "@/server/documents";
import { inlineBudgetMs } from "@/server/env";
import { MailboxNotConnectedError, tenantMailbox } from "@/server/google";
import { runDueJobs } from "@/server/jobs/runner";

/** The same application was uploaded recently: go to that deal. */
class AlreadyUploaded extends Error {
  constructor(public readonly dealId: string) {
    super("already uploaded");
  }
}

const isFile = (f: FormDataEntryValue): f is File => f instanceof File && f.size > 0;

/**
 * Uploads of the same file still being created (a double click lands two requests within a
 * second, before either deal exists): the second waits for the first and opens its deal.
 */
const inflight = new Map<string, Promise<string>>();
/**
 * "New deal from an application": the merchant's application from another company is saved
 * to Drive as team-only (it is never sent to lenders), AI reads it into the merchant, owners
 * and request, and the deal page then produces Ascend's own application from those fields.
 */
export async function createDealFromApplication(form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const read = async (f: File) => ({
    name: f.name,
    type: f.type,
    data: Buffer.from(await f.arrayBuffer()),
  });
  const appFiles = await Promise.all(form.getAll("application").filter(isFile).map(read));
  const statements = await Promise.all(form.getAll("statements").filter(isFile).map(read));
  // The merchant signs right here, before Ascend's application is filled in; the signature
  // goes on it as soon as it is complete.
  const drawn = String(form.get("drawing") ?? "");
  const h = await headers();
  const signedAt = new Date();

  let target: string;
  const settle: { done?: (id: string) => void; fail?: (e: unknown) => void } = {};
  try {
    if (appFiles.length === 0) throw new Error("Choose the merchant's application file.");
    if (!drawn) throw new Error("The merchant signs in the box before the upload.");
    const drawing = parseDrawing(drawn);
    if (!drawing) throw new Error("The signature could not be read: sign again.");
    if (form.get("agree") !== "yes") {
      throw new Error("Tick the agreement under the terms of use before the upload.");
    }
    const signature: UploadSignature = {
      image: drawing.toString("base64"),
      at: signedAt.toISOString(),
      ip: clientIp(h),
      userAgent: h.get("user-agent")?.slice(0, 500) ?? null,
    };
    const keepSignature = (dealId: string) =>
      prisma.dealEvent.create({
        data: {
          dealId,
          type: SIGNED_AT_UPLOAD,
          actorType: "merchant",
          payload: signature as unknown as Prisma.InputJsonObject,
        },
      });
    await assertNoWatermark([...appFiles, ...statements]);
    const app = await applicationUploadToPdf(appFiles);
    // The same file uploaded again this week opens its deal instead of starting a duplicate.
    const sha256 = createHash("sha256").update(app.data).digest("hex");
    const twin = await prisma.document.findFirst({
      where: {
        tenantId: user.tenantId,
        sha256,
        type: "APPLICATION",
        createdAt: { gt: new Date(Date.now() - 7 * 24 * 3_600_000) },
      },
      orderBy: { createdAt: "desc" },
      select: { dealId: true },
    });
    if (twin?.dealId) {
      // The merchant signed again for a deal that exists: the signature is not lost.
      if (!(await hasSignedApplication(prisma, twin.dealId))) {
        await keepSignature(twin.dealId);
        await autoApplyUploadSignature(prisma, user.tenantId, twin.dealId).catch((err: unknown) =>
          console.error(`[deal ${twin.dealId}] upload signature not applied`, err),
        );
      }
      throw new AlreadyUploaded(twin.dealId);
    }
    const inflightKey = `${user.tenantId}:${sha256}`;
    const running = inflight.get(inflightKey);
    if (running) throw new AlreadyUploaded(await running);
    const pending = new Promise<string>((done, fail) => {
      settle.done = done;
      settle.fail = fail;
    });
    inflight.set(inflightKey, pending);
    void pending.then(
      () => inflight.delete(inflightKey),
      () => inflight.delete(inflightKey),
    );
    let mailbox;
    try {
      mailbox = await tenantMailbox(prisma, user.tenantId);
    } catch (err) {
      if (err instanceof MailboxNotConnectedError) {
        throw new Error("Connect Google Drive first (Settings → Connect the team mailbox).");
      }
      throw err;
    }

    const merchant = await prisma.merchant.create({
      data: { tenantId: user.tenantId, legalName: READING_PLACEHOLDER },
    });
    const deal = await prisma.deal.create({
      data: {
        tenantId: user.tenantId,
        merchantId: merchant.id,
        ownerId: user.id,
        source: "application_upload",
        stage: statements.length ? "DOCS_RECEIVED" : "DOCS_REQUESTED",
      },
    });
    // Before the reading is queued: a reading that finishes fast still finds the signature.
    await keepSignature(deal.id);
    let jobId: string;
    try {
      const doc = await storeDealFile(prisma, mailbox, {
        tenantId: user.tenantId,
        dealId: deal.id,
        merchantId: merchant.id,
        file: { fileName: app.fileName, mimeType: "application/pdf", data: app.data },
        type: "APPLICATION",
        uploadedVia: "staff",
        uploadedById: user.id,
        autoProcess: false,
      });
      // Another company's form: kept for the team, never packaged for a lender.
      await prisma.document.update({ where: { id: doc.id }, data: { internalOnly: true } });
      jobId = await enqueueJob(prisma, {
        tenantId: user.tenantId,
        type: "APPLICATION_READ",
        payload: { documentId: doc.id, newDeal: true },
        dedupeKey: `appread:${doc.id}`,
      });
      for (const s of statements) {
        await storeDealFile(prisma, mailbox, {
          tenantId: user.tenantId,
          dealId: deal.id,
          merchantId: merchant.id,
          file: { fileName: s.name, mimeType: s.type || "application/pdf", data: s.data },
          type: "BANK_STATEMENT",
          uploadedVia: "staff",
          uploadedById: user.id,
        });
      }
      await prisma.dealEvent.create({
        data: {
          dealId: deal.id,
          type: "application_uploaded",
          actorType: "user",
          actorId: user.id,
          payload: { documentId: doc.id, statements: statements.length },
        },
      });
    } catch (err) {
      // Drive or the queue failed after the deal was created: close it with the reason so the
      // board does not show a nameless "reading…" card forever.
      await prisma.deal
        .update({
          where: { id: deal.id },
          data: {
            stage: "DEAD",
            stageChangedAt: new Date(),
            lostReason: `Upload failed: ${err instanceof Error ? err.message : String(err)}`.slice(
              0,
              300,
            ),
          },
        })
        .catch(() => undefined);
      throw err;
    }
    after(() =>
      runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: [jobId] }).then(() => undefined),
    );
    // Step 2 on New deal: the merchant checks and signs Ascend's application right there.
    target = `/deals/new?deal=${deal.id}`;
    settle.done?.(deal.id);
  } catch (err) {
    settle.fail?.(err);
    const message = err instanceof Error ? err.message : String(err);
    target =
      err instanceof AlreadyUploaded
        ? `/deals/${err.dealId}?again=1`
        : `/deals/new?${new URLSearchParams({ error: message })}`;
  }
  redirect(target);
}
