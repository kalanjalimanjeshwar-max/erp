-- Phase 5E-C2-B: Final Settlement Posting Safety — Additive CHECK Constraint Update
-- Narrowly extends FinalSettlement_posted_journal_chk and FinalSettlement_reversed_journal_chk
-- to permit prior-balance-only PAYABLE settlements (zero new earnings, zero new deductions,
-- zero advance recoveries, priorLedgerBalanceSnapshot > 0) to be POSTED/SETTLED/REVERSED
-- without creating a zero-delta GL journal entry, while strictly preserving:
--   1. Pure ZERO non-reversibility (pure ZERO cannot transition to REVERSED).
--   2. Mandatory journalEntryId + reversalJournalEntryId for all journal-backed settlements.
--   3. All existing partial unique indexes, composite tenant FKs, and 3-person SoD CHECKs.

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
  DROP CONSTRAINT IF EXISTS "FinalSettlement_reversed_journal_chk",
  ADD CONSTRAINT "FinalSettlement_reversed_journal_chk" CHECK (
    "status" <> 'REVERSED'
    OR (
      "journalEntryId" IS NOT NULL
      AND "reversalJournalEntryId" IS NOT NULL
    )
    OR (
      "journalEntryId" IS NULL
      AND "reversalJournalEntryId" IS NULL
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
    )
  );

RESET statement_timeout;
RESET lock_timeout;
