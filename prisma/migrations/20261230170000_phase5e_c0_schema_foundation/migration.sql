-- Phase 5E-C0: Final Settlement Accounting Posting & Reversal — Additive Schema & Migration Foundation
-- Preserves all historical migrations and avoids modifying CustomerReceipt or AccountLedger @@unique([companyId, employeeId]).

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ============================================================================
-- 1. DocumentNumberType enum additions (additive, not referenced in DML below)
-- ============================================================================
ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'FINAL_SETTLEMENT_WRITE_OFF';
ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'EMPLOYEE_RECOVERY_RECEIPT';

-- ============================================================================
-- 2. Tenant-safe composite unique keys on FiscalPeriod & JournalEntry
-- ============================================================================
CREATE UNIQUE INDEX IF NOT EXISTS "FiscalPeriod_id_companyId_key" ON "FiscalPeriod"("id", "companyId");
CREATE UNIQUE INDEX IF NOT EXISTS "JournalEntry_id_companyId_key" ON "JournalEntry"("id", "companyId");

-- ============================================================================
-- 3. H-6 additive balance separation columns on FinalSettlement (zero backfill)
-- ============================================================================
ALTER TABLE "FinalSettlement"
  ADD COLUMN IF NOT EXISTS "priorLedgerBalanceSnapshot" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
  ADD COLUMN IF NOT EXISTS "newEarningsTotal" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
  ADD COLUMN IF NOT EXISTS "newDeductionsTotal" DECIMAL(18,4) NOT NULL DEFAULT 0.0000;

-- ============================================================================
-- 4. Currency columns on FinalSettlementWriteOff & EmployeeRecoveryReceipt
--    (backfilled from parent FinalSettlement.currency before NOT NULL)
-- ============================================================================
ALTER TABLE "FinalSettlementWriteOff"
  ADD COLUMN IF NOT EXISTS "currency" VARCHAR(3);

UPDATE "FinalSettlementWriteOff" AS wo
SET "currency" = fs."currency"
FROM "FinalSettlement" AS fs
WHERE wo."finalSettlementId" = fs."id"
  AND wo."companyId" = fs."companyId"
  AND wo."currency" IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "FinalSettlementWriteOff" WHERE "currency" IS NULL) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementWriteOff contains rows with NULL currency after parent FinalSettlement backfill.';
  END IF;
END $$;

ALTER TABLE "FinalSettlementWriteOff"
  ALTER COLUMN "currency" SET DEFAULT 'USD',
  ALTER COLUMN "currency" SET NOT NULL;

ALTER TABLE "EmployeeRecoveryReceipt"
  ADD COLUMN IF NOT EXISTS "currency" VARCHAR(3);

UPDATE "EmployeeRecoveryReceipt" AS rcp
SET "currency" = fs."currency"
FROM "FinalSettlement" AS fs
WHERE rcp."finalSettlementId" = fs."id"
  AND rcp."companyId" = fs."companyId"
  AND rcp."currency" IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "EmployeeRecoveryReceipt" WHERE "currency" IS NULL) THEN
    RAISE EXCEPTION 'Pre-flight failed: EmployeeRecoveryReceipt contains rows with NULL currency after parent FinalSettlement backfill.';
  END IF;
END $$;

ALTER TABLE "EmployeeRecoveryReceipt"
  ALTER COLUMN "currency" SET DEFAULT 'USD',
  ALTER COLUMN "currency" SET NOT NULL;

-- ============================================================================
-- 5. Pre-flight duplicate checks & partial unique indexes on FinalSettlementAdvanceRecovery
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "FinalSettlementAdvanceRecovery"
    WHERE "advanceAllocationId" IS NULL
    GROUP BY "finalSettlementId", "paymentVoucherId"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: duplicate header-level FinalSettlementAdvanceRecovery rows exist for the same (finalSettlementId, paymentVoucherId).';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "FinalSettlementAdvanceRecovery"
    WHERE "advanceAllocationId" IS NOT NULL
    GROUP BY "finalSettlementId", "advanceAllocationId"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: duplicate allocation-level FinalSettlementAdvanceRecovery rows exist for the same (finalSettlementId, advanceAllocationId).';
  END IF;
END $$;

DROP INDEX IF EXISTS "FinalSettlementAdvanceRecovery_finalSettlementId_paymentVou_key";

