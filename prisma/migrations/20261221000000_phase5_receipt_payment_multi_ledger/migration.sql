-- CoreERP Phase 5B: Multi-Ledger Customer Receipt & Payment Voucher Allocations
-- Strictly additive, backward-compatible migration (0 historical rows modified).
--
-- Preserves all 5 existing SQL-only constraints on "PaymentVoucher" from
-- `20261206050000_phase2_payment_voucher_schema`:
--   1. PaymentVoucher_journalEntryId_unique_not_null
--   2. PaymentVoucher_reversalJournalEntryId_unique_not_null
--   3. PaymentVoucher_amount_positive_chk
--   4. PaymentVoucher_settlement_nonneg_chk
--   5. PaymentVoucher_excess_nonneg_chk

SET lock_timeout = '3s';

-- 1. Create ReceiptLineType enum (idempotent guard)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ReceiptLineType') THEN
    CREATE TYPE "ReceiptLineType" AS ENUM (
      'CUSTOMER_RECEIVABLE',
      'DIRECT_REVENUE',
      'OTHER_LEDGER'
    );
  END IF;
END
$$;

-- 2. Additive header changes on CustomerReceipt (metadata-only, no table rewrite, no backfill)
ALTER TABLE "CustomerReceipt"
  ALTER COLUMN "receivableLedgerId" DROP NOT NULL;

ALTER TABLE "CustomerReceipt"
  ADD COLUMN IF NOT EXISTS "receivableAmount" DECIMAL(18, 4);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CustomerReceipt_receivableAmount_nonneg_chk'
  ) THEN
    ALTER TABLE "CustomerReceipt"
      ADD CONSTRAINT "CustomerReceipt_receivableAmount_nonneg_chk"
      CHECK ("receivableAmount" IS NULL OR ("receivableAmount" >= 0 AND "receivableAmount" <= "amount"));
  END IF;
END
$$;

-- 3. Create CustomerReceiptLine table
CREATE TABLE IF NOT EXISTS "CustomerReceiptLine" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "receiptId" UUID NOT NULL,
  "lineNumber" INTEGER NOT NULL,
  "lineType" "ReceiptLineType" NOT NULL DEFAULT 'CUSTOMER_RECEIVABLE',
  "ledgerId" UUID NOT NULL,
  "amount" DECIMAL(18, 4) NOT NULL,
  "description" TEXT,
  "referenceNumber" VARCHAR(128),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CustomerReceiptLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomerReceiptLine_amount_positive_chk" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "CustomerReceiptLine_receiptId_lineNumber_key"
  ON "CustomerReceiptLine"("receiptId", "lineNumber");

CREATE INDEX IF NOT EXISTS "CustomerReceiptLine_receiptId_idx"
  ON "CustomerReceiptLine"("receiptId");

CREATE INDEX IF NOT EXISTS "CustomerReceiptLine_companyId_idx"
  ON "CustomerReceiptLine"("companyId");

CREATE INDEX IF NOT EXISTS "CustomerReceiptLine_ledgerId_idx"
  ON "CustomerReceiptLine"("ledgerId");

CREATE INDEX IF NOT EXISTS "CustomerReceiptLine_companyId_lineType_idx"
  ON "CustomerReceiptLine"("companyId", "lineType");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerReceiptLine_companyId_fkey') THEN
    ALTER TABLE "CustomerReceiptLine"
      ADD CONSTRAINT "CustomerReceiptLine_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "Company"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerReceiptLine_receiptId_fkey') THEN
    ALTER TABLE "CustomerReceiptLine"
      ADD CONSTRAINT "CustomerReceiptLine_receiptId_fkey"
      FOREIGN KEY ("receiptId") REFERENCES "CustomerReceipt"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerReceiptLine_ledgerId_fkey') THEN
    ALTER TABLE "CustomerReceiptLine"
      ADD CONSTRAINT "CustomerReceiptLine_ledgerId_fkey"
      FOREIGN KEY ("ledgerId") REFERENCES "AccountLedger"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$$;

