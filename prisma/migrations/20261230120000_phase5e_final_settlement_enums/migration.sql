-- CoreERP Phase 5E-A: Final Settlement (Full & Final / F&F) Enum Definitions (DDL-only migration)
-- Separated from table/constraint migration so PostgreSQL commits new enum values cleanly
-- before any downstream DDL or constraints reference them.
-- Strictly additive migration preserving all 36 prior migration checksums.

SET lock_timeout = '3s';

ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'FINAL_SETTLEMENT';
ALTER TYPE "PaymentLedgerClassification" ADD VALUE IF NOT EXISTS 'EMPLOYEE_RECOVERABLE';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FinalSettlementStatus') THEN
    CREATE TYPE "FinalSettlementStatus" AS ENUM (
      'DRAFT',
      'CALCULATED',
      'ACCOUNTS_APPROVED',
      'POSTED',
      'SETTLED',
      'REVERSED',
      'CANCELLED'
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FinalSettlementOutcome') THEN
    CREATE TYPE "FinalSettlementOutcome" AS ENUM (
      'PAYABLE',
      'ZERO',
      'RECOVERABLE'
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FinalSettlementLineType') THEN
    CREATE TYPE "FinalSettlementLineType" AS ENUM (
      'PRORATED_SALARY',
      'EARNING_ALLOWANCE',
      'OVERTIME',
      'EXPENSE_REIMBURSEMENT',
      'LEAVE_ENCASHMENT',
      'NOTICE_PAY',
      'GRATUITY',
      'UNPAID_LEAVE_DEDUCTION',
      'ABSENCE_DEDUCTION',
      'ADVANCE_RECOVERY',
      'NOTICE_RECOVERY',
      'OTHER_EARNING',
      'OTHER_DEDUCTION'
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FinalSettlementWriteOffStatus') THEN
    CREATE TYPE "FinalSettlementWriteOffStatus" AS ENUM (
      'PENDING',
      'APPROVED',
      'REJECTED',
      'REVERSED',
      'CANCELLED'
    );
  END IF;
END
$$;

RESET lock_timeout;
