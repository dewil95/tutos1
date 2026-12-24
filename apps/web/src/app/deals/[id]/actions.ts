"use server";

import { bringBackDeal } from "@/server/bringBack";
import { FREQUENCIES } from "@/server/fundedProgress";
import { JOINABLE_STAGES, mergeDealInto } from "@/server/dealMerge";
import { otherDealsOfBusiness } from "@/server/merchants";
import { queueSubmissionUpdates } from "@/server/submissionUpdates";
import { asList, enqueueJob, getPrisma, type DealStage, type DocumentType } from "@mca/db";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/server/auth";
import { storeDealFile } from "@/server/documents";
import { tenantMailbox } from "@/server/google";
import { forwardStage } from "@/server/jobs/parseReply";
import { runDueJobs } from "@/server/jobs/runner";
import { queueScrubWhenReady } from "@/server/jobs/statementExtract";
import { ensureRules, renderTemplate } from "@/server/email/rules";
import { sendTracked } from "@/server/email/send";
import { emailDryRun, inlineBudgetMs } from "@/server/env";
import { parsePositions, queueSubmissions } from "@/server/submissions";

const back = (dealId: string, params: Record<string, string>) =>
  `/deals/${dealId}?${new URLSearchParams(params).toString()}`;

/** One click → one email per selected lender (queued, then sent right after the response). */
export async function sendToLenders(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  let target: string;
  try {
    const plan = await queueSubmissions(prisma, {
      tenantId: user.tenantId,
      userId: user.id,
      dealId,
      funderIds: form.getAll("funderIds").map(String),
      documentIds: form.getAll("documentIds").map(String),
      positions: parsePositions(String(form.get("positions") ?? "")),
      note: String(form.get("note") ?? "").trim() || null,
    });
    after(() =>
      runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: plan.jobIds }).then(() => undefined),
    );
    target = back(dealId, {
      queued: String(plan.jobIds.length),
      ...(plan.skipped.length
        ? { skipped: plan.skipped.map((s) => `${s.funderName}: ${s.reason}`).join("; ") }
        : {}),
    });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  revalidatePath(`/deals/${dealId}`);
  redirect(target);
}

/** Updated files to lenders that already have the deal: one reply per lender, on its thread. */
export async function sendUpdate(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  let target: string;
  try {
    const plan = await queueSubmissionUpdates(prisma, {
      tenantId: user.tenantId,
      userId: user.id,
      dealId,
      submissionIds: form.getAll("submissionIds").map(String),
      documentIds: form.getAll("updateDocumentIds").map(String),
      note: String(form.get("updateNote") ?? "").trim() || null,
    });
    after(() =>
      runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: plan.jobIds }).then(() => undefined),
    );
    target = back(dealId, { updated: String(plan.jobIds.length) });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  revalidatePath(`/deals/${dealId}`);
  redirect(target);
}

