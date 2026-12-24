import type { InboundEmail } from "@mca/connectors";
import {
  asList,
  enqueueJob,
  merchantIdsByName,
  type ClaimedJob,
  type MailboxConnection,
  type Prisma,
  type PrismaClient,
} from "@mca/db";
import { allowedEmailDomain } from "../env";
import { storeDealFile } from "../documents";
import { positionsFromSubmissionBody } from "../submissions";
import { mailboxFor, type Mailbox } from "../google";
import {
  bestMention,
  domainOf,
  fundersAddressed,
  isLenderAddress,
  lenderKeyFor,
  looksLikeLenderMail,
  merchantFromSubject,
  routeMessage,
  type FunderDomains,
} from "../inbox/route";
import { PermanentJobError } from "./errors";

export interface InboxSyncPayload {
  mailboxId: string;
}

const CLOSED_STAGES = ["FUNDED", "DECLINED", "DEAD"] as const;
/**
 * Deals a lender's answer can still be about: open, or closed in the last 90 days (a funded
 * deal gets commission notes, renewal notices and late declines; a dead one a late answer).
 * New submissions and merchant mail still go to open deals only.
 */
const answerable = () => ({
  OR: [
    { stage: { notIn: [...CLOSED_STAGES] } },
    { stageChangedAt: { gt: new Date(Date.now() - 90 * 86_400_000) } },
  ],
});
const MAX_BODY = 50_000;

export interface InboxCtx {
  prisma: PrismaClient;
  mailbox: Mailbox;
  tenantId: string;
  funders: FunderDomains[];
  ownDomain: string;
  /**
   * Reading a history mailbox: deals, lenders, replies and positions only. No merchant mail,
   * no attachments (files live in the funding mailbox's Drive).
   */
  history: boolean;
  /** A history mailbox watched live after its import: same rules, deals marked email_watch. */
  watch: boolean;
  /** What this run imported (shown in Settings for history imports). */
  stats: { submissions: number; replies: number; positions: number };
}
type Ctx = InboxCtx;

export async function inboxContext(
  prisma: PrismaClient,
  connection: MailboxConnection,
  opts: { history: boolean; watch?: boolean },
): Promise<InboxCtx> {
  const funders = await prisma.funder.findMany({
    where: { tenantId: connection.tenantId, isActive: true },
    select: { id: true, name: true, emailDomains: true },
  });
  return {
    prisma,
    mailbox: mailboxFor(connection),
    tenantId: connection.tenantId,
    funders: funders.map((f) => ({ ...f, emailDomains: asList(f.emailDomains) })),
    ownDomain: domainOf(connection.email) || allowedEmailDomain(),
    history: opts.history,
    watch: !!opts.watch,
    stats: { submissions: 0, replies: 0, positions: 0 },
  };
}

/**
 * "Check the email": reads new mail on funding@ since the last Gmail historyId and
 *  - imports hand-sent "New Deal Submission - X" emails as deals with one row per lender,
 *  - attaches lender replies to their submission and queues A8 parsing,
 *  - files merchant attachments into the deal's Drive folder.
 * Idempotent per Gmail message id, so a retried sync never duplicates anything.
 */
export async function handleInboxSync(prisma: PrismaClient, job: ClaimedJob): Promise<void> {
  const { mailboxId } = job.payload as unknown as InboxSyncPayload;
  const connection = await prisma.mailboxConnection.findUnique({ where: { id: mailboxId } });
  if (!connection) throw new PermanentJobError(`mailbox ${mailboxId} not found`);
  // A mailbox connected to learn from: the one-time import first (HISTORY_IMPORT), then it is
  // watched live with the same read-only rules, so submissions the team sends from it and the
  // lenders' answers reach the CRM too.
  const watch = connection.purpose === "history";
  if (watch && !(connection.importState as { finishedAt?: string } | null)?.finishedAt) return;
  const ctx = await inboxContext(prisma, connection, { history: watch, watch });

  const { messages, nextCursor } = await ctx.mailbox.gmail.sync(connection.historyId);
  for (const m of messages) await ingest(ctx, m);
  await prisma.mailboxConnection.update({
    where: { id: connection.id },
    data: { historyId: nextCursor, lastSyncedAt: new Date(), lastError: null },
  });
  // Mail left unplaced earlier gets another chance with today's deals and matching rules.
  await rematchUnmatchedMail(ctx).catch((err: unknown) =>
    console.error(`[inbox] rematch: ${err instanceof Error ? err.message : String(err)}`),
  );
}

