-- Phase 5E-C2-C1: Schema & Backup Registry Hardening (Strictly Additive)
-- Implements approved Phase 5E-C2-C schema invariants (Decisions D1-D5):
--   1. FinalSettlementWriteOff_reversed_actor_sod_chk
--   2. FinalSettlementWriteOff_rejected_actor_chk
--   3. FinalSettlementWriteOff_ledgers_distinct_chk
--   4. EmployeeRecoveryReceipt_void_actor_chk
--   5. EmployeeRecoveryReceipt_ledgers_distinct_chk
--   6. EmployeeRecoveryReceipt.bankAccountId (nullable composite tenant FK to CompanyBankAccount)
--   7. PaymentVoucher_fnf_single_settlement_chk
--   8. FinalSettlement_settled_balance_chk
--
-- Reversibility / Manual Rollback Reference (for disaster recovery only; do NOT run in prod with dependent rows):
--   ALTER TABLE "FinalSettlement" DROP CONSTRAINT IF EXISTS "FinalSettlement_settled_balance_chk";
--   ALTER TABLE "PaymentVoucher" DROP CONSTRAINT IF EXISTS "PaymentVoucher_fnf_single_settlement_chk";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_bankAccountId_companyId_fkey";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_ledgers_distinct_chk";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_void_actor_chk";
--   DROP INDEX IF EXISTS "EmployeeRecoveryReceipt_bankAccountId_idx";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP COLUMN IF EXISTS "bankAccountId";
--   ALTER TABLE "FinalSettlementWriteOff" DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_ledgers_distinct_chk";
--   ALTER TABLE "FinalSettlementWriteOff" DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_rejected_actor_chk";
--   ALTER TABLE "FinalSettlementWriteOff" DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_reversed_actor_sod_chk";
--   DROP INDEX IF EXISTS "CompanyBankAccount_id_companyId_key";

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- 1. Enable composite tenant-safe FK target on CompanyBankAccount
CREATE UNIQUE INDEX IF NOT EXISTS "CompanyBankAccount_id_companyId_key"
  ON "CompanyBankAccount"("id", "companyId");

-- 2. Add nullable EmployeeRecoveryReceipt.bankAccountId with tenant-safe composite FK (D5)
ALTER TABLE "EmployeeRecoveryReceipt"
  ADD COLUMN IF NOT EXISTS "bankAccountId" UUID;

CREATE INDEX IF NOT EXISTS "EmployeeRecoveryReceipt_bankAccountId_idx"
  ON "EmployeeRecoveryReceipt"("bankAccountId");

ALTER TABLE "EmployeeRecoveryReceipt"
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_bankAccountId_companyId_fkey",
  ADD CONSTRAINT "EmployeeRecoveryReceipt_bankAccountId_companyId_fkey"
  FOREIGN KEY ("bankAccountId", "companyId") REFERENCES "CompanyBankAccount"("id", "companyId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. FinalSettlementWriteOff SoD & ledger-distinct CHECK constraints (D2)
ALTER TABLE "FinalSettlementWriteOff"
  DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_reversed_actor_sod_chk",
  ADD CONSTRAINT "FinalSettlementWriteOff_reversed_actor_sod_chk" CHECK (
    "status" <> 'REVERSED'
    OR (
      "reversedByUserId" IS NOT NULL
      AND "approvedByUserId" IS NOT NULL
      AND "reversedByUserId" <> "approvedByUserId"
    )
  );

ALTER TABLE "FinalSettlementWriteOff"
  DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_rejected_actor_chk",
  ADD CONSTRAINT "FinalSettlementWriteOff_rejected_actor_chk" CHECK (
    "status" <> 'REJECTED'
    OR (
      "rejectedByUserId" IS NOT NULL
      AND "rejectedByUserId" <> "requestedByUserId"
    )
  );

ALTER TABLE "FinalSettlementWriteOff"
  DROP CONSTRAINT IF EXISTS "FinalSettlementWriteOff_ledgers_distinct_chk",
  ADD CONSTRAINT "FinalSettlementWriteOff_ledgers_distinct_chk" CHECK (
    "expenseLedgerId" <> "recoverableLedgerId"
  );

-- 4. EmployeeRecoveryReceipt void SoD & ledger-distinct CHECK constraints (D2)
ALTER TABLE "EmployeeRecoveryReceipt"
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_void_actor_chk",
  ADD CONSTRAINT "EmployeeRecoveryReceipt_void_actor_chk" CHECK (
    "status" <> 'VOID'
    OR (
      "voidedByUserId" IS NOT NULL
      AND "voidedByUserId" <> "createdByUserId"
    )
  );

ALTER TABLE "EmployeeRecoveryReceipt"
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_ledgers_distinct_chk",
  ADD CONSTRAINT "EmployeeRecoveryReceipt_ledgers_distinct_chk" CHECK (
    "receivingLedgerId" <> "recoverableLedgerId"
  );

-- 5. PaymentVoucher F&F payout single-settlement guard (no excess advance on F&F payout)
ALTER TABLE "PaymentVoucher"
  DROP CONSTRAINT IF EXISTS "PaymentVoucher_fnf_single_settlement_chk",
  ADD CONSTRAINT "PaymentVoucher_fnf_single_settlement_chk" CHECK (
    "finalSettlementId" IS NULL
    OR "excessAdvanceAmount" IS NULL
    OR "excessAdvanceAmount" = 0
  );

-- 6. FinalSettlement SETTLED balance consistency CHECK
ALTER TABLE "FinalSettlement"
  DROP CONSTRAINT IF EXISTS "FinalSettlement_settled_balance_chk",
  ADD CONSTRAINT "FinalSettlement_settled_balance_chk" CHECK (
    "status" <> 'SETTLED'
    OR (
      "outcome" = 'PAYABLE'
      AND "settledPaidAmount" = "netPayableAmount"
    )
    OR (
      "outcome" = 'RECOVERABLE'
      AND "recoverableRemainingAmount" = 0
    )
    OR (
      "outcome" = 'ZERO'
      AND "netPayableAmount" = 0
      AND "recoverableRemainingAmount" = 0
    )
  );

RESET statement_timeout;
RESET lock_timeout;
