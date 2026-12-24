import type { DealStage, DocumentType, Prisma, PrismaClient } from "@mca/db";
import { declineLine } from "./lenderBoard";
import { latestOffer, latestReply } from "./replies";
import { SIGNED_AT_UPLOAD } from "./webApplication";

/**
 * A round of shopping is one deal. It is over once the deal is closed or funded; the business
 * can then be brought back as a new deal and shopped again from zero.
 */
export const ROUND_OVER: DealStage[] = ["DEAD", "DECLINED", "FUNDED", "RENEWAL_ELIGIBLE"];
const NOT_SENT = ["DRAFT", "WITHDRAWN"];

/** What a lender did with the business, read off one of its files. */
export interface RoundFile {
  dealId: string;
  dealStage: DealStage;
  funderId: string;
  funderName: string;
  status: string;
  sentAt: Date | null;
  lastFunderMessageAt: Date | null;
  declineReason: string | null;
  rawStatusLog: unknown;
}

/**
 * A lender gets a business once per round: it cannot be sent again while it has the file on
 * this deal, or on another deal of the business that is still being shopped. Files from rounds
 * that are over do not block; they are shown as what the lender said before.
 */
export function blocksSend(
  file: Pick<RoundFile, "dealId" | "dealStage" | "status">,
  dealId: string,
): boolean {
  if (file.status === "WITHDRAWN") return false;
  return file.dealId === dealId || !ROUND_OVER.includes(file.dealStage);
}

export type EarlierOutcome = "offer" | "declined" | "stips" | "reviewing" | "no_answer";

/** What a lender answered the last time it had this business. */
export interface EarlierAnswer {
  funderId: string;
  funderName: string;
  dealId: string;
  outcome: EarlierOutcome;
  /** When it answered; when the file went out if it never did. */
  at: Date | null;
  /** The best offer's terms, or the decline reason. */
  detail: string | null;
  /** The offer ran out before the merchant took it. */
  expired: boolean;
}

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

function outcomeOf(status: string): EarlierOutcome {
  if (status === "APPROVED" || status === "EXPIRED") return "offer";
  if (status === "DECLINED") return "declined";
  if (status === "STIPS_REQUESTED") return "stips";
  if (status === "IN_REVIEW" || status === "ACKNOWLEDGED") return "reviewing";
  return "no_answer";
}

/**
 * Each lender's answer in the business's earlier rounds, newest first per lender. `files` are
 * all the business's files; `replies` the lender emails their status logs point at.
 */
export function earlierAnswers<A extends { id: string; occurredAt: Date; aiSummary: unknown }>(
  files: RoundFile[],
  replies: A[],
  dealId: string,
): Map<string, EarlierAnswer[]> {
  const out = new Map<string, EarlierAnswer[]>();
  for (const f of files) {
    if (f.dealId === dealId || NOT_SENT.includes(f.status) || blocksSend(f, dealId)) continue;
    const outcome = outcomeOf(f.status);
    let at = f.lastFunderMessageAt ?? f.sentAt;
    let detail: string | null = null;
    if (outcome === "offer") {
      const offer = latestOffer(f.rawStatusLog, replies);
      const best = (offer?.r.offers ?? []).reduce<{ amount: number; factor: number | null } | null>(
        (m, o) =>
          !m || o.advanceAmount > m.amount
            ? { amount: o.advanceAmount, factor: o.factorRate ?? null }
            : m,
        null,
      );
      if (offer) at = offer.a.occurredAt;
      detail = best ? `${usd(best.amount)}${best.factor ? ` at ${best.factor}` : ""}` : null;
    } else if (outcome === "declined") {
      const why = declineLine(
        f.declineReason,
        latestReply(f.rawStatusLog, replies)?.r.summary ?? null,
      );
      detail = why.read ? why.text : null;
    }
    const answer: EarlierAnswer = {
      funderId: f.funderId,
      funderName: f.funderName,
      dealId: f.dealId,
      outcome,
      at: outcome === "no_answer" ? f.sentAt : at,
      detail,
      expired: f.status === "EXPIRED",
    };
    out.set(f.funderId, [...(out.get(f.funderId) ?? []), answer]);
  }
  for (const list of out.values())
    list.sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0));
  return out;
}

const shortDay = (d: Date | null) =>
  d
    ? d.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "America/New_York",
      })
    : "";