/** Upload from the deal page straight into the deal's Google Drive folder. */
export async function uploadFiles(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  let target: string;
  try {
    const deal = await prisma.deal.findFirstOrThrow({
      where: { id: dealId, tenantId: user.tenantId },
    });
    const mailbox = await tenantMailbox(prisma, user.tenantId);
    const type = String(form.get("type") ?? "") as DocumentType | "";
    const files = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
    if (files.length === 0) throw new Error("Choose at least one file.");
    const started = new Date();
    const repeated: string[] = [];
    for (const f of files) {
      const stored = await storeDealFile(prisma, mailbox, {
        tenantId: user.tenantId,
        dealId,
        merchantId: deal.merchantId,
        file: {
          fileName: f.name,
          mimeType: f.type || "application/octet-stream",
          data: Buffer.from(await f.arrayBuffer()),
        },
        uploadedVia: "staff",
        uploadedById: user.id,
        type: type || undefined,
      });
      // The same bytes were already on the deal: nothing was added.
      if (stored.createdAt < started) repeated.push(f.name);
    }
    target = back(dealId, {
      ...(files.length > repeated.length
        ? { uploaded: String(files.length - repeated.length) }
        : {}),
      ...(repeated.length ? { repeated: repeated.join(", ").slice(0, 400) } : {}),
    });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  revalidatePath(`/deals/${dealId}`);
  redirect(target);
}

export async function relabelDocument(dealId: string, form: FormData) {
  const user = await requireUser();
  const id = String(form.get("documentId"));
  const type = String(form.get("type")) as DocumentType;
  await getPrisma().document.updateMany({
    where: { id, dealId, tenantId: user.tenantId },
    data: { type },
  });
  revalidatePath(`/deals/${dealId}`);
}

/** Runs A1→A2→A3 on the selected statements (Gemini) to pre-fill grade and positions. */
export async function analyseDealStatements(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const documentIds = form.getAll("documentIds").map(String);
  const docs = await prisma.document.findMany({
    where: { id: { in: documentIds }, dealId, tenantId: user.tenantId, type: "BANK_STATEMENT" },
    select: { id: true },
  });
  if (docs.length === 0)
    redirect(back(dealId, { error: "Tick at least one bank statement to scrub." }));
  // Only with "read the files again" (e.g. after fixing a file) are the ticked statements sent
  // to the model again; otherwise statements already read keep their reading and the scrub
  // is recomputed from it, which costs no AI call.
  const reread = form.get("reread") === "yes";
  const toRead = reread
    ? docs
    : await prisma.document.findMany({
        where: { id: { in: docs.map((d) => d.id) }, extractedAt: null },
        select: { id: true },
      });
  if (reread) {
    await prisma.document.updateMany({
      where: { id: { in: docs.map((d) => d.id) } },
      data: { extractedAt: null },
    });
  }
  if (toRead.length === 0) {
    const jobId = await queueScrubWhenReady(prisma, user.tenantId, dealId);
    after(() =>
      runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: jobId ? [jobId] : [] }).then(
        () => undefined,
      ),
    );
    redirect(back(dealId, { analysing: "1" }));
  }
  const jobIds: string[] = [];
  for (const d of toRead) {
    jobIds.push(
      await enqueueJob(prisma, {
        tenantId: user.tenantId,
        type: "STATEMENT_EXTRACT",
        payload: { documentId: d.id },
        dedupeKey: `extract:${d.id}`,
      }),
    );
  }
  after(() =>
    runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: jobIds }).then(() => undefined),
  );
  redirect(back(dealId, { analysing: "1" }));
}

/** Retry a lender whose send failed (job FAILED, submission still DRAFT). */
export async function retrySubmission(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const id = String(form.get("submissionId"));
  const sub = await prisma.submission.findFirst({
    where: { id, dealId, status: "DRAFT", deal: { tenantId: user.tenantId } },
  });
  if (sub) {
    const jobId = await enqueueJob(prisma, {
      tenantId: user.tenantId,
      type: "SEND_SUBMISSION",
      payload: { submissionId: sub.id },
      dedupeKey: `send:${sub.id}`,
    });
    after(() =>
      runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: [jobId] }).then(() => undefined),
    );
  }
  redirect(back(dealId, { queued: "1" }));
}

const MERCHANT_FIELDS = new Set([
  "legalName",
  "dba",
  "entityType",
  "naics",
  "industry",
  "startDate",
  "website",
  "phone",
  "email",
  "addressLine1",
  "city",
  "state",
  "postalCode",
]);

/** Settles one application-vs-saved difference: apply the application value or keep ours. */
/** A lender reply the AI could not read (quota, outage): read it again now. */
export async function retryReply(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const jobId = String(form.get("jobId") ?? "");
  const job = await prisma.job.findFirst({
    where: { id: jobId, tenantId: user.tenantId, type: "PARSE_REPLY" },
  });
  const submissionId = (job?.payload as { submissionId?: string } | null)?.submissionId;
  const owns = submissionId
    ? await prisma.submission.findFirst({ where: { id: submissionId, dealId } })
    : null;
  if (!job || !owns) redirect(back(dealId, { error: "That reply is not on this deal." }));
  await prisma.job.update({
    where: { id: job.id },
    data: { status: "QUEUED", attempts: 0, runAt: new Date(), lockedAt: null, lastError: null },
  });
  after(() =>
    runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: [job.id] }).then(() => undefined),
  );
  redirect(back(dealId, { reading: "1" }) + "#lenders");
}