/**
 * Lender emails kept with no deal (Settings → Unmatched lender mail) are matched again: a deal
 * may have been created since, a sender learned, or the matching improved. Each one that now
 * matches joins its deal and is read by the AI. Bounded, so a tick stays short.
 */
export async function rematchUnmatchedMail(ctx: Ctx): Promise<number> {
  const { prisma } = ctx;
  const rows = await prisma.activity.findMany({
    where: {
      tenantId: ctx.tenantId,
      dealId: null,
      type: "EMAIL",
      direction: "INBOUND",
      occurredAt: { gt: new Date(Date.now() - 60 * 86_400_000) },
    },
    orderBy: { occurredAt: "desc" },
    take: 200,
  });
  let matched = 0;
  for (const a of rows) {
    const from = a.fromAddress ?? "";
    const m: InboundEmail = {
      messageId: a.externalId ?? a.id,
      threadId: a.threadId ?? "",
      rfcMessageId: a.rfcMessageId,
      labelIds: [],
      from,
      to: [],
      cc: [],
      subject: a.subject ?? "",
      text: a.body ?? "",
      receivedAt: a.occurredAt,
      attachments: [],
    };
    let funderId = ctx.funders.find((f) => isLenderAddress(from, f.emailDomains))?.id ?? null;
    if (!funderId && a.threadId) {
      const inThread = await prisma.submission.findFirst({
        where: { gmailThreadId: a.threadId, deal: { tenantId: ctx.tenantId } },
        select: { funderId: true },
      });
      funderId = inThread?.funderId ?? null;
      if (funderId) await learnReplyAddress(prisma, funderId, from);
    }
    if (!funderId) continue;
    const sub = await matchFunderSubmission(ctx, m, funderId);
    if (!sub) continue;
    await prisma.activity.update({ where: { id: a.id }, data: { dealId: sub.dealId } });
    await prisma.submission.update({
      where: { id: sub.id },
      data: { lastFunderMessageAt: a.occurredAt },
    });
    await enqueueJob(prisma, {
      tenantId: ctx.tenantId,
      type: "PARSE_REPLY",
      payload: { activityId: a.id, submissionId: sub.id },
      dedupeKey: `reply:${a.rfcMessageId ?? a.externalId ?? a.id}`,
    });
    matched++;
  }
  return matched;
}

/** Files one email. Safe to repeat, and the same email read from two mailboxes counts once. */
export async function ingest(ctx: Ctx, m: InboundEmail): Promise<void> {
  const { prisma } = ctx;
  const seen = await prisma.activity.findFirst({
    where: {
      tenantId: ctx.tenantId,
      OR: [
        { externalId: m.messageId },
        ...(m.rfcMessageId ? [{ rfcMessageId: m.rfcMessageId }] : []),
      ],
    },
  });
  if (seen) return;

  const route = routeMessage(m, ctx);
  if (route.kind === "ignore") return;
  if (route.kind === "outbound_submission") return importOutbound(ctx, m, route.merchantName);
  if (route.kind === "funder") return ingestFunderMail(ctx, m, route.funderId);
  // An unknown sender answering inside a submission's Gmail thread is that lender (an
  // underwriter on a sister domain, a portal address): file it, and remember the sender.
  const inThread = await prisma.submission.findFirst({
    where: { gmailThreadId: m.threadId, deal: { tenantId: ctx.tenantId } },
    select: { funderId: true },
  });
  if (inThread) {
    const learned = await learnReplyAddress(prisma, inThread.funderId, m.from);
    const f = ctx.funders.find((x) => x.id === inThread.funderId);
    if (learned && f && !f.emailDomains.includes(learned)) f.emailDomains.push(learned);
    return ingestFunderMail(ctx, m, inThread.funderId);
  }
  if (ctx.history) return; // merchants' mail stays in the funding inbox's hands
  return ingestExternal(ctx, m);
}

/**
 * Remembers where a lender writes from (its domain, or the full address on a free mailbox) so
 * the next reply from there is recognised by itself. Returns the key added, or null.
 */
export async function learnReplyAddress(
  prisma: PrismaClient,
  funderId: string,
  from: string,
): Promise<string | null> {
  const key = lenderKeyFor(from);
  if (!key || !key.includes(".")) return null;
  const funder = await prisma.funder.findUnique({
    where: { id: funderId },
    select: { emailDomains: true, tenantId: true },
  });
  if (!funder) return null;
  const domains = asList(funder.emailDomains);
  if (domains.some((d) => d.toLowerCase() === key)) return null;
  // Never claim the team's own domain for a lender.
  const tenant = await prisma.tenant.findUnique({
    where: { id: funder.tenantId },
    select: { fromAddress: true },
  });
  if (tenant?.fromAddress && domainOf(tenant.fromAddress) === key) return null;
  await prisma.funder.update({
    where: { id: funderId },
    data: { emailDomains: [...domains, key] },
  });
  return key;
}