CREATE UNIQUE INDEX IF NOT EXISTS "FinalSettlementAdvanceRecovery_header_unique_key"
  ON "FinalSettlementAdvanceRecovery"("finalSettlementId", "paymentVoucherId")
  WHERE "advanceAllocationId" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "FinalSettlementAdvanceRecovery_allocation_unique_key"
  ON "FinalSettlementAdvanceRecovery"("finalSettlementId", "advanceAllocationId")
  WHERE "advanceAllocationId" IS NOT NULL;

-- ============================================================================
-- 6. Pre-flight cross-company FK integrity checks & composite FK upgrades
-- ============================================================================
DO $$
BEGIN
  -- FinalSettlement
  IF EXISTS (
    SELECT 1 FROM "FinalSettlement" fs
    JOIN "FiscalPeriod" fp ON fp."id" = fs."fiscalPeriodId"
    WHERE fs."fiscalPeriodId" IS NOT NULL AND fp."companyId" <> fs."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlement.fiscalPeriodId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlement" fs
    JOIN "AccountLedger" al ON al."id" = fs."employeePayableLedgerId"
    WHERE fs."employeePayableLedgerId" IS NOT NULL AND al."companyId" <> fs."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlement.employeePayableLedgerId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlement" fs
    JOIN "AccountLedger" al ON al."id" = fs."recoverableLedgerId"
    WHERE fs."recoverableLedgerId" IS NOT NULL AND al."companyId" <> fs."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlement.recoverableLedgerId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlement" fs
    JOIN "JournalEntry" je ON je."id" = fs."journalEntryId"
    WHERE fs."journalEntryId" IS NOT NULL AND je."companyId" <> fs."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlement.journalEntryId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlement" fs
    JOIN "JournalEntry" je ON je."id" = fs."reversalJournalEntryId"
    WHERE fs."reversalJournalEntryId" IS NOT NULL AND je."companyId" <> fs."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlement.reversalJournalEntryId cross-company reference detected.';
  END IF;

  -- FinalSettlementLine
  IF EXISTS (
    SELECT 1 FROM "FinalSettlementLine" fsl
    JOIN "AccountLedger" al ON al."id" = fsl."ledgerId"
    WHERE fsl."ledgerId" IS NOT NULL AND al."companyId" <> fsl."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementLine.ledgerId cross-company reference detected.';
  END IF;

  -- FinalSettlementAdvanceRecovery
  IF EXISTS (
    SELECT 1 FROM "FinalSettlementAdvanceRecovery" rec
    JOIN "PaymentVoucher" pv ON pv."id" = rec."paymentVoucherId"
    WHERE pv."companyId" <> rec."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementAdvanceRecovery.paymentVoucherId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlementAdvanceRecovery" rec
    JOIN "AccountLedger" al ON al."id" = rec."advanceLedgerId"
    WHERE al."companyId" <> rec."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementAdvanceRecovery.advanceLedgerId cross-company reference detected.';
  END IF;

  -- FinalSettlementWriteOff
  IF EXISTS (
    SELECT 1 FROM "FinalSettlementWriteOff" wo
    JOIN "AccountLedger" al ON al."id" = wo."expenseLedgerId"
    WHERE al."companyId" <> wo."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementWriteOff.expenseLedgerId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlementWriteOff" wo
    JOIN "AccountLedger" al ON al."id" = wo."recoverableLedgerId"
    WHERE al."companyId" <> wo."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementWriteOff.recoverableLedgerId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlementWriteOff" wo
    JOIN "JournalEntry" je ON je."id" = wo."journalEntryId"
    WHERE wo."journalEntryId" IS NOT NULL AND je."companyId" <> wo."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementWriteOff.journalEntryId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "FinalSettlementWriteOff" wo
    JOIN "JournalEntry" je ON je."id" = wo."reversalJournalEntryId"
    WHERE wo."reversalJournalEntryId" IS NOT NULL AND je."companyId" <> wo."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlementWriteOff.reversalJournalEntryId cross-company reference detected.';
  END IF;

  -- EmployeeRecoveryReceipt
  IF EXISTS (
    SELECT 1 FROM "EmployeeRecoveryReceipt" rcp
    JOIN "AccountLedger" al ON al."id" = rcp."receivingLedgerId"
    WHERE al."companyId" <> rcp."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: EmployeeRecoveryReceipt.receivingLedgerId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "EmployeeRecoveryReceipt" rcp
    JOIN "AccountLedger" al ON al."id" = rcp."recoverableLedgerId"
    WHERE al."companyId" <> rcp."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: EmployeeRecoveryReceipt.recoverableLedgerId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "EmployeeRecoveryReceipt" rcp
    JOIN "JournalEntry" je ON je."id" = rcp."journalEntryId"
    WHERE rcp."journalEntryId" IS NOT NULL AND je."companyId" <> rcp."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: EmployeeRecoveryReceipt.journalEntryId cross-company reference detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "EmployeeRecoveryReceipt" rcp
    JOIN "JournalEntry" je ON je."id" = rcp."reversalJournalEntryId"
    WHERE rcp."reversalJournalEntryId" IS NOT NULL AND je."companyId" <> rcp."companyId"
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: EmployeeRecoveryReceipt.reversalJournalEntryId cross-company reference detected.';
  END IF;
END $$;

-- FinalSettlement composite FKs
ALTER TABLE "FinalSettlement"
  DROP CONSTRAINT IF EXISTS "FinalSettlement_fiscalPeriodId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlement_employeePayableLedgerId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlement_recoverableLedgerId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlement_journalEntryId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlement_reversalJournalEntryId_fkey",
  ADD CONSTRAINT "FinalSettlement_fiscalPeriodId_companyId_fkey"
    FOREIGN KEY ("fiscalPeriodId", "companyId") REFERENCES "FiscalPeriod"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlement_employeePayableLedgerId_companyId_fkey"
    FOREIGN KEY ("employeePayableLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlement_recoverableLedgerId_companyId_fkey"
    FOREIGN KEY ("recoverableLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlement_journalEntryId_companyId_fkey"
    FOREIGN KEY ("journalEntryId", "companyId") REFERENCES "JournalEntry"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlement_reversalJournalEntryId_companyId_fkey"
    FOREIGN KEY ("reversalJournalEntryId", "companyId") REFERENCES "JournalEntry"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- FinalSettlementLine composite FK
ALTER TABLE "FinalSettlementLine"
  DROP CONSTRAINT IF EXISTS "FinalSettlementLine_ledgerId_fkey",
  ADD CONSTRAINT "FinalSettlementLine_ledgerId_companyId_fkey"
    FOREIGN KEY ("ledgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- FinalSettlementAdvanceRecovery composite FKs
ALTER TABLE "FinalSettlementAdvanceRecovery"
  DROP CONSTRAINT IF EXISTS "FinalSettlementAdvanceRecovery_paymentVoucherId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlementAdvanceRecovery_advanceLedgerId_fkey",
  ADD CONSTRAINT "FinalSettlementAdvanceRecovery_paymentVoucherId_companyId_fkey"
    FOREIGN KEY ("paymentVoucherId", "companyId") REFERENCES "PaymentVoucher"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlementAdvanceRecovery_advanceLedgerId_companyId_fkey"
    FOREIGN KEY ("advanceLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- FinalSettlementWriteOff composite FKs
ALTER TABLE "FinalSettlementWriteOff"
  DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_expenseLedgerId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_recoverableLedgerId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_journalEntryId_fkey",
  DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_reversalJournalEntryId_fkey",
  ADD CONSTRAINT "FinalSettlementWriteOff_expenseLedgerId_companyId_fkey"
    FOREIGN KEY ("expenseLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlementWriteOff_recoverableLedgerId_companyId_fkey"
    FOREIGN KEY ("recoverableLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlementWriteOff_journalEntryId_companyId_fkey"
    FOREIGN KEY ("journalEntryId", "companyId") REFERENCES "JournalEntry"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "FinalSettlementWriteOff_reversalJournalEntryId_companyId_fkey"
    FOREIGN KEY ("reversalJournalEntryId", "companyId") REFERENCES "JournalEntry"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- EmployeeRecoveryReceipt composite FKs
ALTER TABLE "EmployeeRecoveryReceipt"
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_receivingLedgerId_fkey",
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_recoverableLedgerId_fkey",
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_journalEntryId_fkey",
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_reversalJournalEntryId_fkey",
  ADD CONSTRAINT "EmployeeRecoveryReceipt_receivingLedgerId_companyId_fkey"
    FOREIGN KEY ("receivingLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EmployeeRecoveryReceipt_recoverableLedgerId_companyId_fkey"
    FOREIGN KEY ("recoverableLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EmployeeRecoveryReceipt_journalEntryId_companyId_fkey"
    FOREIGN KEY ("journalEntryId", "companyId") REFERENCES "JournalEntry"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EmployeeRecoveryReceipt_reversalJournalEntryId_companyId_fkey"
    FOREIGN KEY ("reversalJournalEntryId", "companyId") REFERENCES "JournalEntry"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================================
-- 7. CHECK Constraints on FinalSettlement (Pure ZERO, New Accruals, 3-Person SoD)
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'FinalSettlement_new_accruals_nonneg_chk'
  ) THEN
    ALTER TABLE "FinalSettlement"
      ADD CONSTRAINT "FinalSettlement_new_accruals_nonneg_chk" CHECK (
        "newEarningsTotal" >= 0 AND "newDeductionsTotal" >= 0
      );
  END IF;
END $$;

ALTER TABLE "FinalSettlement"
  DROP CONSTRAINT IF EXISTS "FinalSettlement_posted_journal_chk",
  ADD CONSTRAINT "FinalSettlement_posted_journal_chk" CHECK (
    "status" NOT IN ('POSTED', 'SETTLED', 'REVERSED')
    OR "journalEntryId" IS NOT NULL
    OR (
      "status" IN ('POSTED', 'SETTLED')
      AND "outcome" = 'ZERO'
      AND "grossEarnings" = 0
      AND "totalDeductions" = 0
      AND "advanceRecoveryTotal" = 0
      AND "newEarningsTotal" = 0
      AND "newDeductionsTotal" = 0
      AND "netSettlementAmount" = 0
      AND "netPayableAmount" = 0
      AND "recoverableInitialAmount" = 0
      AND "reversalJournalEntryId" IS NULL
    )
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "FinalSettlement"
    WHERE
      ("accountsApprovedByUserId" IS NOT NULL AND "createdByUserId" = "accountsApprovedByUserId")
      OR ("postedByUserId" IS NOT NULL AND "createdByUserId" = "postedByUserId")
      OR (
        "accountsApprovedByUserId" IS NOT NULL
        AND "postedByUserId" IS NOT NULL
        AND "accountsApprovedByUserId" = "postedByUserId"
      )
      OR (
        "status" = 'ACCOUNTS_APPROVED'
        AND ("accountsApprovedByUserId" IS NULL OR "createdByUserId" = "accountsApprovedByUserId")
      )
      OR (
        "status" IN ('POSTED', 'SETTLED', 'REVERSED')
        AND (
          "accountsApprovedByUserId" IS NULL
          OR "postedByUserId" IS NULL
          OR "createdByUserId" = "accountsApprovedByUserId"
          OR "createdByUserId" = "postedByUserId"
          OR "accountsApprovedByUserId" = "postedByUserId"
        )
      )
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: FinalSettlement contains rows violating three-person separation of duties (FinalSettlement_three_person_sod_chk).';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'FinalSettlement_three_person_sod_chk'
  ) THEN
    ALTER TABLE "FinalSettlement"
      ADD CONSTRAINT "FinalSettlement_three_person_sod_chk" CHECK (
        ("accountsApprovedByUserId" IS NULL OR "createdByUserId" <> "accountsApprovedByUserId")
        AND ("postedByUserId" IS NULL OR "createdByUserId" <> "postedByUserId")
        AND (
          "accountsApprovedByUserId" IS NULL
          OR "postedByUserId" IS NULL
          OR "accountsApprovedByUserId" <> "postedByUserId"
        )
        AND (
          "status" <> 'ACCOUNTS_APPROVED'
          OR ("accountsApprovedByUserId" IS NOT NULL AND "createdByUserId" <> "accountsApprovedByUserId")
        )
        AND (
          "status" NOT IN ('POSTED', 'SETTLED', 'REVERSED')
          OR (
            "accountsApprovedByUserId" IS NOT NULL
            AND "postedByUserId" IS NOT NULL
            AND "createdByUserId" <> "accountsApprovedByUserId"
            AND "createdByUserId" <> "postedByUserId"
            AND "accountsApprovedByUserId" <> "postedByUserId"
          )
        )
      );
  END IF;
END $$;

RESET statement_timeout;
RESET lock_timeout;
