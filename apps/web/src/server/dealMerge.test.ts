import { getPrisma, purgeTenant, type PrismaClient } from "@mca/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mergeDealInto } from "./dealMerge";
import { databaseReady } from "./testDb";
import { pendingUploadSignature, SIGNED_AT_UPLOAD } from "./webApplication";

// Made-up business. The timeline is append-only, so a signature given at upload cannot be
// moved between deals: the deal the files join gets its own copy.
describe.runIf(await databaseReady())("joining a second upload to the business's open deal", () => {
  let prisma: PrismaClient;
  let tenantId = "";

  beforeAll(async () => {
    prisma = getPrisma();
    tenantId = (
      await prisma.tenant.create({ data: { name: "Merge Test", slug: `merge-${Date.now()}` } })
    ).id;
  });
  afterAll(async () => {
    await purgeTenant(prisma, tenantId);
  });

  it("carries the signature given at upload over to the open deal", async () => {
    const merchant = await prisma.merchant.create({
      data: { tenantId, legalName: "Sample Florist LLC" },
    });
    const open = await prisma.deal.create({ data: { tenantId, merchantId: merchant.id } });
    const second = await prisma.deal.create({ data: { tenantId, merchantId: merchant.id } });
    await prisma.dealEvent.create({
      data: {
        dealId: second.id,
        type: SIGNED_AT_UPLOAD,
        actorType: "merchant",
        payload: { image: "aW1hZ2U=", at: "2026-12-01T15:00:00.000Z", ip: null, userAgent: null },
      },
    });
    await mergeDealInto(prisma, { fromId: second.id, toId: open.id });
    expect((await pendingUploadSignature(prisma, open.id))?.at).toBe("2026-12-01T15:00:00.000Z");
    expect((await prisma.deal.findUniqueOrThrow({ where: { id: second.id } })).stage).toBe("DEAD");
  });
});
