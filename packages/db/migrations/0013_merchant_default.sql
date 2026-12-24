-- A business that defaulted on an advance with a funder: marked, and chased less often.

-- AlterTable
ALTER TABLE "Merchant" ADD COLUMN "defaultedAt" DATETIME;
ALTER TABLE "Merchant" ADD COLUMN "defaultNote" TEXT;