async function logActivity(
  ctx: Ctx,
  m: InboundEmail,
  dealId: string | null,
  direction: "INBOUND" | "OUTBOUND",
) {
  return ctx.prisma.activity.create({
    data: {
      tenantId: ctx.tenantId,
      dealId,
      type: "EMAIL",
      direction,
      subject: m.subject.slice(0, 500),
      body: m.text.slice(0, MAX_BODY),
      externalId: m.messageId,
      rfcMessageId: m.rfcMessageId,
      threadId: m.threadId,
      fromAddress: m.from,
      toAddress: [...m.to, ...m.cc.map((c) => `cc:${c}`)].join(", ").slice(0, 2000),
      occurredAt: m.receivedAt,
    },
  });
}

async function saveAttachments(
  ctx: Ctx,
  m: InboundEmail,
  deal: { id: string; merchantId: string },
  via: "email" | "funder_email",
) {
  const ids: string[] = [];
  // Lender mail: also the pictures pasted into the body (an approval sent as a screenshot).
  const files =
    via === "funder_email"
      ? [
          ...m.attachments.filter((a) => !isDecorativeImage(a)),
          ...(m.inlineImages ?? []).filter(isPastedPicture).slice(0, 3),
        ]
      : m.attachments;
  for (const a of files) {
    if (a.sizeBytes > 25 * 1024 * 1024) continue;
    const data = await ctx.mailbox.gmail.getAttachment(m.messageId, a.attachmentId);
    const doc = await storeDealFile(ctx.prisma, ctx.mailbox, {
      tenantId: ctx.tenantId,
      dealId: deal.id,
      merchantId: deal.merchantId,
      file: { fileName: a.fileName, mimeType: a.mimeType, data },
      uploadedVia: via,
      gmailMessageId: m.messageId,
    });
    ids.push(doc.id);
  }
  return ids;
}

