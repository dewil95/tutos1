import type { DealStage, Prisma, PrismaClient } from "@mca/db";
import { otherDealsOfBusiness } from "./merchants";
import { hasSignedApplication, SIGNED_AT_UPLOAD } from "./webApplication";

/** A deal still being worked: new files for the same business belong on it. A funded deal's
 * new application is a renewal and stays a deal of its own. */
export const JOINABLE_STAGES: DealStage[] = [
  "INTAKE",
  "DOCS_REQUESTED",
  "DOCS_RECEIVED",
  "PRE_UNDERWRITING",
  "READY_TO_SUBMIT",
  "SUBMITTED",
  "OFFERS_RECEIVED",
  "OFFER_ACCEPTED",
  "STIPS",
  "CONTRACT_OUT",
];
const MERGED_INTO = "merged_into";

/** The business's newest deal that is still being worked, other than this one. */
export async function openDealOfBusiness(
  prisma: PrismaClient,
  deal: { id: string; tenantId: string; merchantId: string },
) {
  const others = await otherDealsOfBusiness(prisma, deal);
  return others.find((d) => JOINABLE_STAGES.includes(d.stage)) ?? null;
}

/** Where a merged deal's files went, or null when the deal was never merged. */
export async function mergedInto(prisma: PrismaClient, dealId: string): Promise<string | null> {
  const e = await prisma.dealEvent.findFirst({
    where: { dealId, type: MERGED_INTO },
    orderBy: { createdAt: "desc" },
  });
  const to = (e?.payload as { dealId?: unknown } | null)?.dealId;
  return typeof to === "string" ? to : null;
}

/**
 * Moves one deal's files and emails, and copies its upload signature, onto another deal of the same business
 * and closes the first. A file the target already has (same bytes) is not moved, so no file is
 * on a deal twice.
 */
export async function mergeDealInto(
  prisma: PrismaClient,
  input: { fromId: string; toId: string; actorId?: string | null },
): Promise<{ moved: string[]; alreadyThere: string[] }> {
  const { fromId, toId } = input;
  if (fromId === toId) throw new Error("A deal cannot be merged into itself.");
  const [from, to] = await Promise.all([
    prisma.deal.findUniqueOrThrow({ where: { id: fromId } }),
    prisma.deal.findUniqueOrThrow({ where: { id: toId } }),
  ]);
  if (from.tenantId !== to.tenantId) throw new Error("Deal not found.");
  const [docs, have] = await Promise.all([
    prisma.document.findMany({
      where: { dealId: fromId },
      select: { id: true, sha256: true, fileName: true },
    }),
    prisma.document.findMany({ where: { dealId: toId }, select: { sha256: true } }),
  ]);
  const onTarget = new Set(have.map((d) => d.sha256));
  const moving = docs.filter((d) => !onTarget.has(d.sha256));
  const alreadyThere = docs.filter((d) => onTarget.has(d.sha256)).map((d) => d.fileName);
  // The timeline is append-only: a signature given at upload is copied onto the target, with
  // its own time, and stays on the first deal too.
  const signatures = (await hasSignedApplication(prisma, toId))
    ? []
    : await prisma.dealEvent.findMany({ where: { dealId: fromId, type: SIGNED_AT_UPLOAD } });
  const actor = input.actorId
    ? { actorType: "user", actorId: input.actorId }
    : { actorType: "system" };
  await prisma.$transaction([
    prisma.document.updateMany({
      where: { id: { in: moving.map((d) => d.id) } },
      data: { dealId: toId, merchantId: to.merchantId },
    }),
    prisma.activity.updateMany({ where: { dealId: fromId }, data: { dealId: toId } }),
    ...signatures.map((e) =>
      prisma.dealEvent.create({
        data: {
          dealId: toId,
          type: e.type,
          actorType: e.actorType,
          actorId: e.actorId,
          payload: e.payload as Prisma.InputJsonValue,
          createdAt: e.createdAt,
        },
      }),
    ),
    prisma.deal.update({
      where: { id: fromId },
      data: {
        stage: "DEAD",
        stageChangedAt: new Date(),
        lostReason: "Duplicate: files moved to the business's open deal",
      },
    }),
    prisma.dealEvent.create({
      data: { dealId: fromId, type: MERGED_INTO, ...actor, payload: { dealId: toId } },
    }),
    prisma.dealEvent.create({
      data: {
        dealId: toId,
        type: "files_joined",
        ...actor,
        payload: { fromDealId: fromId, files: moving.map((d) => d.fileName), alreadyThere },
      },
    }),
  ]);
  return { moved: moving.map((d) => d.fileName), alreadyThere };
}

/**
 * Bank statements that are the same statement as an earlier file on the deal (same account and
 * period, different bytes: a re-download or a scan of the same month). Maps the later file's id
 * to the name of the one it repeats.
 */
export function duplicateStatements(
  docs: {
    id: string;
    fileName: string;
    type: string;
    accountLast4: string | null;
    periodStart: Date | null;
    periodEnd: Date | null;
    createdAt: Date;
  }[],
): Map<string, string> {
  const first = new Map<string, string>();
  const dupes = new Map<string, string>();
  const statements = docs
    .filter((d) => d.type === "BANK_STATEMENT" && d.periodStart && d.periodEnd)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const d of statements) {
    const key = `${d.accountLast4 ?? ""}|${d.periodStart!.toISOString().slice(0, 10)}|${d.periodEnd!.toISOString().slice(0, 10)}`;
    const original = first.get(key);
    if (original) dupes.set(d.id, original);
    else first.set(key, d.fileName);
  }
  return dupes;
}
