-- CoreERP Batch 5B: Continuous Employee Main Ledger Settlement
-- Strictly additive PostgreSQL enum migration preserving all existing PaymentVoucher
-- CHECK constraints, partial unique indexes, and historical accounting records.

ALTER TYPE "ExpenseClaimStatus" ADD VALUE IF NOT EXISTS 'CREDITED_TO_LEDGER';
