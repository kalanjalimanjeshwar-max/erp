-- Phase 5E-C2-D: Policy Hardening (L-02 Unidentified Receiving Bank Account & L-03 Three-Person F&F Payout Reversal SoD)
-- Additive schema & database-level CHECK constraints:
--   1. EmployeeRecoveryReceipt.bankAccountUnidentified (BOOLEAN NOT NULL DEFAULT false)
--   2. EmployeeRecoveryReceipt.counterpartyName (VARCHAR(160), nullable)
--   3. EmployeeRecoveryReceipt.unidentifiedBankExplanation (TEXT, nullable)
--   4. EmployeeRecoveryReceipt_cash_no_bank_chk
--   5. EmployeeRecoveryReceipt_bank_identification_chk (BANK_TRANSFER-only unidentified bank allowance)
--   6. PaymentVoucher_fnf_post_sod_chk (F&F payouts only: Maker != Approver and Maker != Poster)
--   7. PaymentVoucher_fnf_reversal_sod_chk (F&F payouts only: Reverser != Maker, Approver, Poster)
--
-- Read-Only Preflight Checks (run before applying in any environment with existing data; all counts must be 0):
--   SELECT COUNT(*) AS l02_cash_conflicts
--     FROM "EmployeeRecoveryReceipt"
--     WHERE "paymentMethod" = 'CASH' AND "bankAccountId" IS NOT NULL;
--   SELECT COUNT(*) AS l02_unidentified_bank_transfer_rows
--     FROM "EmployeeRecoveryReceipt"
--     WHERE "paymentMethod" = 'BANK_TRANSFER' AND "bankAccountId" IS NULL;
--   SELECT COUNT(*) AS l03_fnf_post_sod_conflicts
--     FROM "PaymentVoucher"
--     WHERE "finalSettlementId" IS NOT NULL
--       AND "status" IN ('POSTED', 'REVERSED')
--       AND (
--         "approvedByUserId" IS NULL
--         OR "postedByUserId" IS NULL
--         OR "approvedByUserId" = "createdByUserId"
--         OR "postedByUserId" = "createdByUserId"
--       );
--   SELECT COUNT(*) AS l03_fnf_reversal_sod_conflicts
--     FROM "PaymentVoucher"
--     WHERE "finalSettlementId" IS NOT NULL
--       AND "status" = 'REVERSED'
--       AND (
--         "approvedByUserId" IS NULL
--         OR "postedByUserId" IS NULL
--         OR "reversedByUserId" IS NULL
--         OR "reversedByUserId" = "createdByUserId"
--         OR "reversedByUserId" = "approvedByUserId"
--         OR "reversedByUserId" = "postedByUserId"
--       );
--
-- Reversibility / Manual Rollback Reference (for disaster recovery only; do NOT run in prod with dependent rows):
--   ALTER TABLE "PaymentVoucher" DROP CONSTRAINT IF EXISTS "PaymentVoucher_fnf_reversal_sod_chk";
--   ALTER TABLE "PaymentVoucher" DROP CONSTRAINT IF EXISTS "PaymentVoucher_fnf_post_sod_chk";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_bank_identification_chk";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_cash_no_bank_chk";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP COLUMN IF EXISTS "unidentifiedBankExplanation";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP COLUMN IF EXISTS "counterpartyName";
--   ALTER TABLE "EmployeeRecoveryReceipt" DROP COLUMN IF EXISTS "bankAccountUnidentified";

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- 1. L-02: Additive unidentified-bank metadata columns on EmployeeRecoveryReceipt
ALTER TABLE "EmployeeRecoveryReceipt"
  ADD COLUMN IF NOT EXISTS "bankAccountUnidentified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "counterpartyName" VARCHAR(160),
  ADD COLUMN IF NOT EXISTS "unidentifiedBankExplanation" TEXT;

-- 2. L-02: CASH receipts must never reference a CompanyBankAccount or set bankAccountUnidentified = true
ALTER TABLE "EmployeeRecoveryReceipt"
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_cash_no_bank_chk",
  ADD CONSTRAINT "EmployeeRecoveryReceipt_cash_no_bank_chk" CHECK (
    "paymentMethod" <> 'CASH'
    OR (
      "bankAccountId" IS NULL
      AND "bankAccountUnidentified" = false
    )
  );

-- 3. L-02: BANK_TRANSFER requires either an identified CompanyBankAccount OR explicit unidentified-bank attribution
--    (CHEQUE, CREDIT_CARD, OTHER remain unchanged and must keep bankAccountUnidentified = false)
ALTER TABLE "EmployeeRecoveryReceipt"
  DROP CONSTRAINT IF EXISTS "EmployeeRecoveryReceipt_bank_identification_chk",
  ADD CONSTRAINT "EmployeeRecoveryReceipt_bank_identification_chk" CHECK (
    (
      "bankAccountUnidentified" = false
      AND "unidentifiedBankExplanation" IS NULL
      AND ("paymentMethod" <> 'BANK_TRANSFER' OR "bankAccountId" IS NOT NULL)
    )
    OR (
      "paymentMethod" = 'BANK_TRANSFER'
      AND "bankAccountId" IS NULL
      AND "bankAccountUnidentified" = true
      AND NULLIF(BTRIM("counterpartyName"), '') IS NOT NULL
      AND NULLIF(BTRIM("unidentifiedBankExplanation"), '') IS NOT NULL
    )
  );

-- 4. L-03: Strict F&F payout posting SoD (Maker != Approver and Maker != Poster; Approver may equal Poster)
--    Strictly scoped to Final Settlement payout vouchers ("finalSettlementId" IS NOT NULL)
ALTER TABLE "PaymentVoucher"
  DROP CONSTRAINT IF EXISTS "PaymentVoucher_fnf_post_sod_chk",
  ADD CONSTRAINT "PaymentVoucher_fnf_post_sod_chk" CHECK (
    "finalSettlementId" IS NULL
    OR "status" NOT IN ('POSTED', 'REVERSED')
    OR (
      "approvedByUserId" IS NOT NULL
      AND "postedByUserId" IS NOT NULL
      AND "approvedByUserId" <> "createdByUserId"
      AND "postedByUserId" <> "createdByUserId"
    )
  );

-- 5. L-03: Strict three-person F&F payout reversal SoD (Reverser != Maker, Approver, and Poster)
--    Strictly scoped to Final Settlement payout vouchers ("finalSettlementId" IS NOT NULL)
ALTER TABLE "PaymentVoucher"
  DROP CONSTRAINT IF EXISTS "PaymentVoucher_fnf_reversal_sod_chk",
  ADD CONSTRAINT "PaymentVoucher_fnf_reversal_sod_chk" CHECK (
    "finalSettlementId" IS NULL
    OR "status" <> 'REVERSED'
    OR (
      "approvedByUserId" IS NOT NULL
      AND "postedByUserId" IS NOT NULL
      AND "reversedByUserId" IS NOT NULL
      AND "reversedByUserId" <> "createdByUserId"
      AND "reversedByUserId" <> "approvedByUserId"
      AND "reversedByUserId" <> "postedByUserId"
    )
  );