-- 4. Additive header changes on PaymentVoucher (metadata-only, preserves all 5 SQL-only constraints)
ALTER TABLE "PaymentVoucher"
  ALTER COLUMN "paidToLedgerId" DROP NOT NULL;

ALTER TABLE "PaymentVoucher"
  ADD COLUMN IF NOT EXISTS "payeeName" VARCHAR(128);

-- 5. Create PaymentVoucherLine table with strict settlement/excess CHECK constraints
CREATE TABLE IF NOT EXISTS "PaymentVoucherLine" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "paymentVoucherId" UUID NOT NULL,
  "lineNumber" INTEGER NOT NULL,
  "ledgerId" UUID NOT NULL,
  "advanceLedgerId" UUID,
  "amount" DECIMAL(18, 4) NOT NULL,
  "outstandingBalanceSnapshot" DECIMAL(18, 4),
  "settlementAmount" DECIMAL(18, 4),
  "excessAdvanceAmount" DECIMAL(18, 4),
  "description" TEXT,
  "referenceNumber" VARCHAR(128),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT "PaymentVoucherLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentVoucherLine_amount_positive_chk" CHECK ("amount" > 0),
  CONSTRAINT "PaymentVoucherLine_settlement_nonneg_chk" CHECK ("settlementAmount" IS NULL OR "settlementAmount" >= 0),
  CONSTRAINT "PaymentVoucherLine_excess_nonneg_chk" CHECK ("excessAdvanceAmount" IS NULL OR "excessAdvanceAmount" >= 0),
  CONSTRAINT "PaymentVoucherLine_settlement_pair_chk" CHECK (
    ("settlementAmount" IS NULL AND "excessAdvanceAmount" IS NULL)
    OR (
      "settlementAmount" IS NOT NULL
      AND "excessAdvanceAmount" IS NOT NULL
      AND "settlementAmount" + "excessAdvanceAmount" = "amount"
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentVoucherLine_paymentVoucherId_lineNumber_key"
  ON "PaymentVoucherLine"("paymentVoucherId", "lineNumber");

CREATE INDEX IF NOT EXISTS "PaymentVoucherLine_paymentVoucherId_idx"
  ON "PaymentVoucherLine"("paymentVoucherId");

CREATE INDEX IF NOT EXISTS "PaymentVoucherLine_companyId_idx"
  ON "PaymentVoucherLine"("companyId");

CREATE INDEX IF NOT EXISTS "PaymentVoucherLine_ledgerId_idx"
  ON "PaymentVoucherLine"("ledgerId");

CREATE INDEX IF NOT EXISTS "PaymentVoucherLine_advanceLedgerId_idx"
  ON "PaymentVoucherLine"("advanceLedgerId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucherLine_companyId_fkey') THEN
    ALTER TABLE "PaymentVoucherLine"
      ADD CONSTRAINT "PaymentVoucherLine_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "Company"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucherLine_paymentVoucherId_fkey') THEN
    ALTER TABLE "PaymentVoucherLine"
      ADD CONSTRAINT "PaymentVoucherLine_paymentVoucherId_fkey"
      FOREIGN KEY ("paymentVoucherId") REFERENCES "PaymentVoucher"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucherLine_ledgerId_fkey') THEN
    ALTER TABLE "PaymentVoucherLine"
      ADD CONSTRAINT "PaymentVoucherLine_ledgerId_fkey"
      FOREIGN KEY ("ledgerId") REFERENCES "AccountLedger"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentVoucherLine_advanceLedgerId_fkey') THEN
    ALTER TABLE "PaymentVoucherLine"
      ADD CONSTRAINT "PaymentVoucherLine_advanceLedgerId_fkey"
      FOREIGN KEY ("advanceLedgerId") REFERENCES "AccountLedger"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$$;

RESET lock_timeout;