export async function resolveConflict(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const deal = await prisma.deal.findFirstOrThrow({
    where: { id: dealId, tenantId: user.tenantId },
  });
  const field = String(form.get("field"));
  const app = (deal.applicationData ?? {}) as {
    conflicts?: { field: string; fromApplication: string }[];
  };
  const conflict = app.conflicts?.find((c) => c.field === field);
  if (conflict && form.get("choice") === "application") {
    const name = field.replace(/^merchant\./, "");
    if (field.startsWith("merchant.") && MERCHANT_FIELDS.has(name)) {
      const value =
        name === "startDate" ? new Date(conflict.fromApplication) : conflict.fromApplication;
      await prisma.merchant.update({ where: { id: deal.merchantId }, data: { [name]: value } });
    }
  }
  await prisma.deal.update({
    where: { id: dealId },
    data: {
      applicationData: {
        ...app,
        conflicts: (app.conflicts ?? []).filter((c) => c.field !== field),
      },
    },
  });
  revalidatePath(`/deals/${dealId}`);
}

export async function verifyScrub(dealId: string, form: FormData) {
  const user = await requireUser();
  await getPrisma().bankAnalysis.updateMany({
    where: { id: String(form.get("analysisId")), dealId, deal: { tenantId: user.tenantId } },
    data: { verifiedById: user.id, verifiedAt: new Date() },
  });
  revalidatePath(`/deals/${dealId}`);
}

export async function regenerateRiskReport(dealId: string) {
  const user = await requireUser();
  const prisma = getPrisma();
  await prisma.deal.findFirstOrThrow({ where: { id: dealId, tenantId: user.tenantId } });
  const jobId = await enqueueJob(prisma, {
    tenantId: user.tenantId,
    type: "RISK_REPORT",
    payload: { dealId },
    dedupeKey: `risk:${dealId}`,
  });
  after(() =>
    runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: [jobId] }).then(() => undefined),
  );
  redirect(back(dealId, { risk: "1" }));
}

async function threadContext(dealId: string, submissionId: string, tenantId: string) {
  const prisma = getPrisma();
  const sub = await prisma.submission.findFirstOrThrow({
    where: { id: submissionId, dealId, deal: { tenantId } },
    include: { deal: { include: { merchant: true, tenant: true } }, funder: true },
  });
  return { prisma, sub, from: sub.deal.tenant.fromAddress ?? "funding@example.invalid" };
}