/** Logos and signature pictures in lender mail; an offer sent as a picture is kept. */
export function isDecorativeImage(a: { fileName: string; mimeType: string; sizeBytes: number }) {
  if (!/^image\//i.test(a.mimeType)) return false;
  if (/logo|signature|banner|icon|badge|^image\d{3}\.|^outlook-|^~wrd/i.test(a.fileName))
    return true;
  return a.sizeBytes < 40 * 1024;
}

/**
 * A picture pasted into a lender's message that may be the offer itself ("Here is the current
 * approval" followed by a screenshot). Named logos and small pictures are decoration; Outlook
 * names every pasted picture image001.png, so that name is kept here.
 */
export function isPastedPicture(a: { fileName: string; mimeType: string; sizeBytes: number }) {
  if (!/^image\/(png|jpe?g)$/i.test(a.mimeType)) return false;
  if (/logo|signature|banner|icon|badge|^outlook-|^~wrd/i.test(a.fileName)) return false;
  return a.sizeBytes >= 40 * 1024 && a.sizeBytes <= 6_000_000;
}

/**
 * Any picture big enough to hold text. Used only after a reading said "the offer is in a
 * picture" and no picture had been kept: a compact screenshot of an offer grid can be well
 * under the size isPastedPicture asks for, and a lender's mail program may name it like a logo.
 */
export function isAnyPicture(a: { mimeType: string; sizeBytes: number }) {
  return (
    /^image\/(png|jpe?g)$/i.test(a.mimeType) && a.sizeBytes >= 4 * 1024 && a.sizeBytes <= 6_000_000
  );
}

/** A deal the team emailed to lenders straight from Gmail: create it so it is tracked here too. */
async function importOutbound(ctx: Ctx, m: InboundEmail, merchantName: string) {
  const { prisma, tenantId } = ctx;
  // Sent by the CRM itself: already tracked.
  if (await prisma.submission.findFirst({ where: { gmailMessageId: m.messageId } })) return;

  const [matchId] = await merchantIdsByName(prisma, tenantId, merchantName, { includeDba: true });
  const merchant =
    (matchId ? await prisma.merchant.findUnique({ where: { id: matchId } }) : null) ??
    (await prisma.merchant.create({ data: { tenantId, legalName: merchantName } }));

  const deal =
    (await prisma.deal.findFirst({
      where: { tenantId, merchantId: merchant.id, stage: { notIn: [...CLOSED_STAGES] } },
      orderBy: { createdAt: "desc" },
    })) ??
    (await prisma.deal.create({
      data: {
        tenantId,
        merchantId: merchant.id,
        stage: "SUBMITTED",
        sourceThreadId: m.threadId,
        ...(ctx.history ? { source: ctx.watch ? "email_watch" : "email_history" } : {}),
        createdAt: m.receivedAt,
      },
    }));

  await logActivity(ctx, m, deal.id, "OUTBOUND");
  const documentIds = ctx.history ? [] : await saveAttachments(ctx, m, deal, "email");

  // The positions the team told lenders: the newest email's block is the current one.
  const positions = positionsFromSubmissionBody(m.text);
  if (positions.length) {
    await prisma.deal.update({
      where: { id: deal.id },
      data: { submissionPositions: positions as unknown as Prisma.InputJsonArray },
    });
    await prisma.dealEvent.create({
      data: {
        dealId: deal.id,
        type: "positions_from_email",
        actorType: "system",
        payload: {
          at: m.receivedAt.toISOString(),
          positions: positions as unknown as Prisma.InputJsonArray,
        },
      },
    });
    ctx.stats.positions++;
  }

  for (const f of fundersAddressed(m, ctx.funders)) {
    const exists = await prisma.submission.findFirst({
      where: { dealId: deal.id, funderId: f.id },
    });
    if (exists) continue;
    const lenderAddrs = [...m.to, ...m.cc].filter((a) => isLenderAddress(a, f.emailDomains));
    await prisma.submission.create({
      data: {
        dealId: deal.id,
        funderId: f.id,
        channel: "EMAIL",
        status: "SENT",
        sentAt: m.receivedAt,
        // A history mailbox's thread ids mean nothing to the funding mailbox: leave them empty
        // so no follow-up or contract request is ever sent into them.
        gmailThreadId: ctx.history ? null : m.threadId,
        gmailMessageId: ctx.history ? null : m.messageId,
        toAddresses: lenderAddrs.slice(0, 1),
        ccAddresses: [
          ...lenderAddrs.slice(1),
          ...m.cc.filter((a) => domainOf(a) === ctx.ownDomain),
        ],
        packageDocumentIds: documentIds,
        rawStatusLog: [{ at: m.receivedAt.toISOString(), status: "SENT", importedFromGmail: true }],
      },
    });
    ctx.stats.submissions++;
  }
  if (
    deal.stage === "INTAKE" ||
    deal.stage === "READY_TO_SUBMIT" ||
    deal.stage === "DOCS_RECEIVED"
  ) {
    await prisma.deal.update({
      where: { id: deal.id },
      data: { stage: "SUBMITTED", stageChangedAt: new Date() },
    });
  }
}

/**
 * The submission a lender's email is about: the one in the same Gmail thread; else the open
 * submission to that lender whose merchant the subject names best (lenders shorten names);
 * else a row created from the reply (a BCC blast, a forwarded re-shop).
 */
async function matchFunderSubmission(ctx: Ctx, m: InboundEmail, funderId: string) {
  const { prisma } = ctx;
  const include = { deal: { include: { merchant: true } } } as const;
  const inThread = await prisma.submission.findFirst({
    where: { funderId, gmailThreadId: m.threadId },
    include,
  });
  if (inThread) return inThread;
  const open = await prisma.submission.findMany({
    where: { funderId, deal: { tenantId: ctx.tenantId, ...answerable() } },
    include,
    orderBy: { sentAt: "desc" },
    take: 200,
  });
  const named = bestMention(m.subject, open, (s) => [
    s.deal.merchant.legalName,
    s.deal.merchant.dba,
  ]);
  if (named) return named;
  return submissionFromReply(ctx, m, funderId);
}

async function ingestFunderMail(ctx: Ctx, m: InboundEmail, funderId: string) {
  const { prisma } = ctx;
  const sub = await matchFunderSubmission(ctx, m, funderId);

  const activity = await logActivity(ctx, m, sub?.dealId ?? null, "INBOUND");
  if (!sub) return; // lender blast or unknown deal: kept in the inbox list, not parsed

  if ((m.attachments.length || m.inlineImages?.length) && !ctx.history)
    await saveAttachments(ctx, m, sub.deal, "funder_email");
  await prisma.submission.update({
    where: { id: sub.id },
    data: { lastFunderMessageAt: m.receivedAt },
  });
  await enqueueJob(prisma, {
    tenantId: ctx.tenantId,
    type: "PARSE_REPLY",
    payload: {
      activityId: activity.id,
      submissionId: sub.id,
      ...(ctx.history ? { history: true } : {}),
    },
    dedupeKey: `reply:${m.rfcMessageId ?? m.messageId}`,
  });
  ctx.stats.replies++;
}

/**
 * The deal a lender's reply is about when no submission row exists: the submission email in
 * the same thread (BCC blast), the merchant in a "New Deal Submission - X" subject, or an open
 * deal whose merchant the subject names. Creates that lender's submission row (status SENT).
 */
async function submissionFromReply(ctx: Ctx, m: InboundEmail, funderId: string) {
  const { prisma, tenantId } = ctx;
  let dealId: string | null = null;

  const sameThread = await prisma.activity.findFirst({
    where: { tenantId, threadId: m.threadId, direction: "OUTBOUND", dealId: { not: null } },
    orderBy: { occurredAt: "asc" },
  });
  dealId = sameThread?.dealId ?? null;

  const name = dealId ? null : merchantFromSubject(m.subject);
  if (name) {
    const ids = await merchantIdsByName(prisma, tenantId, name, { includeDba: true });
    const deal = ids.length
      ? await prisma.deal.findFirst({
          where: { tenantId, merchantId: { in: ids }, ...answerable() },
          orderBy: { createdAt: "desc" },
        })
      : null;
    dealId = deal?.id ?? null;
  }
  if (!dealId) {
    const open = await prisma.deal.findMany({
      where: { tenantId, ...answerable() },
      include: { merchant: { select: { legalName: true, dba: true } } },
      orderBy: { createdAt: "desc" },
      take: 300,
    });
    dealId =
      bestMention(m.subject, open, (d) => [d.merchant.legalName, d.merchant.dba])?.id ?? null;
  }
  if (!dealId) return null;

  const existing = await prisma.submission.findFirst({
    where: { dealId, funderId },
    include: { deal: { include: { merchant: true } } },
  });
  if (existing) return existing;
  const firstSent = await prisma.activity.findFirst({
    where: { tenantId, dealId, direction: "OUTBOUND" },
    orderBy: { occurredAt: "asc" },
  });
  const sentAt = sameThread?.occurredAt ?? firstSent?.occurredAt ?? m.receivedAt;
  const sub = await prisma.submission.create({
    data: {
      dealId,
      funderId,
      channel: "EMAIL",
      status: "SENT",
      sentAt,
      // Only the funding mailbox's own thread can be answered later.
      gmailThreadId: ctx.history ? null : m.threadId,
      toAddresses: [m.from.toLowerCase()],
      ccAddresses: [],
      packageDocumentIds: [],
      rawStatusLog: [
        {
          at: sentAt.toISOString(),
          status: "SENT",
          inferredFromReply: true,
          importedFromGmail: true,
        },
      ],
    },
    include: { deal: { include: { merchant: true } } },
  });
  ctx.stats.submissions++;
  return sub;
}

/** Merchant sending statements/MTD/stips: file them on the merchant's open deal. */
async function ingestExternal(ctx: Ctx, m: InboundEmail) {
  const { prisma, tenantId } = ctx;
  const merchant = await prisma.merchant.findFirst({
    where: {
      tenantId,
      OR: [
        // Emails are stored lower-case.
        { email: m.from.toLowerCase() },
        { owners: { some: { email: m.from.toLowerCase() } } },
      ],
    },
  });
  if (!merchant) {
    // Unknown sender, but it reads like lender mail about a file: keep it with no deal so the
    // team can attach it from Settings → Unmatched lender mail (never auto-create anything).
    const open = await prisma.deal.findMany({
      where: { tenantId, stage: { notIn: [...CLOSED_STAGES] } },
      select: { merchant: { select: { legalName: true, dba: true } } },
      take: 300,
    });
    const names = open.flatMap((d) => [d.merchant.legalName, d.merchant.dba]);
    if (looksLikeLenderMail(m.subject, names)) await logActivity(ctx, m, null, "INBOUND");
    return;
  }
  const deal = await prisma.deal.findFirst({
    where: { tenantId, merchantId: merchant.id, stage: { notIn: [...CLOSED_STAGES] } },
    orderBy: { createdAt: "desc" },
  });
  await logActivity(ctx, m, deal?.id ?? null, "INBOUND");
  if (deal && m.attachments.length) await saveAttachments(ctx, m, deal, "email");
}
