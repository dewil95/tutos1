-- A one-way key for the EIN, so the same business is found whatever its name was typed as.

-- AlterTable
ALTER TABLE "Merchant" ADD COLUMN "einHash" TEXT;

-- CreateIndex
CREATE INDEX "Merchant_tenantId_einHash_idx" ON "Merchant"("tenantId", "einHash");
