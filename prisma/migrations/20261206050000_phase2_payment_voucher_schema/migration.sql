-- CoreERP Phase 2: General Payment Voucher Schema & Explicit Ledger Classification
-- Strictly additive migration preserving all existing financial records and ledgers.

-- 1. Explicit optional payment classification column on AccountLedger
ALTER TABLE "AccountLedger"
  ADD COLUMN IF NOT EXISTS "paymentClassification" "PaymentLedgerClassification";

CREATE INDEX IF NOT EXISTS "AccountLedger_companyId_paymentClassification_idx"
  ON "AccountLedger"("companyId", "paymentClassification");

-- 2. General-purpose PaymentVoucher table (strict 1-to-1 paidToLedgerId)
CREATE TABLE IF NOT EXISTS "PaymentVoucher" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "voucherNumber" VARCHAR(64) NOT NULL,
  "voucherDate" DATE NOT NULL,
  "category" "PaymentVoucherCategory" NOT NULL,
  "paidToLedgerId" UUID NOT NULL,
  "advanceLedgerId" UUID,
  "bankAccountId" UUID NOT NULL,
  "paymentFromLedgerId" UUID NOT NULL,
  "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
  "amount" DECIMAL(18, 4) NOT NULL,
  "outstandingBalanceSnapshot" DECIMAL(18, 4),
  "settlementAmount" DECIMAL(18, 4),
  "excessAdvanceAmount" DECIMAL(18, 4),
  "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER',
  "referenceNumber" VARCHAR(128),
  "narration" TEXT NOT NULL,
  "status" "PaymentVoucherStatus" NOT NULL DEFAULT 'DRAFT',
  "idempotencyKey" VARCHAR(64),
  "fiscalPeriodId" UUID,
  "journalEntryId" UUID,
  "reversalJournalEntryId" UUID,
  "createdByUserId" UUID NOT NULL,
  "approvedByUserId" UUID,
  "approvedAt" TIMESTAMPTZ(6),
  "postedByUserId" UUID,
  "postedAt" TIMESTAMPTZ(6),
  "reversedByUserId" UUID,
  "reversedAt" TIMESTAMPTZ(6),
  "reversalReason" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT "PaymentVoucher_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentVoucher_amount_positive_chk" CHECK ("amount" > 0),
  CONSTRAINT "PaymentVoucher_settlement_nonneg_chk" CHECK ("settlementAmount" IS NULL OR "settlementAmount" >= 0),
  CONSTRAINT "PaymentVoucher_excess_nonneg_chk" CHECK ("excessAdvanceAmount" IS NULL OR "excessAdvanceAmount" >= 0)
);

-- 3. Unique constraints and performance indexes
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentVoucher_companyId_voucherNumber_key"
  ON "PaymentVoucher"("companyId", "voucherNumber");

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentVoucher_companyId_idempotencyKey_key"
  ON "PaymentVoucher"("companyId", "idempotencyKey");

-- Partial unique indexes ensuring at most one PaymentVoucher per posted/reversal JournalEntry
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentVoucher_journalEntryId_unique_not_null"
  ON "PaymentVoucher"("journalEntryId")
  WHERE "journalEntryId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentVoucher_reversalJournalEntryId_unique_not_null"
  ON "PaymentVoucher"("reversalJournalEntryId")
  WHERE "reversalJournalEntryId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "PaymentVoucher_companyId_idx"
  ON "PaymentVoucher"("companyId");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_companyId_status_idx"
  ON "PaymentVoucher"("companyId", "status");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_companyId_category_idx"
  ON "PaymentVoucher"("companyId", "category");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_companyId_voucherDate_idx"
  ON "PaymentVoucher"("companyId", "voucherDate");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_paidToLedgerId_idx"
  ON "PaymentVoucher"("paidToLedgerId");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_bankAccountId_idx"
  ON "PaymentVoucher"("bankAccountId");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_paymentFromLedgerId_idx"
  ON "PaymentVoucher"("paymentFromLedgerId");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_journalEntryId_idx"
  ON "PaymentVoucher"("journalEntryId");

-- 4. Foreign keys (ON DELETE RESTRICT for accounting & tenant integrity; SET NULL for optional actor refs)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_companyId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "Company"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_paidToLedgerId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_paidToLedgerId_fkey"
      FOREIGN KEY ("paidToLedgerId") REFERENCES "AccountLedger"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_advanceLedgerId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_advanceLedgerId_fkey"
      FOREIGN KEY ("advanceLedgerId") REFERENCES "AccountLedger"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_bankAccountId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_bankAccountId_fkey"
      FOREIGN KEY ("bankAccountId") REFERENCES "CompanyBankAccount"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_paymentFromLedgerId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_paymentFromLedgerId_fkey"
      FOREIGN KEY ("paymentFromLedgerId") REFERENCES "AccountLedger"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_fiscalPeriodId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_fiscalPeriodId_fkey"
      FOREIGN KEY ("fiscalPeriodId") REFERENCES "FiscalPeriod"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_journalEntryId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_journalEntryId_fkey"
      FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_reversalJournalEntryId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_reversalJournalEntryId_fkey"
      FOREIGN KEY ("reversalJournalEntryId") REFERENCES "JournalEntry"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_createdByUserId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_createdByUserId_fkey"
      FOREIGN KEY ("createdByUserId") REFERENCES "User"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_approvedByUserId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_approvedByUserId_fkey"
      FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_postedByUserId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_postedByUserId_fkey"
      FOREIGN KEY ("postedByUserId") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_reversedByUserId_fkey') THEN
    ALTER TABLE "PaymentVoucher"
      ADD CONSTRAINT "PaymentVoucher_reversedByUserId_fkey"
      FOREIGN KEY ("reversedByUserId") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END
$$;
