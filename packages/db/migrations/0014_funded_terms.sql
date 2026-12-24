-- The terms a funded deal is paid back on, for the estimate of how much is paid (renewals).

-- AlterTable
ALTER TABLE "Deal" ADD COLUMN "fundedAt" DATETIME;
ALTER TABLE "Deal" ADD COLUMN "fundedAmount" DECIMAL;
ALTER TABLE "Deal" ADD COLUMN "fundedPayback" DECIMAL;
ALTER TABLE "Deal" ADD COLUMN "fundedPayment" DECIMAL;
ALTER TABLE "Deal" ADD COLUMN "fundedFrequency" TEXT;
ALTER TABLE "Deal" ADD COLUMN "fundedLender" TEXT;
