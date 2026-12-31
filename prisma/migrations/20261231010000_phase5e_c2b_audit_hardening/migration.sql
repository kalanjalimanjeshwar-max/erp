-- Phase 5E-C2-B Audit Hardening — Narrow Additive CHECK Constraint Migration
-- Remediates independent audit findings:
--   1. F-C2B-01: Add "priorLedgerBalanceSnapshot" = 0 to the pure-ZERO branch of
--      FinalSettlement_posted_journal_chk while preserving pure-ZERO non-reversibility
--      and prior-balance-only PAYABLE no-journal posting/reversal semantics.
--   2. F-C2B-02: Add FinalSettlement_reversed_actor_sod_chk enforcing that REVERSED
--      settlements require non-null reversedByUserId and postedByUserId with
--      reversedByUserId <> postedByUserId, while preserving existing three-person
--      posting SoD (FinalSettlement_three_person_sod_chk).

SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE "FinalSettlement"
  DROP CONSTRAINT IF EXISTS "FinalSettlement_posted_journal_chk",
  ADD CONSTRAINT "FinalSettlement_posted_journal_chk" CHECK (
    "status" NOT IN ('POSTED', 'SETTLED', 'REVERSED')
    OR "journalEntryId" IS NOT NULL
    OR (
      "status" IN ('POSTED', 'SETTLED')
      AND "outcome" = 'ZERO'
      AND "priorLedgerBalanceSnapshot" = 0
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
    OR (
      "status" IN ('POSTED', 'SETTLED', 'REVERSED')
      AND "outcome" = 'PAYABLE'
      AND "priorLedgerBalanceSnapshot" > 0
      AND "newEarningsTotal" = 0
      AND "newDeductionsTotal" = 0
      AND "advanceRecoveryTotal" = 0
      AND "grossEarnings" = "priorLedgerBalanceSnapshot"
      AND "totalDeductions" = 0
      AND "netSettlementAmount" = "priorLedgerBalanceSnapshot"
      AND "netPayableAmount" = "priorLedgerBalanceSnapshot"
      AND "recoverableInitialAmount" = 0
      AND "reversalJournalEntryId" IS NULL
    )
  );

ALTER TABLE "FinalSettlement"
  DROP CONSTRAINT IF EXISTS "FinalSettlement_reversed_actor_sod_chk",
  ADD CONSTRAINT "FinalSettlement_reversed_actor_sod_chk" CHECK (
    "status" <> 'REVERSED'
    OR (
      "reversedByUserId" IS NOT NULL
      AND "postedByUserId" IS NOT NULL
      AND "reversedByUserId" <> "postedByUserId"
    )
  );

RESET statement_timeout;
RESET lock_timeout;
