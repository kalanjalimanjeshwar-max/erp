-- Phase 1 Workstream E (Step 1 of 2): Add CONTRA_VOUCHER to DocumentNumberType Enum
-- Strictly additive enum DDL separated into its own migration so PostgreSQL commits
-- the new enum value before subsequent migrations reference 'CONTRA_VOUCHER' in DML.

ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'CONTRA_VOUCHER';
