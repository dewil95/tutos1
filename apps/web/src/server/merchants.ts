import { createHash } from "node:crypto";
import { decryptSecret, type PrismaClient } from "@mca/db";
import { requireEnv } from "./env";

/** Digits only: "12-3456789" and "123456789" are the same EIN. */
export function normalizeEin(ein: string | null | undefined): string | null {
  const d = (ein ?? "").replace(/\D/g, "");
  return d.length === 9 ? d : null;
}

/**
 * A one-way key for the EIN, per tenant, so two merchants with the same EIN can be found
 * without storing the EIN in clear (it stays encrypted on the record).
 */
export function einHash(tenantId: string, ein: string | null | undefined): string | null {
  const d = normalizeEin(ein);
  return d ? createHash("sha256").update(`${tenantId}:${d}`).digest("hex") : null;
}

/** The merchant already on file with this EIN, if any (never the one being filled in). */
export async function merchantByEin(
  prisma: PrismaClient,
  tenantId: string,
  ein: string | null | undefined,
  excludeId?: string,
) {
  const hash = einHash(tenantId, ein);
  if (!hash) return null;
  return prisma.merchant.findFirst({
    where: { tenantId, einHash: hash, ...(excludeId ? { id: { not: excludeId } } : {}) },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Fills the EIN key for merchants recorded before it existed, a few hundred per call, so the
 * cron tick finishes the job in a few rounds. Returns how many it filled.
 */
export async function backfillEinHashes(prisma: PrismaClient, limit = 300): Promise<number> {
  const rows = await prisma.merchant.findMany({
    where: { einHash: null, einEncrypted: { not: null } },
    select: { id: true, tenantId: true, einEncrypted: true },
    take: limit,
  });
  let n = 0;
  for (const m of rows) {
    let hash: string | null = null;
    try {
      hash = einHash(m.tenantId, decryptSecret(m.einEncrypted!, requireEnv("PII_ENCRYPTION_KEY")));
    } catch {
      hash = null;
    }
    // An EIN that cannot be read or is not 9 digits gets an empty marker so it is not retried.
    await prisma.merchant.update({ where: { id: m.id }, data: { einHash: hash ?? "" } });
    n++;
  }
  return n;
}

/**
 * The other deals of the same business: same merchant record, or another merchant record
 * with the same EIN (the duplicates the board shows). Newest first.
 */
export async function otherDealsOfBusiness(
  prisma: PrismaClient,
  deal: { id: string; tenantId: string; merchantId: string },
) {
  const merchant = await prisma.merchant.findUnique({
    where: { id: deal.merchantId },
    select: { einHash: true },
  });
  const sameBusiness = merchant?.einHash
    ? { OR: [{ merchantId: deal.merchantId }, { merchant: { einHash: merchant.einHash } }] }
    : { merchantId: deal.merchantId };
  return prisma.deal.findMany({
    where: { tenantId: deal.tenantId, id: { not: deal.id }, ...sameBusiness },
    include: { merchant: { select: { legalName: true, dba: true } } },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
}
