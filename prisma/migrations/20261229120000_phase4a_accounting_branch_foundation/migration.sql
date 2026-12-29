-- CoreERP Multi-Branch Phase 4A: Accounting & Finance Branch-Wise Foundation
-- Strictly additive, idempotent, zero-downtime schema migration preserving all historical
-- company accounting data, balances, sequences, payroll postings, and double-entry integrity.
--
-- Design Summary (Approved D1-B, D2-A, D3-A, D4-A, D5-B):
-- 1. Adds nullable "branchId" UUID columns (NULL = Shared / HQ / Legacy Consolidated) to:
--      AccountLedger, CompanyBankAccount, DocumentNumberSequence, Customer,
--      Quotation, Invoice, CustomerReceipt, PaymentVoucher,
--      JournalEntry, JournalLine, ExpenseClaim
-- 2. Adds tenant-safe composite foreign keys ("branchId", "companyId") -> Branch("id", "companyId")
--    with ON DELETE RESTRICT (PostgreSQL MATCH SIMPLE allows NULL branchId while rejecting
--    cross-company non-null branchId references at the database engine level).
-- 3. Splits CompanyBankAccount default uniqueness into HQ (branchId IS NULL) + per-branch (branchId IS NOT NULL).
-- 4. Replaces DocumentNumberSequence unique index with dual partial unique indexes supporting
--    both shared (branchId IS NULL) and optional branch-scoped (branchId IS NOT NULL) sequences.
-- 5. Preserves all unrelated partial unique indexes, CHECK constraints, triggers, and ESSL/Biometric config.

SET lock_timeout = '3s';

-- ============================================================================
-- 1. Additive Nullable branchId Columns (Instant metadata-only DDL in PG 16)
-- ============================================================================
ALTER TABLE "AccountLedger"          ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "JournalEntry"           ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "JournalLine"            ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "CompanyBankAccount"     ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "DocumentNumberSequence" ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "Customer"               ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "Quotation"              ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "Invoice"                ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "CustomerReceipt"        ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "ExpenseClaim"           ADD COLUMN IF NOT EXISTS "branchId" UUID;
ALTER TABLE "PaymentVoucher"         ADD COLUMN IF NOT EXISTS "branchId" UUID;

-- ============================================================================
-- 2. Supporting Single & Composite Query Indexes
-- ============================================================================
CREATE INDEX IF NOT EXISTS "AccountLedger_branchId_idx"
    ON "AccountLedger"("branchId");
CREATE INDEX IF NOT EXISTS "AccountLedger_companyId_branchId_idx"
    ON "AccountLedger"("companyId", "branchId");

CREATE INDEX IF NOT EXISTS "JournalEntry_branchId_idx"
    ON "JournalEntry"("branchId");
CREATE INDEX IF NOT EXISTS "JournalEntry_companyId_branchId_status_entryDate_idx"
    ON "JournalEntry"("companyId", "branchId", "status", "entryDate");

CREATE INDEX IF NOT EXISTS "JournalLine_branchId_idx"
    ON "JournalLine"("branchId");
CREATE INDEX IF NOT EXISTS "JournalLine_companyId_branchId_ledgerId_idx"
    ON "JournalLine"("companyId", "branchId", "ledgerId");

CREATE INDEX IF NOT EXISTS "CompanyBankAccount_branchId_idx"
    ON "CompanyBankAccount"("branchId");
CREATE INDEX IF NOT EXISTS "CompanyBankAccount_companyId_branchId_isActive_idx"
    ON "CompanyBankAccount"("companyId", "branchId", "isActive");

CREATE INDEX IF NOT EXISTS "DocumentNumberSequence_branchId_idx"
    ON "DocumentNumberSequence"("branchId");
CREATE INDEX IF NOT EXISTS "DocumentNumberSequence_companyId_branchId_documentType_idx"
    ON "DocumentNumberSequence"("companyId", "branchId", "documentType");

CREATE INDEX IF NOT EXISTS "Customer_branchId_idx"
    ON "Customer"("branchId");
CREATE INDEX IF NOT EXISTS "Customer_companyId_branchId_isActive_idx"
    ON "Customer"("companyId", "branchId", "isActive");

CREATE INDEX IF NOT EXISTS "Quotation_branchId_idx"
    ON "Quotation"("branchId");
CREATE INDEX IF NOT EXISTS "Quotation_companyId_branchId_quotationDate_idx"
    ON "Quotation"("companyId", "branchId", "quotationDate");

CREATE INDEX IF NOT EXISTS "Invoice_branchId_idx"
    ON "Invoice"("branchId");
