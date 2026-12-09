-- Phase 1 Accounting Integrity Hardening (Workstream F):
-- Additive many-to-one General Ledger mapping for CompanyBankAccount.
-- Preserves all historical rows (ledgerId is nullable so existing unmapped bank accounts
-- remain intact until explicitly mapped in Company Settings).

SET lock_timeout = '3s';

ALTER TABLE "CompanyBankAccount"
  ADD COLUMN IF NOT EXISTS "ledgerId" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'CompanyBankAccount_ledgerId_fkey'
  ) THEN
    ALTER TABLE "CompanyBankAccount"
      ADD CONSTRAINT "CompanyBankAccount_ledgerId_fkey"
      FOREIGN KEY ("ledgerId")
      REFERENCES "AccountLedger"("id")
      ON DELETE RESTRICT
      ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "CompanyBankAccount_companyId_ledgerId_idx"
  ON "CompanyBankAccount"("companyId", "ledgerId");

RESET lock_timeout;
