-- CoreERP Phase 5E-B2-A: Employee Advance Allocation Schema Foundation
-- Strictly additive, backward-compatible migration preserving all prior migration checksums,
-- AccountLedger @@unique([companyId, employeeId]), Employee.ledgerId 1-to-1 invariant,
-- and all existing PaymentVoucher, PaymentVoucherLine, JournalEntry, JournalLine,
-- and FinalSettlementAdvanceRecovery records.
-- No automatic attribution or backfill of pooled advance vouchers is performed.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ============================================================================
-- 1. CreateEnum: EmployeeAdvanceAllocationStatus
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'EmployeeAdvanceAllocationStatus') THEN
    CREATE TYPE "EmployeeAdvanceAllocationStatus" AS ENUM (
      'DRAFT',
      'APPROVED',
      'PARTIALLY_RECOVERED',
      'RECOVERED',
      'RELEASED',
      'VOIDED'
    );
  END IF;
END
$$;

-- ============================================================================
-- 2. Composite Tenant-Integrity Unique Indexes on Existing Parent Tables
--    (Additive only; id is already primary key so zero duplicate risk)
-- ============================================================================
CREATE UNIQUE INDEX "AccountLedger_id_companyId_key" ON "AccountLedger"("id", "companyId");
CREATE UNIQUE INDEX "PaymentVoucher_id_companyId_key" ON "PaymentVoucher"("id", "companyId");
CREATE UNIQUE INDEX "PaymentVoucherLine_id_companyId_key" ON "PaymentVoucherLine"("id", "companyId");

-- ============================================================================
-- 3. CreateTable: EmployeeAdvanceAllocation
-- ============================================================================
CREATE TABLE "EmployeeAdvanceAllocation" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "paymentVoucherId" UUID NOT NULL,
    "paymentVoucherLineId" UUID,
    "advanceLedgerId" UUID NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
    "allocatedAmount" DECIMAL(18,4) NOT NULL,
    "recoveredAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "remainingAmount" DECIMAL(18,4) NOT NULL,
    "status" "EmployeeAdvanceAllocationStatus" NOT NULL DEFAULT 'DRAFT',
    "notes" TEXT,
    "createdByUserId" UUID NOT NULL,
    "approvedByUserId" UUID,
    "approvedAt" TIMESTAMPTZ(6),
    "releasedByUserId" UUID,
    "releasedAt" TIMESTAMPTZ(6),
    "releaseReason" TEXT,
    "voidedByUserId" UUID,
    "voidedAt" TIMESTAMPTZ(6),
    "voidReason" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "EmployeeAdvanceAllocation_pkey" PRIMARY KEY ("id")
);

-- ============================================================================
-- 4. AlterTable: FinalSettlementAdvanceRecovery (optional advanceAllocationId link)
-- ============================================================================
ALTER TABLE "FinalSettlementAdvanceRecovery" ADD COLUMN "advanceAllocationId" UUID;

-- ============================================================================
-- 5. Standard Unique & Lookup Indexes
-- ============================================================================
CREATE UNIQUE INDEX "EmployeeAdvanceAllocation_id_companyId_key"
    ON "EmployeeAdvanceAllocation"("id", "companyId");

CREATE INDEX "EmployeeAdvanceAllocation_companyId_idx"
    ON "EmployeeAdvanceAllocation"("companyId");

CREATE INDEX "EmployeeAdvanceAllocation_companyId_employeeId_status_idx"
    ON "EmployeeAdvanceAllocation"("companyId", "employeeId", "status");

CREATE INDEX "EmployeeAdvanceAllocation_companyId_paymentVoucherId_status_idx"
    ON "EmployeeAdvanceAllocation"("companyId", "paymentVoucherId", "status");

CREATE INDEX "EmployeeAdvanceAllocation_companyId_paymentVoucherLineId_st_idx"
    ON "EmployeeAdvanceAllocation"("companyId", "paymentVoucherLineId", "status");

CREATE INDEX "EmployeeAdvanceAllocation_companyId_advanceLedgerId_idx"
    ON "EmployeeAdvanceAllocation"("companyId", "advanceLedgerId");

CREATE INDEX "FinalSettlementAdvanceRecovery_advanceAllocationId_idx"
    ON "FinalSettlementAdvanceRecovery"("advanceAllocationId");