CREATE INDEX IF NOT EXISTS "Invoice_companyId_branchId_status_invoiceDate_idx"
    ON "Invoice"("companyId", "branchId", "status", "invoiceDate");

CREATE INDEX IF NOT EXISTS "CustomerReceipt_branchId_idx"
    ON "CustomerReceipt"("branchId");
CREATE INDEX IF NOT EXISTS "CustomerReceipt_companyId_branchId_receiptDate_idx"
    ON "CustomerReceipt"("companyId", "branchId", "receiptDate");

CREATE INDEX IF NOT EXISTS "ExpenseClaim_branchId_idx"
    ON "ExpenseClaim"("branchId");
CREATE INDEX IF NOT EXISTS "ExpenseClaim_companyId_branchId_status_originalExpenseDate_idx"
    ON "ExpenseClaim"("companyId", "branchId", "status", "originalExpenseDate");

CREATE INDEX IF NOT EXISTS "PaymentVoucher_branchId_idx"
    ON "PaymentVoucher"("branchId");
CREATE INDEX IF NOT EXISTS "PaymentVoucher_companyId_branchId_voucherDate_idx"
    ON "PaymentVoucher"("companyId", "branchId", "voucherDate");

-- ============================================================================
-- 3. D1-B: CompanyBankAccount HQ + Per-Branch Active Default Partial Unique Indexes
-- ============================================================================
DROP INDEX IF EXISTS "CompanyBankAccount_companyId_default_unique";

CREATE UNIQUE INDEX IF NOT EXISTS "CompanyBankAccount_companyId_default_unique"
    ON "CompanyBankAccount"("companyId")
    WHERE "branchId" IS NULL AND "isDefault" = true AND "isActive" = true;

CREATE UNIQUE INDEX IF NOT EXISTS "CompanyBankAccount_companyId_branchId_default_unique"
    ON "CompanyBankAccount"("companyId", "branchId")
    WHERE "branchId" IS NOT NULL AND "isDefault" = true AND "isActive" = true;

-- ============================================================================
-- 4. D2-A: DocumentNumberSequence Dual Partial Unique Indexes (NULL-Safe in PostgreSQL)
-- ============================================================================
DROP INDEX IF EXISTS "DocumentNumberSequence_companyId_documentType_prefix_fiscalYear_key";

CREATE UNIQUE INDEX IF NOT EXISTS "DocumentNumberSequence_companyId_shared_key"
    ON "DocumentNumberSequence"("companyId", "documentType", "prefix", "fiscalYear")
    WHERE "branchId" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "DocumentNumberSequence_companyId_branchId_key"
    ON "DocumentNumberSequence"("companyId", "branchId", "documentType", "prefix", "fiscalYear")
    WHERE "branchId" IS NOT NULL;

-- ============================================================================
-- 5. Composite Tenant-Safe Foreign Keys -> Branch("id", "companyId") ON DELETE RESTRICT
-- ============================================================================
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AccountLedger_branchId_companyId_fkey') THEN
        ALTER TABLE "AccountLedger"
            ADD CONSTRAINT "AccountLedger_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'JournalEntry_branchId_companyId_fkey') THEN
        ALTER TABLE "JournalEntry"
            ADD CONSTRAINT "JournalEntry_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'JournalLine_branchId_companyId_fkey') THEN
        ALTER TABLE "JournalLine"
            ADD CONSTRAINT "JournalLine_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CompanyBankAccount_branchId_companyId_fkey') THEN
        ALTER TABLE "CompanyBankAccount"
            ADD CONSTRAINT "CompanyBankAccount_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DocumentNumberSequence_branchId_companyId_fkey') THEN
        ALTER TABLE "DocumentNumberSequence"
            ADD CONSTRAINT "DocumentNumberSequence_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Customer_branchId_companyId_fkey') THEN
        ALTER TABLE "Customer"
            ADD CONSTRAINT "Customer_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Quotation_branchId_companyId_fkey') THEN
        ALTER TABLE "Quotation"
            ADD CONSTRAINT "Quotation_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Invoice_branchId_companyId_fkey') THEN
        ALTER TABLE "Invoice"
            ADD CONSTRAINT "Invoice_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerReceipt_branchId_companyId_fkey') THEN
        ALTER TABLE "CustomerReceipt"
            ADD CONSTRAINT "CustomerReceipt_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpenseClaim_branchId_companyId_fkey') THEN
        ALTER TABLE "ExpenseClaim"
            ADD CONSTRAINT "ExpenseClaim_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucher_branchId_companyId_fkey') THEN
        ALTER TABLE "PaymentVoucher"
            ADD CONSTRAINT "PaymentVoucher_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

RESET lock_timeout;
