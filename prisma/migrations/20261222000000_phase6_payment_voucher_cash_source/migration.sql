-- Phase 6: Payment Voucher Cash Payment Source Support (Migration 4 of 4)
-- Strictly additive/non-destructive DDL allowing CASH and Cash-backed OTHER Payment Vouchers
-- to credit an active eligible Cash ASSET ledger directly via "paymentFromLedgerId"
-- without requiring a linked CompanyBankAccount row.
-- Preserves all 5 SQL-only PaymentVoucher constraints, all Phase 5B constraints,
-- all existing Bank-linked Payment Vouchers, and all historical accounting records.

SET lock_timeout = '3s';

ALTER TABLE "PaymentVoucher"
  ALTER COLUMN "bankAccountId" DROP NOT NULL;

RESET lock_timeout;