-- ============================================================================
-- 6. SQL-Only Partial Unique Indexes (Prevent duplicate active attributions)
--    Active capacity-consuming statuses: DRAFT, APPROVED, PARTIALLY_RECOVERED, RECOVERED
-- ============================================================================
CREATE UNIQUE INDEX "EmployeeAdvanceAllocation_active_header_key"
    ON "EmployeeAdvanceAllocation"("companyId", "employeeId", "paymentVoucherId")
    WHERE "paymentVoucherLineId" IS NULL
      AND "status" IN ('DRAFT', 'APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED');

CREATE UNIQUE INDEX "EmployeeAdvanceAllocation_active_line_key"
    ON "EmployeeAdvanceAllocation"("companyId", "employeeId", "paymentVoucherId", "paymentVoucherLineId")
    WHERE "paymentVoucherLineId" IS NOT NULL
      AND "status" IN ('DRAFT', 'APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED');

-- ============================================================================
-- 7. Foreign Keys (Tenant-safe composite FKs + ON DELETE RESTRICT)
-- ============================================================================
ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_employeeId_companyId_fkey"
    FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_paymentVoucherId_companyId_fkey"
    FOREIGN KEY ("paymentVoucherId", "companyId") REFERENCES "PaymentVoucher"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- Note: Same-voucher line ownership (paymentVoucherLine.paymentVoucherId = paymentVoucherId)
-- is not enforced by a composite FK here; Phase 5E-B2-B MUST enforce it strictly in both
-- EmployeeAdvanceAllocationService and restore-validator.service.ts.
ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_paymentVoucherLineId_companyId_fkey"
    FOREIGN KEY ("paymentVoucherLineId", "companyId") REFERENCES "PaymentVoucherLine"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_advanceLedgerId_companyId_fkey"
    FOREIGN KEY ("advanceLedgerId", "companyId") REFERENCES "AccountLedger"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_createdByUserId_companyId_fkey"
    FOREIGN KEY ("createdByUserId", "companyId") REFERENCES "User"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_approvedByUserId_companyId_fkey"
    FOREIGN KEY ("approvedByUserId", "companyId") REFERENCES "User"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_releasedByUserId_companyId_fkey"
    FOREIGN KEY ("releasedByUserId", "companyId") REFERENCES "User"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_voidedByUserId_companyId_fkey"
    FOREIGN KEY ("voidedByUserId", "companyId") REFERENCES "User"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FinalSettlementAdvanceRecovery"
    ADD CONSTRAINT "FinalSettlementAdvanceRecovery_advanceAllocationId_company_fkey"
    FOREIGN KEY ("advanceAllocationId", "companyId") REFERENCES "EmployeeAdvanceAllocation"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================================
-- 8. SQL-Only CHECK Constraints (Amounts, Remaining Math, Four-Eyes, Status)
-- ============================================================================
ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_amounts_chk"
    CHECK (
        "allocatedAmount" > 0
        AND "recoveredAmount" >= 0
        AND "recoveredAmount" <= "allocatedAmount"
    );

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_remaining_math_chk"
    CHECK (
        "remainingAmount" = "allocatedAmount" - "recoveredAmount"
        AND "remainingAmount" >= 0
    );

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_four_eyes_chk"
    CHECK (
        "approvedByUserId" IS NULL
        OR "createdByUserId" <> "approvedByUserId"
    );

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_approved_actor_chk"
    CHECK (
        "status" NOT IN ('APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED')
        OR ("approvedByUserId" IS NOT NULL AND "approvedAt" IS NOT NULL)
    );

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_recovered_state_chk"
    CHECK (
        ("status" = 'RECOVERED' AND "recoveredAmount" = "allocatedAmount" AND "remainingAmount" = 0)
        OR ("status" = 'PARTIALLY_RECOVERED' AND "recoveredAmount" > 0 AND "recoveredAmount" < "allocatedAmount")
        OR ("status" IN ('DRAFT', 'APPROVED', 'RELEASED', 'VOIDED') AND "recoveredAmount" = 0)
    );

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_released_actor_chk"
    CHECK (
        "status" <> 'RELEASED'
        OR (
            "releasedByUserId" IS NOT NULL
            AND "releasedAt" IS NOT NULL
            AND "releaseReason" IS NOT NULL
            AND length(btrim("releaseReason")) > 0
        )
    );

ALTER TABLE "EmployeeAdvanceAllocation"
    ADD CONSTRAINT "EmployeeAdvanceAllocation_voided_actor_chk"
    CHECK (
        "status" <> 'VOIDED'
        OR (
            "voidedAt" IS NOT NULL
            AND "voidReason" IS NOT NULL
            AND length(btrim("voidReason")) > 0
        )
    );

RESET statement_timeout;
RESET lock_timeout;
