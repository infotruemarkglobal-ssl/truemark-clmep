-- Certificate suspension (suspendedAt, suspensionReason) and decision overturn (set by Truvera after an appeal).
-- Additive only: nullable columns, no existing data changes.

-- AlterTable
ALTER TABLE "certification_decisions" ADD COLUMN     "overturnOutcome" VARCHAR(20),
ADD COLUMN     "overturnReasonRef" VARCHAR(100),
ADD COLUMN     "overturnedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "certificates" ADD COLUMN     "suspendedAt" TIMESTAMP(3),
ADD COLUMN     "suspensionReason" TEXT;