/** "Offered $20,000 at 1.45 on Nov 12 (ran out)", "Declined Nov 12: low revenue". */
export function earlierLine(a: EarlierAnswer): string {
  const on = shortDay(a.at);
  switch (a.outcome) {
    case "offer":
      return `Offered${a.detail ? ` ${a.detail}` : ""}${on ? ` on ${on}` : ""}${a.expired ? " (ran out)" : ""}`;
    case "declined":
      return `Declined${on ? ` ${on}` : ""}${a.detail ? `: ${a.detail}` : ""}`;
    case "reviewing":
      return `Was reviewing it${on ? ` ${on}` : ""}, no decision`;
    case "stips":
      return `Asked for documents${on ? ` ${on}` : ""}, no decision`;
    default:
      return `Sent${on ? ` ${on}` : ""}, no answer`;
  }
}

/** One earlier round of the business: its deal and how many lenders did what. */
export interface EarlierRound {
  dealId: string;
  /** When the first file of the round went out. */
  sentAt: Date | null;
  offers: string[];
  declined: string[];
  open: string[];
}

/** The business's earlier rounds, newest first. */
export function earlierRounds(files: RoundFile[], dealId: string): EarlierRound[] {
  const rounds = new Map<string, EarlierRound>();
  for (const f of files) {
    if (f.dealId === dealId || NOT_SENT.includes(f.status) || blocksSend(f, dealId)) continue;
    const r =
      rounds.get(f.dealId) ??
      ({ dealId: f.dealId, sentAt: null, offers: [], declined: [], open: [] } as EarlierRound);
    if (f.sentAt && (!r.sentAt || f.sentAt < r.sentAt)) r.sentAt = f.sentAt;
    const outcome = outcomeOf(f.status);
    (outcome === "offer" ? r.offers : outcome === "declined" ? r.declined : r.open).push(
      f.funderName,
    );
    rounds.set(f.dealId, r);
  }
  return [...rounds.values()].sort(
    (a, b) => (b.sentAt?.getTime() ?? 0) - (a.sentAt?.getTime() ?? 0),
  );
}

/**
 * For the deals list: of these deals, the ones whose business was shopped before on another,
 * older deal. Maps the deal's id to which round it is (2 = brought back once).
 */
