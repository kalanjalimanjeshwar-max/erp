-- Phase 1 Critical Defect Remediation (CRITICAL-1 & CRITICAL-2):
-- 1. Widen CompanySetting.key from VARCHAR(64) to VARCHAR(128) so document branding
--    snapshot keys (e.g. DOC_BRANDING_SNAPSHOT:RECEIPT:<uuid> = 66 chars,
--    DOC_BRANDING_SNAPSHOT:QUOTATION:<uuid> = 68 chars) persist without PG 22001 overflow.
--    In PostgreSQL, widening VARCHAR(64) -> VARCHAR(128) is metadata-only (no table rewrite).
-- 2. Add partial unique indexes enforcing 1:1 linkage between posted accounting journals
--    and their originating CustomerReceipt / Invoice rows when journalEntryId IS NOT NULL.
--    Note: Prisma schema does not natively express partial unique indexes (`WHERE ... IS NOT NULL`),
--    so these constraints are version-controlled directly in migration SQL.
--    Pre-flight check before applying to an existing environment:
--      SELECT "journalEntryId", COUNT(*) FROM "CustomerReceipt" WHERE "journalEntryId" IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1;
--      SELECT "journalEntryId", COUNT(*) FROM "Invoice" WHERE "journalEntryId" IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1;

SET lock_timeout = '3s';

ALTER TABLE "CompanySetting"
  ALTER COLUMN "key" TYPE VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS "CustomerReceipt_journalEntryId_unique_not_null"
  ON "CustomerReceipt"("journalEntryId")
  WHERE "journalEntryId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_journalEntryId_unique_not_null"
  ON "Invoice"("journalEntryId")
  WHERE "journalEntryId" IS NOT NULL;

RESET lock_timeout;
