-- AlterTable
ALTER TABLE "partner_sources" ADD COLUMN "tracksCashApAr" BOOLEAN NOT NULL DEFAULT false;

-- Backfill existing partners to match previous NON_APAR_PARTNER_CODES behaviour
-- (everything except CABINET, CASHIER, WITHDRAW, plus any partner already used in cash_ap_ar_ledger).
UPDATE "partner_sources"
SET "tracksCashApAr" = true
WHERE "code" NOT IN ('CABINET', 'CASHIER', 'WITHDRAW')
   OR "id" IN (
     SELECT DISTINCT "partnerId"
     FROM "cash_ap_ar_ledger"
     WHERE "partnerId" IS NOT NULL AND "deletedAt" IS NULL
   );