export async function roundsOf(
  prisma: PrismaClient,
  tenantId: string,
  deals: { id: string; merchantId: string; createdAt: Date }[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (deals.length === 0) return out;
  const shopped = await prisma.deal.findMany({
    where: {
      tenantId,
      merchantId: { in: [...new Set(deals.map((d) => d.merchantId))] },
      submissions: { some: { status: { notIn: ["DRAFT", "WITHDRAWN"] } } },
    },
    select: { id: true, merchantId: true, createdAt: true },
  });
  for (const d of deals) {
    const before = shopped.filter(
      (s) => s.merchantId === d.merchantId && s.id !== d.id && s.createdAt < d.createdAt,
    ).length;
    if (before > 0) out.set(d.id, before + 1);
  }
  return out;
}

/** Files of a round that stay with it: what the lenders and the team produced for that round. */
const STAYS: DocumentType[] = ["CONTRACT", "DISCLOSURE", "OFFER_SHEET", "COMMISSION_STATEMENT"];
export const BROUGHT_BACK = "brought_back";
export const BROUGHT_BACK_FROM = "brought_back_from";

/**
 * Brings a shopped business back as a new deal, to be shopped again from zero with new
 * statements. The application, statements and signature move to the new deal; the old deal
 * keeps its lenders, their answers and its emails, and is closed if it was still open. A funded
 * deal stays funded: its new deal is the renewal.
 * Returns the new deal's id.
 */
export async function bringBackDeal(
  prisma: PrismaClient,
  input: { dealId: string; tenantId: string; actorId?: string | null },
): Promise<string> {
  const deal = await prisma.deal.findFirst({
    where: { id: input.dealId, tenantId: input.tenantId },
  });
  if (!deal) throw new Error("Deal not found.");
  // A funded deal comes back as its renewal: it stays funded, and the new deal is marked so.
  const renewal = deal.stage === "FUNDED" || deal.stage === "RENEWAL_ELIGIBLE";
  const sent = await prisma.submission.count({
    where: { dealId: deal.id, status: { notIn: ["DRAFT", "WITHDRAWN"] } },
  });
  if (sent === 0)
    throw new Error("This deal has not been sent to a lender yet: send it from here.");
  const other = await prisma.deal.findFirst({
    where: {
      tenantId: input.tenantId,
      merchantId: deal.merchantId,
      id: { not: deal.id },
      stage: { notIn: ROUND_OVER },
    },
    select: { id: true },
  });
  if (other) throw new Error("This business already has another open deal: work that one.");

  const docs = await prisma.document.findMany({
    where: { dealId: deal.id },
    select: { id: true, type: true, internalOnly: true, fileName: true },
  });
  // The team's own reports (Risk Report) describe the old round and stay with it.
  const moving = docs.filter(
    (d) => !STAYS.includes(d.type) && !(d.internalOnly && d.type === "OTHER"),
  );
  const movingIds = new Set(moving.map((d) => d.id));
  const signatures = (
    await prisma.applicationSignature.findMany({ where: { dealId: deal.id } })
  ).filter((s) => movingIds.has(s.documentId));
  const uploadSignatures = await prisma.dealEvent.findMany({
    where: { dealId: deal.id, type: SIGNED_AT_UPLOAD },
  });
  const wasOpen = !ROUND_OVER.includes(deal.stage);
  const actor = input.actorId
    ? { actorType: "user", actorId: input.actorId }
    : { actorType: "system" };
  const json = (v: unknown) => (v ?? undefined) as Prisma.InputJsonValue | undefined;

  const fresh = await prisma.$transaction(async (tx) => {
    const created = await tx.deal.create({
      data: {
        tenantId: deal.tenantId,
        merchantId: deal.merchantId,
        ownerId: deal.ownerId,
        parentDealId: deal.id,
        isRenewal: renewal,
        source: renewal ? "renewal" : "brought_back",
        stage: moving.some((d) => d.type === "BANK_STATEMENT") ? "DOCS_RECEIVED" : "DOCS_REQUESTED",
        requestedAmount: deal.requestedAmount,
        useOfFunds: deal.useOfFunds,
        statedMonthlyRevenue: deal.statedMonthlyRevenue,
        paperGrade: deal.paperGrade,
        driveFolderId: deal.driveFolderId,
        submissionPositions: json(deal.submissionPositions) ?? [],
        applicationData: json(deal.applicationData),
      },
    });
    await tx.document.updateMany({
      where: { id: { in: moving.map((d) => d.id) } },
      data: { dealId: created.id },
    });
    // The signature record is append-only: the old deal keeps its own, and the new deal gets a
    // copy of it, pointing at the same signed application.
    for (const { id: _id, createdAt: _createdAt, ...signature } of signatures)
      await tx.applicationSignature.create({ data: { ...signature, dealId: created.id } });
    // The timeline is append-only too: a signature given at upload is copied, with its time.
    for (const e of uploadSignatures)
      await tx.dealEvent.create({
        data: {
          dealId: created.id,
          type: e.type,
          actorType: e.actorType,
          actorId: e.actorId,
          payload: e.payload as Prisma.InputJsonValue,
          createdAt: e.createdAt,
        },
      });
    // The merchant's WhatsApp chat follows the deal being worked.
    await tx.whatsAppConversation.updateMany({
      where: { dealId: deal.id },
      data: { dealId: created.id },
    });
    if (wasOpen)
      await tx.deal.update({
        where: { id: deal.id },
        data: {
          stage: "DEAD",
          stageChangedAt: new Date(),
          lostReason: "Brought back: shopped again as a new deal",
        },
      });
    await tx.dealEvent.create({
      data: {
        dealId: deal.id,
        type: BROUGHT_BACK,
        ...actor,
        payload: { dealId: created.id, fromStage: deal.stage, ...(renewal ? { renewal } : {}) },
      },
    });
    await tx.dealEvent.create({
      data: {
        dealId: created.id,
        type: BROUGHT_BACK_FROM,
        ...actor,
        payload: {
          dealId: deal.id,
          files: moving.map((d) => d.fileName),
          ...(renewal ? { renewal } : {}),
        },
      },
    });
    return created;
  });
  return fresh.id;
}

/** The deal this one was brought back as, and the one it was brought back from, if any. */
export async function roundLinks(
  prisma: PrismaClient,
  dealId: string,
): Promise<{ next: string | null; previous: string | null }> {
  const events = await prisma.dealEvent.findMany({
    where: { dealId, type: { in: [BROUGHT_BACK, BROUGHT_BACK_FROM] } },
    orderBy: { createdAt: "desc" },
  });
  const idOf = (type: string) => {
    const to = (events.find((e) => e.type === type)?.payload as { dealId?: unknown } | null)
      ?.dealId;
    return typeof to === "string" ? to : null;
  };
  return { next: idOf(BROUGHT_BACK), previous: idOf(BROUGHT_BACK_FROM) };
}
