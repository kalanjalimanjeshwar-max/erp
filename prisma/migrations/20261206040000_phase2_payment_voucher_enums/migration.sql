-- CoreERP Phase 2: General Payment Voucher Enum Definitions (DDL-only migration)
-- Separated from table/DML migration so PostgreSQL commits new enum values cleanly
-- before any downstream DDL/DML references them.

ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'PAYMENT_VOUCHER';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PaymentLedgerClassification') THEN
    CREATE TYPE "PaymentLedgerClassification" AS ENUM (
      'EMPLOYEE_PAYABLE',
      'EMPLOYEE_ADVANCE',
      'SUPPLIER_PAYABLE',
      'VENDOR_ADVANCE',
      'PURCHASE_PAYABLE',
      'PURCHASE_DIRECT',
      'OPERATING_EXPENSE',
      'OTHER_PAYABLE',
      'OTHER_PAYMENT_ELIGIBLE'
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PaymentVoucherCategory') THEN
    CREATE TYPE "PaymentVoucherCategory" AS ENUM (
      'SALARY_EMPLOYEE',
      'PURCHASE_ITEM',
      'SUPPLIER_VENDOR',
      'EXPENSE_PAYMENT',
      'EMPLOYEE_ADVANCE',
      'OTHER_LEDGER'
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PaymentVoucherStatus') THEN
    CREATE TYPE "PaymentVoucherStatus" AS ENUM (
      'DRAFT',
      'APPROVED',
      'POSTED',
      'REVERSED',
      'CANCELLED'
    );
  END IF;
END
$$;
