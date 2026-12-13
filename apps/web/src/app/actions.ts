"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getPrisma } from "@mca/db";
import { requireUser } from "@/server/auth";
import { CLOSED_STAGES, COLUMNS, columnOf } from "@/server/dealList";
import { BULK_CLOSE_REASONS, bulkBack, bulkIds } from "@/server/bulk";

export interface DealHit {
  id: string;
  name: string;
  /** "Offers", "Funded", or "Closed". */
  where: string;
}

/** Deals whose business name contains the text, open ones first: for the command palette. */
export async function searchDeals(text: string): Promise<DealHit[]> {
  const user = await requireUser();
  const q = text.trim().slice(0, 60);
  if (q.length < 2) return [];
  const rows = await getPrisma().deal.findMany({
    where: {
      tenantId: user.tenantId,
      merchant: { OR: [{ legalName: { contains: q } }, { dba: { contains: q } }] },
    },
    select: {
      id: true,
      stage: true,
      merchant: { select: { legalName: true, dba: true } },
      signatures: { select: { id: true }, take: 1 },
      submissions: {
        where: { status: { notIn: ["DRAFT", "WITHDRAWN"] } },
        select: { id: true },
        take: 1,
      },
    },
    orderBy: { updatedAt: "desc" },
    take: 30,
  });
  const hits = rows.map((d) => {
    const closed = CLOSED_STAGES.includes(d.stage);
    const column = columnOf({
      stage: d.stage,
      signed: d.signatures.length > 0,
      sent: d.submissions.length > 0,
    });
    return {
      id: d.id,
      name: d.merchant.dba ?? d.merchant.legalName,
      where: closed ? "Closed" : (COLUMNS.find((c) => c.key === column)?.label ?? ""),
      closed,
    };
  });
  return hits
    .sort((a, b) => Number(a.closed) - Number(b.closed))
    .slice(0, 8)
    .map(({ id, name, where }) => ({ id, name, where }));
}

/** The ticked deals on the list: give them to a rep, or close them with one reason. */
export async function bulkDeals(form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const back = bulkBack(String(form.get("back") ?? ""));
  const ids = bulkIds(form.getAll("id"));
  const what = String(form.get("do") ?? "");
  const deals = ids.length
    ? await prisma.deal.findMany({
        where: { id: { in: ids }, tenantId: user.tenantId, stage: { notIn: CLOSED_STAGES } },
        select: { id: true, stage: true, ownerId: true },
      })
    : [];
  if (deals.length === 0) redirect(back);

  if (what === "assign") {
    const ownerId = String(form.get("ownerId") ?? "").trim() || null;
    if (ownerId) {
      const rep = await prisma.user.findFirst({
        where: { id: ownerId, tenantId: user.tenantId, isActive: true },
        select: { id: true },
      });
      if (!rep) redirect(back);
    }
    const changed = deals.filter((d) => d.ownerId !== ownerId);
    if (changed.length)
      await prisma.$transaction([
        prisma.deal.updateMany({
          where: { id: { in: changed.map((d) => d.id) } },
          data: { ownerId },
        }),
        ...changed.map((d) =>
          prisma.dealEvent.create({
            data: {
              dealId: d.id,
              type: "rep_assigned",
              actorType: "user",
              actorId: user.id,
              payload: { ownerId, previousOwnerId: d.ownerId, bulk: true },
            },
          }),
        ),
      ]);
  } else if (what === "close") {
    const reason = BULK_CLOSE_REASONS[String(form.get("reason") ?? "")];
    if (!reason) redirect(back);
    await prisma.$transaction([
      prisma.deal.updateMany({
        where: { id: { in: deals.map((d) => d.id) } },
        data: { stage: "DEAD", stageChangedAt: new Date(), lostReason: reason },
      }),
      ...deals.map((d) =>
        prisma.dealEvent.create({
          data: {
            dealId: d.id,
            type: "deal_closed",
            actorType: "user",
            actorId: user.id,
            payload: { fromStage: d.stage, reason, bulk: true },
          },
        }),
      ),
    ]);
  }
  revalidatePath("/");
  redirect(back);
}
