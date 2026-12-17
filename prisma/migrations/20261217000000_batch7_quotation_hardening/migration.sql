-- Batch 7: Non-Accounting Quotation Hardening (Additive-Only Migration)
--
-- Adds:
--   1. Quotation soft-delete columns (`deletedAt`, `deletedByUserId`), User FK (ON DELETE SET NULL / ON UPDATE CASCADE),
--      and `(companyId, deletedAt)` lookup index.
--   2. Walk-in / persisted `Quotation.customerTaxId` support.
--   3. Idempotency keys (`idempotencyKey`, `conversionIdempotencyKey`) with company-scoped partial unique indexes.
--   4. Permanent 1-to-1 conversion partial unique indexes on `Invoice(quotationId)` and `Quotation(convertedToInvoiceId)`.
--
-- Preserves all historical migrations and all existing SQL-only partial unique indexes.

SET lock_timeout = '3s';

-- 1. Additive columns on Quotation
ALTER TABLE "Quotation"
  ADD COLUMN IF NOT EXISTS "customerTaxId" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "idempotencyKey" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "conversionIdempotencyKey" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "deletedByUserId" UUID;

-- 2. Foreign key for soft-delete actor (ON DELETE SET NULL, ON UPDATE CASCADE)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'Quotation_deletedByUserId_fkey'
  ) THEN
    ALTER TABLE "Quotation"
      ADD CONSTRAINT "Quotation_deletedByUserId_fkey"
      FOREIGN KEY ("deletedByUserId")
      REFERENCES "User"("id")
      ON DELETE SET NULL
      ON UPDATE CASCADE;
  END IF;
END $$;

-- 3. Active/deleted scoping index
CREATE INDEX IF NOT EXISTS "Quotation_companyId_deletedAt_idx"
  ON "Quotation"("companyId", "deletedAt");

-- 4. Permanent 1-to-1 conversion uniqueness safeguards (SQL-only partial unique indexes)
CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_quotationId_not_null_key"
  ON "Invoice"("quotationId")
  WHERE "quotationId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "Quotation_convertedToInvoiceId_not_null_key"
  ON "Quotation"("convertedToInvoiceId")
  WHERE "convertedToInvoiceId" IS NOT NULL;

-- 5. Company-scoped idempotency uniqueness for quotation creation and conversion retries
CREATE UNIQUE INDEX IF NOT EXISTS "Quotation_companyId_idempotencyKey_not_null_key"
  ON "Quotation"("companyId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "Quotation_companyId_conversionIdempotencyKey_not_null_key"
  ON "Quotation"("companyId", "conversionIdempotencyKey")
  WHERE "conversionIdempotencyKey" IS NOT NULL;

RESET lock_timeout;