/** "Please send contracts for $X at F for N days to <merchant>", DL/VC attached, in the lender's thread. */
export async function requestContracts(dealId: string, form: FormData) {
  const user = await requireUser();
  let target: string;
  try {
    const { prisma, sub, from } = await threadContext(
      dealId,
      String(form.get("submissionId")),
      user.tenantId,
    );
    const rule = (await ensureRules(prisma, user.tenantId)).find(
      (r) => r.kind === "CONTRACT_REQUEST",
    );
    if (!rule?.enabled) throw new Error("Contract requests are turned off in Settings.");
    const amount = Number(String(form.get("amount")).replace(/[$,\s]/g, ""));
    const factor = Number(form.get("factor"));
    const termDays = Number(form.get("termDays"));
    const merchantEmail = String(form.get("merchantEmail") ?? "").trim();
    if (!(amount > 0) || !(factor >= 1) || !(termDays > 0) || !merchantEmail.includes("@")) {
      throw new Error("Fill in amount, factor, term and the merchant's email.");
    }
    const ids = form.getAll("documentIds").map(String);
    const docs = await prisma.document.findMany({
      where: {
        id: { in: ids },
        dealId,
        internalOnly: false,
        type: { in: ["VOIDED_CHECK", "DRIVERS_LICENSE"] },
      },
    });
    const attachments = [];
    if (docs.length && !emailDryRun()) {
      const mailbox = await tenantMailbox(prisma, user.tenantId);
      for (const d of docs) {
        attachments.push({
          fileName: d.fileName,
          mimeType: d.mimeType,
          data: await mailbox.drive.download(d.driveFileId),
        });
      }
    }
    const vars = {
      business: sub.deal.merchant.dba ?? sub.deal.merchant.legalName,
      amount: `$${amount.toLocaleString("en-US")}`,
      factor: String(factor),
      term: `${termDays} days`,
      merchantEmail,
    };
    await sendTracked(prisma, {
      tenantId: user.tenantId,
      dealId,
      kind: "CONTRACT_REQUEST",
      audience: "lender",
      target: sub.id,
      from,
      to: asList(sub.toAddresses),
      cc: asList(sub.ccAddresses),
      subject: renderTemplate(rule.subject, vars),
      text: renderTemplate(rule.body, vars),
      attachments: emailDryRun()
        ? docs.map((d) => ({ fileName: d.fileName, mimeType: d.mimeType, data: Buffer.alloc(0) }))
        : attachments,
      threadId: sub.gmailThreadId,
      replyToGmailId: sub.gmailMessageId,
      userId: user.id,
    });
    // Contracts for a second lender, or a resend, never pull a deal in stips/contract/funded back.
    const stage = forwardStage(sub.deal.stage, "OFFER_ACCEPTED");
    await prisma.deal.update({
      where: { id: dealId },
      data: {
        soldAmount: amount,
        soldFactor: factor,
        soldTermDays: termDays,
        ...(stage ? { stage, stageChangedAt: new Date() } : {}),
      },
    });
    if (merchantEmail && !sub.deal.merchant.email) {
      await prisma.merchant.update({
        where: { id: sub.deal.merchantId },
        data: { email: merchantEmail.toLowerCase() },
      });
    }
    target = back(dealId, { sent: `Contract request sent to ${sub.funder.name}` });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  revalidatePath(`/deals/${dealId}`);
  redirect(target);
}

/** One-click reply confirming the lender's clawback policy (required before commission is paid). */
const CLOSE_REASONS: Record<string, string> = {
  duplicate: "Duplicate of another deal",
  quiet: "Merchant went quiet",
  declined: "Declined by every lender",
  test: "Test or not a real deal",
  other: "Other",
};

/** Takes a deal off the board (Dead) with a reason; the history stays and it can be reopened. */
export async function closeDeal(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const deal = await prisma.deal.findFirst({ where: { id: dealId, tenantId: user.tenantId } });
  if (!deal) redirect("/");
  if (deal.stage === "DEAD" || deal.stage === "DECLINED") redirect(back(dealId, {}));
  const code = String(form.get("reason") ?? "other");
  const note = String(form.get("note") ?? "").trim();
  const reason = [CLOSE_REASONS[code] ?? CLOSE_REASONS.other, note].filter(Boolean).join(": ");
  await prisma.$transaction([
    prisma.deal.update({
      where: { id: dealId },
      data: { stage: "DEAD", stageChangedAt: new Date(), lostReason: reason.slice(0, 300) },
    }),
    prisma.dealEvent.create({
      data: {
        dealId,
        type: "deal_closed",
        actorType: "user",
        actorId: user.id,
        payload: { fromStage: deal.stage, reason },
      },
    }),
  ]);
  revalidatePath("/");
  redirect("/?show=closed");
}

/** This deal is a second one for a business that has a deal being worked: move its files there. */
export async function mergeIntoDeal(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const toId = String(form.get("targetId") ?? "");
  let target: string;
  try {
    const deal = await prisma.deal.findFirst({ where: { id: dealId, tenantId: user.tenantId } });
    if (!deal) throw new Error("Deal not found.");
    const same = (await otherDealsOfBusiness(prisma, deal)).find((d) => d.id === toId);
    if (!same || !JOINABLE_STAGES.includes(same.stage))
      throw new Error("That deal is not an open deal of the same business.");
    if (
      await prisma.submission.count({
        where: { dealId, status: { notIn: ["DRAFT", "WITHDRAWN"] } },
      })
    )
      throw new Error(
        "This deal was already sent to lenders, so it cannot be merged. Close the other one as a duplicate instead.",
      );
    await mergeDealInto(prisma, { fromId: dealId, toId, actorId: user.id });
    target = back(toId, { joined: "1" });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  revalidatePath("/");
  redirect(target);
}

/** The rep on the deal: a teammate, or nobody. */
export async function assignRep(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const deal = await prisma.deal.findFirst({ where: { id: dealId, tenantId: user.tenantId } });
  if (!deal) redirect("/");
  const ownerId = String(form.get("ownerId") ?? "").trim() || null;
  if (ownerId) {
    const rep = await prisma.user.findFirst({
      where: { id: ownerId, tenantId: user.tenantId, isActive: true },
      select: { id: true },
    });
    if (!rep) redirect(back(dealId, { error: "That teammate is not on this team." }));
  }
  if (ownerId !== deal.ownerId) {
    await prisma.$transaction([
      prisma.deal.update({ where: { id: dealId }, data: { ownerId } }),
      prisma.dealEvent.create({
        data: {
          dealId,
          type: "rep_assigned",
          actorType: "user",
          actorId: user.id,
          payload: { ownerId, previousOwnerId: deal.ownerId },
        },
      }),
    ]);
  }
  revalidatePath("/");
  redirect(back(dealId, {}));
}

/**
 * Marks the business as in default with a funder (or clears the mark). The mark is on the
 * business, so every deal of it shows it; the deal stays open and workable.
 */
async function setDefault(dealId: string, note: string | null, on: boolean) {
  const user = await requireUser();
  const prisma = getPrisma();
  const deal = await prisma.deal.findFirst({
    where: { id: dealId, tenantId: user.tenantId },
    select: { merchantId: true, merchant: { select: { defaultedAt: true } } },
  });
  if (!deal) redirect("/");
  if (on !== !!deal.merchant.defaultedAt) {
    await prisma.$transaction([
      prisma.merchant.update({
        where: { id: deal.merchantId },
        data: on
          ? { defaultedAt: new Date(), defaultNote: note }
          : { defaultedAt: null, defaultNote: null },
      }),
      prisma.dealEvent.create({
        data: {
          dealId,
          type: on ? "default_marked" : "default_cleared",
          actorType: "user",
          actorId: user.id,
          payload: note ? { note } : {},
        },
      }),
    ]);
  }
  revalidatePath("/");
  redirect(back(dealId, {}));
}

export async function markDefault(dealId: string, form: FormData) {
  const note =
    String(form.get("note") ?? "")
      .trim()
      .slice(0, 300) || null;
  await setDefault(dealId, note, true);
}

export async function clearDefault(dealId: string) {
  await setDefault(dealId, null, false);
}

/**
 * Saves the terms a deal was funded on (the estimate of how much is paid works from them).
 * With "mark", a deal still in offers or contracts moves to Funded.
 */
export async function saveFunding(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  let target: string;
  try {
    const deal = await prisma.deal.findFirst({ where: { id: dealId, tenantId: user.tenantId } });
    if (!deal) throw new Error("Deal not found.");
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const amountOf = (name: string, label: string) => {
      const raw = text(name).replace(/[$,\s]/g, "");
      if (!raw) return null;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} is not an amount.`);
      return n;
    };
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text("fundedAt"));
    if (!day) throw new Error("Give the date the deal was funded.");
    // Midday on the US east coast, so the date reads the same there.
    const fundedAt = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 17));
    if (fundedAt.getTime() > Date.now() + 86_400_000)
      throw new Error("The funded date is in the future.");
    const amount = amountOf("amount", "Amount funded");
    const payback = amountOf("payback", "Payback");
    const payment = amountOf("payment", "Payment");
    if (amount !== null && payback !== null && payback < amount)
      throw new Error("The payback is smaller than the amount funded.");
    if (payment !== null && payback !== null && payment > payback)
      throw new Error("The payment is larger than the payback.");
    const frequency = FREQUENCIES.find((f) => f === text("frequency")) ?? null;
    const lender = text("lender").slice(0, 200) || null;
    const stage = form.get("mark") === "1" ? forwardStage(deal.stage, "FUNDED") : null;
    await prisma.$transaction([
      prisma.deal.update({
        where: { id: dealId },
        data: {
          fundedAt,
          fundedAmount: amount,
          fundedPayback: payback,
          fundedPayment: payment,
          fundedFrequency: frequency,
          fundedLender: lender,
          ...(stage ? { stage, stageChangedAt: new Date() } : {}),
        },
      }),
      prisma.dealEvent.create({
        data: {
          dealId,
          type: stage ? "deal_marked_funded" : "funded_terms_saved",
          actorType: "user",
          actorId: user.id,
          payload: {
            ...(lender ? { funder: lender } : {}),
            fundedAt: fundedAt.toISOString(),
            amount,
            payback,
            payment,
            frequency,
          },
        },
      }),
    ]);
    revalidatePath("/");
    target = back(dealId, { funded: "1" });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  redirect(target);
}

/**
 * Brings the business back as a new deal with this deal's application and statements, to shop
 * it again from zero (new statements are added there). This deal keeps its lenders' answers.
 */
export async function bringBack(dealId: string) {
  const user = await requireUser();
  const prisma = getPrisma();
  let target: string;
  try {
    const freshId = await bringBackDeal(prisma, {
      dealId,
      tenantId: user.tenantId,
      actorId: user.id,
    });
    // The statements already read give the new deal its scrub at no AI cost.
    const jobId = await queueScrubWhenReady(prisma, user.tenantId, freshId);
    if (jobId)
      after(() =>
        runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: [jobId] }).then(() => undefined),
      );
    revalidatePath("/");
    target = back(freshId, { back: "1" });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  redirect(target);
}

/**
 * "Still valid": the lender confirmed an expired offer stands. It is live again, for 30 days
 * from now (see offerExpiresAt).
 */
export async function keepOffer(dealId: string, form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const sub = await prisma.submission.findFirst({
    where: {
      id: String(form.get("submissionId") ?? ""),
      dealId,
      deal: { tenantId: user.tenantId },
      status: "EXPIRED",
    },
    select: { id: true, funder: { select: { name: true } } },
  });
  if (!sub) redirect(back(dealId, {}));
  await prisma.$transaction([
    prisma.submission.update({ where: { id: sub.id }, data: { status: "APPROVED" } }),
    prisma.dealEvent.create({
      data: {
        dealId,
        type: "offer_kept",
        actorType: "user",
        actorId: user.id,
        payload: { submissionId: sub.id, funder: sub.funder.name },
      },
    }),
  ]);
  revalidatePath("/");
  redirect(back(dealId, {}));
}

/** Puts a closed deal back where it was. */
export async function reopenDeal(dealId: string) {
  const user = await requireUser();
  const prisma = getPrisma();
  const deal = await prisma.deal.findFirst({ where: { id: dealId, tenantId: user.tenantId } });
  if (!deal) redirect("/");
  const closed = await prisma.dealEvent.findFirst({
    where: { dealId, type: "deal_closed" },
    orderBy: { createdAt: "desc" },
  });
  const fromStage = (closed?.payload as { fromStage?: string } | null)?.fromStage;
  const stage = (fromStage && fromStage !== "DEAD" ? fromStage : "DOCS_RECEIVED") as DealStage;
  await prisma.$transaction([
    prisma.deal.update({
      where: { id: dealId },
      data: { stage, stageChangedAt: new Date(), lostReason: null },
    }),
    prisma.dealEvent.create({
      data: {
        dealId,
        type: "deal_reopened",
        actorType: "user",
        actorId: user.id,
        payload: { stage },
      },
    }),
  ]);
  revalidatePath("/");
  redirect(back(dealId, {}));
}

export async function confirmClawback(dealId: string, form: FormData) {
  const user = await requireUser();
  let target: string;
  try {
    const { prisma, sub, from } = await threadContext(
      dealId,
      String(form.get("submissionId")),
      user.tenantId,
    );
    const rule = (await ensureRules(prisma, user.tenantId)).find(
      (r) => r.kind === "CLAWBACK_CONFIRM",
    );
    if (!rule?.enabled) throw new Error("Clawback confirmations are turned off in Settings.");
    const activity = await prisma.activity.findFirstOrThrow({
      where: { id: String(form.get("activityId")), dealId, tenantId: user.tenantId },
    });
    const vars = {
      business: sub.deal.merchant.dba ?? sub.deal.merchant.legalName,
      subject: (activity.subject ?? "").replace(/^\s*(re:\s*)+/i, ""),
    };
    await sendTracked(prisma, {
      tenantId: user.tenantId,
      dealId,
      kind: "CLAWBACK_CONFIRM",
      audience: "lender",
      target: activity.id,
      from,
      // Answer whoever sent the funded email, in its thread.
      to: [activity.fromAddress ?? asList(sub.toAddresses)[0]!],
      cc: asList(sub.ccAddresses),
      subject: renderTemplate(rule.subject, vars),
      text: renderTemplate(rule.body, vars),
      threadId: activity.threadId,
      replyToGmailId: activity.externalId?.startsWith("dry-run") ? null : activity.externalId,
      userId: user.id,
    });
    await prisma.commission.updateMany({
      where: {
        dealId,
        funderName: sub.funder.name,
        notes: { contains: "confirming the clawback" },
      },
      data: { notes: `Clawback policy confirmed ${new Date().toISOString().slice(0, 10)}.` },
    });
    target = back(dealId, { sent: `Clawback confirmation sent to ${sub.funder.name}` });
  } catch (err) {
    target = back(dealId, { error: err instanceof Error ? err.message : String(err) });
  }
  revalidatePath(`/deals/${dealId}`);
  redirect(target);
}
