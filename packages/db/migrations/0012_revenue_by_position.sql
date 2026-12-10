-- Some lenders ask for more revenue on a first or second position than on later ones
-- (BizFund: $100K a month for a 1st, $50K for a 2nd). Positions not listed keep the
-- program's minMonthlyRevenue.

-- AlterTable
ALTER TABLE "FunderProgram" ADD COLUMN "minRevenueByPosition" JSONB NOT NULL DEFAULT '{}';
