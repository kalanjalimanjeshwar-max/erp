-- Phase 1 Workstream E (Step 2 of 2): Idempotent Historical Contra Sequence Backfill
-- Seeds DocumentNumberSequence rows for every (companyId, fiscalYear) with existing CV-YYYY-XXXX
-- contra vouchers using MAX(parsed sequence) so subsequent allocations continue monotonically
-- without colliding with historical vouchers. Preserves 4-digit padding (paddingZeros = 4).
-- Safe to re-run; never alters or deletes historical JournalEntry rows.

INSERT INTO "DocumentNumberSequence" (
  "id",
  "companyId",
  "documentType",
  "prefix",
  "fiscalYear",
  "lastNumber",
  "paddingZeros",
  "createdAt",
  "updatedAt"
)
SELECT
  gen_random_uuid(),
  "companyId",
  'CONTRA_VOUCHER'::"DocumentNumberType",
  'CV',
  SUBSTRING("voucherNumber" FROM '^CV-([0-9]{4})-[0-9]+$'),
  MAX(CAST(SUBSTRING("voucherNumber" FROM '^CV-[0-9]{4}-([0-9]+)$') AS INTEGER)),
  4,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "JournalEntry"
WHERE "voucherNumber" ~ '^CV-[0-9]{4}-[0-9]+$'
GROUP BY
  "companyId",
  SUBSTRING("voucherNumber" FROM '^CV-([0-9]{4})-[0-9]+$')
ON CONFLICT ("companyId", "documentType", "prefix", "fiscalYear")
DO UPDATE SET
  "lastNumber" = GREATEST("DocumentNumberSequence"."lastNumber", EXCLUDED."lastNumber"),
  "paddingZeros" = COALESCE("DocumentNumberSequence"."paddingZeros", EXCLUDED."paddingZeros"),
  "updatedAt" = CURRENT_TIMESTAMP;
