-- CoreERP Phase 5E-A: Final Settlement (Full & Final / F&F) Schema Foundation
-- Strictly additive, backward-compatible migration preserving all prior migration checksums,
-- CustomerReceipt.customerId NOT NULL, AccountLedger @@unique([companyId, employeeId]),
-- and all existing payroll, payslip, receipt, payment voucher, journal, and ledger history.

SET lock_timeout = '3s';

-- ============================================================================
-- 1. CreateTable: FinalSettlement
-- ============================================================================
CREATE TABLE "FinalSettlement" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "branchId" UUID,
    "settlementNumber" VARCHAR(64) NOT NULL,
    "employeeId" UUID NOT NULL,
    "status" "FinalSettlementStatus" NOT NULL DEFAULT 'DRAFT',
    "outcome" "FinalSettlementOutcome" NOT NULL DEFAULT 'ZERO',
    "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
    "periodStartDate" DATE NOT NULL,
    "lastWorkingDate" DATE NOT NULL,
    "settlementDate" DATE NOT NULL,
    "postingDate" DATE,
    "fiscalPeriodId" UUID,
    "employeePayableLedgerId" UUID,
    "recoverableLedgerId" UUID,
    "grossEarnings" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "totalDeductions" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "advanceRecoveryTotal" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "netSettlementAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "netPayableAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "settledPaidAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "recoverableInitialAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "recoverableCollectedAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "recoverableWrittenOffAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "recoverableRemainingAmount" DECIMAL(18,4) NOT NULL DEFAULT 0.0000,
    "leaveEncashmentEnabled" BOOLEAN NOT NULL DEFAULT false,
    "noticePayEnabled" BOOLEAN NOT NULL DEFAULT false,
    "noticeRecoveryEnabled" BOOLEAN NOT NULL DEFAULT false,
    "gratuityEnabled" BOOLEAN NOT NULL DEFAULT false,
    "calculationSnapshot" JSONB,
    "idempotencyKey" VARCHAR(64),
    "notes" TEXT,
    "journalEntryId" UUID,
    "reversalJournalEntryId" UUID,
    "createdByUserId" UUID NOT NULL,
    "calculatedByUserId" UUID,
    "calculatedAt" TIMESTAMPTZ(6),
    "accountsApprovedByUserId" UUID,
    "accountsApprovedAt" TIMESTAMPTZ(6),
    "accountsApprovalNotes" TEXT,
    "postedByUserId" UUID,
    "postedAt" TIMESTAMPTZ(6),
    "settledAt" TIMESTAMPTZ(6),
    "cancelledByUserId" UUID,
    "cancelledAt" TIMESTAMPTZ(6),
    "cancellationReason" TEXT,
    "reversedByUserId" UUID,
    "reversedAt" TIMESTAMPTZ(6),
    "reversalReason" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "FinalSettlement_pkey" PRIMARY KEY ("id")
);

-- ============================================================================
-- 2. CreateTable: FinalSettlementLine
-- ============================================================================
CREATE TABLE "FinalSettlementLine" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "finalSettlementId" UUID NOT NULL,
    "lineNumber" INTEGER NOT NULL,
    "lineType" "FinalSettlementLineType" NOT NULL,
    "description" VARCHAR(255) NOT NULL,
    "ledgerId" UUID,
    "isDeduction" BOOLEAN NOT NULL DEFAULT false,
    "amount" DECIMAL(18,4) NOT NULL,
    "sourceEntityType" VARCHAR(64),
    "sourceEntityId" UUID,
    "metadata" JSONB,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinalSettlementLine_pkey" PRIMARY KEY ("id")
);

-- ============================================================================
-- 3. CreateTable: FinalSettlementAdvanceRecovery
-- ============================================================================
CREATE TABLE "FinalSettlementAdvanceRecovery" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "finalSettlementId" UUID NOT NULL,
    "paymentVoucherId" UUID NOT NULL,
    "advanceLedgerId" UUID NOT NULL,
    "voucherAmountSnapshot" DECIMAL(18,4) NOT NULL,
    "recoveryAmount" DECIMAL(18,4) NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinalSettlementAdvanceRecovery_pkey" PRIMARY KEY ("id")
);

-- ============================================================================
-- 4. CreateTable: FinalSettlementWriteOff
-- ============================================================================
CREATE TABLE "FinalSettlementWriteOff" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "finalSettlementId" UUID NOT NULL,
    "writeOffNumber" VARCHAR(64) NOT NULL,
    "amount" DECIMAL(18,4) NOT NULL,
    "writeOffDate" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "expenseLedgerId" UUID NOT NULL,
    "recoverableLedgerId" UUID NOT NULL,
    "status" "FinalSettlementWriteOffStatus" NOT NULL DEFAULT 'PENDING',
    "journalEntryId" UUID,
    "reversalJournalEntryId" UUID,
    "idempotencyKey" VARCHAR(64),
    "requestedByUserId" UUID NOT NULL,
    "requestedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedByUserId" UUID,
    "approvedAt" TIMESTAMPTZ(6),
    "approvalNotes" TEXT,
    "rejectedByUserId" UUID,
    "rejectedAt" TIMESTAMPTZ(6),
    "rejectionReason" TEXT,
    "reversedByUserId" UUID,
    "reversedAt" TIMESTAMPTZ(6),
    "reversalReason" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "FinalSettlementWriteOff_pkey" PRIMARY KEY ("id")
);

-- ============================================================================
-- 5. CreateTable: EmployeeRecoveryReceipt (separate from CustomerReceipt)
-- ============================================================================
CREATE TABLE "EmployeeRecoveryReceipt" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "branchId" UUID,
    "receiptNumber" VARCHAR(64) NOT NULL,
    "receiptDate" DATE NOT NULL,
    "employeeId" UUID NOT NULL,
    "finalSettlementId" UUID NOT NULL,
    "amount" DECIMAL(18,4) NOT NULL,
    "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER',
    "referenceNumber" VARCHAR(128),
    "receivingLedgerId" UUID NOT NULL,
    "recoverableLedgerId" UUID NOT NULL,
    "journalEntryId" UUID,
    "reversalJournalEntryId" UUID,
    "status" "ReceiptStatus" NOT NULL DEFAULT 'POSTED',
    "idempotencyKey" VARCHAR(64),
    "notes" TEXT,
    "createdByUserId" UUID NOT NULL,
    "voidedByUserId" UUID,
    "voidedAt" TIMESTAMPTZ(6),
    "voidReason" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "EmployeeRecoveryReceipt_pkey" PRIMARY KEY ("id")
);

-- ============================================================================
-- 6. AlterTable: PaymentVoucher (optional finalSettlementId link)
-- ============================================================================
ALTER TABLE "PaymentVoucher" ADD COLUMN "finalSettlementId" UUID;

-- ============================================================================
-- 7. Standard Unique & Non-Unique Indexes
-- ============================================================================
-- FinalSettlement
CREATE UNIQUE INDEX "FinalSettlement_companyId_settlementNumber_key" ON "FinalSettlement"("companyId", "settlementNumber");
CREATE UNIQUE INDEX "FinalSettlement_companyId_idempotencyKey_key" ON "FinalSettlement"("companyId", "idempotencyKey");
CREATE UNIQUE INDEX "FinalSettlement_id_companyId_key" ON "FinalSettlement"("id", "companyId");
CREATE INDEX "FinalSettlement_companyId_idx" ON "FinalSettlement"("companyId");
CREATE INDEX "FinalSettlement_companyId_status_idx" ON "FinalSettlement"("companyId", "status");
CREATE INDEX "FinalSettlement_companyId_employeeId_idx" ON "FinalSettlement"("companyId", "employeeId");
CREATE INDEX "FinalSettlement_companyId_lastWorkingDate_idx" ON "FinalSettlement"("companyId", "lastWorkingDate");
CREATE INDEX "FinalSettlement_companyId_branchId_settlementDate_idx" ON "FinalSettlement"("companyId", "branchId", "settlementDate");
CREATE INDEX "FinalSettlement_fiscalPeriodId_idx" ON "FinalSettlement"("fiscalPeriodId");
CREATE INDEX "FinalSettlement_journalEntryId_idx" ON "FinalSettlement"("journalEntryId");
CREATE INDEX "FinalSettlement_reversalJournalEntryId_idx" ON "FinalSettlement"("reversalJournalEntryId");

-- FinalSettlementLine
CREATE UNIQUE INDEX "FinalSettlementLine_finalSettlementId_lineNumber_key" ON "FinalSettlementLine"("finalSettlementId", "lineNumber");
CREATE INDEX "FinalSettlementLine_companyId_idx" ON "FinalSettlementLine"("companyId");
CREATE INDEX "FinalSettlementLine_finalSettlementId_idx" ON "FinalSettlementLine"("finalSettlementId");
CREATE INDEX "FinalSettlementLine_ledgerId_idx" ON "FinalSettlementLine"("ledgerId");
CREATE INDEX "FinalSettlementLine_companyId_lineType_idx" ON "FinalSettlementLine"("companyId", "lineType");

-- FinalSettlementAdvanceRecovery
CREATE UNIQUE INDEX "FinalSettlementAdvanceRecovery_finalSettlementId_paymentVou_key" ON "FinalSettlementAdvanceRecovery"("finalSettlementId", "paymentVoucherId");
CREATE INDEX "FinalSettlementAdvanceRecovery_companyId_idx" ON "FinalSettlementAdvanceRecovery"("companyId");
CREATE INDEX "FinalSettlementAdvanceRecovery_finalSettlementId_idx" ON "FinalSettlementAdvanceRecovery"("finalSettlementId");
CREATE INDEX "FinalSettlementAdvanceRecovery_paymentVoucherId_idx" ON "FinalSettlementAdvanceRecovery"("paymentVoucherId");
CREATE INDEX "FinalSettlementAdvanceRecovery_advanceLedgerId_idx" ON "FinalSettlementAdvanceRecovery"("advanceLedgerId");

-- FinalSettlementWriteOff
CREATE UNIQUE INDEX "FinalSettlementWriteOff_companyId_writeOffNumber_key" ON "FinalSettlementWriteOff"("companyId", "writeOffNumber");
CREATE UNIQUE INDEX "FinalSettlementWriteOff_companyId_idempotencyKey_key" ON "FinalSettlementWriteOff"("companyId", "idempotencyKey");
CREATE INDEX "FinalSettlementWriteOff_companyId_idx" ON "FinalSettlementWriteOff"("companyId");
CREATE INDEX "FinalSettlementWriteOff_companyId_status_idx" ON "FinalSettlementWriteOff"("companyId", "status");
CREATE INDEX "FinalSettlementWriteOff_finalSettlementId_idx" ON "FinalSettlementWriteOff"("finalSettlementId");
CREATE INDEX "FinalSettlementWriteOff_journalEntryId_idx" ON "FinalSettlementWriteOff"("journalEntryId");
CREATE INDEX "FinalSettlementWriteOff_reversalJournalEntryId_idx" ON "FinalSettlementWriteOff"("reversalJournalEntryId");

-- EmployeeRecoveryReceipt
CREATE UNIQUE INDEX "EmployeeRecoveryReceipt_companyId_receiptNumber_key" ON "EmployeeRecoveryReceipt"("companyId", "receiptNumber");
CREATE UNIQUE INDEX "EmployeeRecoveryReceipt_companyId_idempotencyKey_key" ON "EmployeeRecoveryReceipt"("companyId", "idempotencyKey");
CREATE INDEX "EmployeeRecoveryReceipt_companyId_idx" ON "EmployeeRecoveryReceipt"("companyId");
CREATE INDEX "EmployeeRecoveryReceipt_branchId_idx" ON "EmployeeRecoveryReceipt"("branchId");
CREATE INDEX "EmployeeRecoveryReceipt_companyId_branchId_receiptDate_idx" ON "EmployeeRecoveryReceipt"("companyId", "branchId", "receiptDate");
CREATE INDEX "EmployeeRecoveryReceipt_companyId_employeeId_idx" ON "EmployeeRecoveryReceipt"("companyId", "employeeId");
CREATE INDEX "EmployeeRecoveryReceipt_finalSettlementId_idx" ON "EmployeeRecoveryReceipt"("finalSettlementId");
CREATE INDEX "EmployeeRecoveryReceipt_status_idx" ON "EmployeeRecoveryReceipt"("status");
CREATE INDEX "EmployeeRecoveryReceipt_journalEntryId_idx" ON "EmployeeRecoveryReceipt"("journalEntryId");
CREATE INDEX "EmployeeRecoveryReceipt_reversalJournalEntryId_idx" ON "EmployeeRecoveryReceipt"("reversalJournalEntryId");

-- PaymentVoucher
CREATE INDEX "PaymentVoucher_companyId_finalSettlementId_idx" ON "PaymentVoucher"("companyId", "finalSettlementId");

-- ============================================================================
-- 8. SQL-Only Partial Unique Indexes (One active F&F per Employee + unique journal refs)
-- ============================================================================
CREATE UNIQUE INDEX "FinalSettlement_companyId_employeeId_active_key"
    ON "FinalSettlement"("companyId", "employeeId")
    WHERE "status" NOT IN ('CANCELLED', 'REVERSED');

CREATE UNIQUE INDEX "FinalSettlement_journalEntryId_unique_not_null"
    ON "FinalSettlement"("journalEntryId")
    WHERE "journalEntryId" IS NOT NULL;

CREATE UNIQUE INDEX "FinalSettlement_reversalJournalEntryId_unique_not_null"
    ON "FinalSettlement"("reversalJournalEntryId")
    WHERE "reversalJournalEntryId" IS NOT NULL;

CREATE UNIQUE INDEX "FinalSettlementWriteOff_journalEntryId_unique_not_null"
    ON "FinalSettlementWriteOff"("journalEntryId")
    WHERE "journalEntryId" IS NOT NULL;

CREATE UNIQUE INDEX "FinalSettlementWriteOff_reversalJournalEntryId_unique_not_null"
    ON "FinalSettlementWriteOff"("reversalJournalEntryId")
    WHERE "reversalJournalEntryId" IS NOT NULL;

CREATE UNIQUE INDEX "EmployeeRecoveryReceipt_journalEntryId_unique_not_null"
    ON "EmployeeRecoveryReceipt"("journalEntryId")
    WHERE "journalEntryId" IS NOT NULL;

CREATE UNIQUE INDEX "EmployeeRecoveryReceipt_reversalJournalEntryId_unique_not_null"
    ON "EmployeeRecoveryReceipt"("reversalJournalEntryId")
    WHERE "reversalJournalEntryId" IS NOT NULL;

-- ============================================================================
-- 9. Foreign Keys (Tenant-safe composite FKs + ON DELETE RESTRICT)
-- ============================================================================
-- FinalSettlement
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_branchId_companyId_fkey" FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_fiscalPeriodId_fkey" FOREIGN KEY ("fiscalPeriodId") REFERENCES "FiscalPeriod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_employeePayableLedgerId_fkey" FOREIGN KEY ("employeePayableLedgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_recoverableLedgerId_fkey" FOREIGN KEY ("recoverableLedgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_reversalJournalEntryId_fkey" FOREIGN KEY ("reversalJournalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_createdByUserId_companyId_fkey" FOREIGN KEY ("createdByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_calculatedByUserId_companyId_fkey" FOREIGN KEY ("calculatedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_accountsApprovedByUserId_companyId_fkey" FOREIGN KEY ("accountsApprovedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_postedByUserId_companyId_fkey" FOREIGN KEY ("postedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_cancelledByUserId_companyId_fkey" FOREIGN KEY ("cancelledByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlement" ADD CONSTRAINT "FinalSettlement_reversedByUserId_companyId_fkey" FOREIGN KEY ("reversedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- FinalSettlementLine
ALTER TABLE "FinalSettlementLine" ADD CONSTRAINT "FinalSettlementLine_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementLine" ADD CONSTRAINT "FinalSettlementLine_finalSettlementId_companyId_fkey" FOREIGN KEY ("finalSettlementId", "companyId") REFERENCES "FinalSettlement"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementLine" ADD CONSTRAINT "FinalSettlementLine_ledgerId_fkey" FOREIGN KEY ("ledgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- FinalSettlementAdvanceRecovery
ALTER TABLE "FinalSettlementAdvanceRecovery" ADD CONSTRAINT "FinalSettlementAdvanceRecovery_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementAdvanceRecovery" ADD CONSTRAINT "FinalSettlementAdvanceRecovery_finalSettlementId_companyId_fkey" FOREIGN KEY ("finalSettlementId", "companyId") REFERENCES "FinalSettlement"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementAdvanceRecovery" ADD CONSTRAINT "FinalSettlementAdvanceRecovery_paymentVoucherId_fkey" FOREIGN KEY ("paymentVoucherId") REFERENCES "PaymentVoucher"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementAdvanceRecovery" ADD CONSTRAINT "FinalSettlementAdvanceRecovery_advanceLedgerId_fkey" FOREIGN KEY ("advanceLedgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- FinalSettlementWriteOff
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_finalSettlementId_companyId_fkey" FOREIGN KEY ("finalSettlementId", "companyId") REFERENCES "FinalSettlement"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_expenseLedgerId_fkey" FOREIGN KEY ("expenseLedgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_recoverableLedgerId_fkey" FOREIGN KEY ("recoverableLedgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_reversalJournalEntryId_fkey" FOREIGN KEY ("reversalJournalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_requestedByUserId_companyId_fkey" FOREIGN KEY ("requestedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_approvedByUserId_companyId_fkey" FOREIGN KEY ("approvedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_rejectedByUserId_companyId_fkey" FOREIGN KEY ("rejectedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FinalSettlementWriteOff" ADD CONSTRAINT "FinalSettlementWriteOff_reversedByUserId_companyId_fkey" FOREIGN KEY ("reversedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- EmployeeRecoveryReceipt
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_branchId_companyId_fkey" FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_finalSettlementId_companyId_fkey" FOREIGN KEY ("finalSettlementId", "companyId") REFERENCES "FinalSettlement"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_receivingLedgerId_fkey" FOREIGN KEY ("receivingLedgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_recoverableLedgerId_fkey" FOREIGN KEY ("recoverableLedgerId") REFERENCES "AccountLedger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_reversalJournalEntryId_fkey" FOREIGN KEY ("reversalJournalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_createdByUserId_companyId_fkey" FOREIGN KEY ("createdByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeRecoveryReceipt" ADD CONSTRAINT "EmployeeRecoveryReceipt_voidedByUserId_companyId_fkey" FOREIGN KEY ("voidedByUserId", "companyId") REFERENCES "User"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PaymentVoucher -> FinalSettlement (nullable composite FK; NULL for non-F&F vouchers)
ALTER TABLE "PaymentVoucher" ADD CONSTRAINT "PaymentVoucher_finalSettlementId_companyId_fkey" FOREIGN KEY ("finalSettlementId", "companyId") REFERENCES "FinalSettlement"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================================
-- 10. SQL-Only CHECK Constraints (Math Parity, Non-Negative Bounds, Four-Eyes SoD)
-- ============================================================================
-- FinalSettlement
ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_dates_chk"
    CHECK ("lastWorkingDate" >= "periodStartDate");

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_totals_nonneg_chk"
    CHECK (
        "grossEarnings" >= 0
        AND "totalDeductions" >= 0
        AND "advanceRecoveryTotal" >= 0
        AND "netPayableAmount" >= 0
        AND "settledPaidAmount" >= 0
        AND "recoverableInitialAmount" >= 0
        AND "recoverableCollectedAmount" >= 0
        AND "recoverableWrittenOffAmount" >= 0
        AND "recoverableRemainingAmount" >= 0
    );

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_net_math_chk"
    CHECK ("netSettlementAmount" = "grossEarnings" - "totalDeductions" - "advanceRecoveryTotal");

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_outcome_consistency_chk"
    CHECK (
        ("outcome" = 'PAYABLE' AND "netSettlementAmount" > 0 AND "netPayableAmount" = "netSettlementAmount" AND "recoverableInitialAmount" = 0)
        OR
        ("outcome" = 'ZERO' AND "netSettlementAmount" = 0 AND "netPayableAmount" = 0 AND "recoverableInitialAmount" = 0)
        OR
        ("outcome" = 'RECOVERABLE' AND "netSettlementAmount" < 0 AND "netPayableAmount" = 0 AND "recoverableInitialAmount" = -"netSettlementAmount")
    );

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_settled_paid_bounds_chk"
    CHECK ("settledPaidAmount" <= "netPayableAmount");

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_recoverable_math_chk"
    CHECK ("recoverableRemainingAmount" = "recoverableInitialAmount" - "recoverableCollectedAmount" - "recoverableWrittenOffAmount");

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_four_eyes_post_chk"
    CHECK ("accountsApprovedByUserId" IS NULL OR "postedByUserId" IS NULL OR "accountsApprovedByUserId" <> "postedByUserId");

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_posted_actor_chk"
    CHECK ("status" NOT IN ('POSTED', 'SETTLED', 'REVERSED') OR ("accountsApprovedByUserId" IS NOT NULL AND "postedByUserId" IS NOT NULL));

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_posted_journal_chk"
    CHECK ("status" NOT IN ('POSTED', 'SETTLED', 'REVERSED') OR "journalEntryId" IS NOT NULL);

ALTER TABLE "FinalSettlement"
    ADD CONSTRAINT "FinalSettlement_reversed_journal_chk"
    CHECK ("status" <> 'REVERSED' OR "reversalJournalEntryId" IS NOT NULL);

-- FinalSettlementLine
ALTER TABLE "FinalSettlementLine"
    ADD CONSTRAINT "FinalSettlementLine_lineNumber_pos_chk"
    CHECK ("lineNumber" >= 1);

ALTER TABLE "FinalSettlementLine"
    ADD CONSTRAINT "FinalSettlementLine_amount_positive_chk"
    CHECK ("amount" > 0);

-- FinalSettlementAdvanceRecovery
ALTER TABLE "FinalSettlementAdvanceRecovery"
    ADD CONSTRAINT "FinalSettlementAdvanceRecovery_voucher_amount_pos_chk"
    CHECK ("voucherAmountSnapshot" > 0);

ALTER TABLE "FinalSettlementAdvanceRecovery"
    ADD CONSTRAINT "FinalSettlementAdvanceRecovery_amount_bounds_chk"
    CHECK ("recoveryAmount" > 0 AND "recoveryAmount" <= "voucherAmountSnapshot");

-- FinalSettlementWriteOff
ALTER TABLE "FinalSettlementWriteOff"
    ADD CONSTRAINT "FinalSettlementWriteOff_amount_positive_chk"
    CHECK ("amount" > 0);

ALTER TABLE "FinalSettlementWriteOff"
    ADD CONSTRAINT "FinalSettlementWriteOff_four_eyes_chk"
    CHECK ("approvedByUserId" IS NULL OR "requestedByUserId" <> "approvedByUserId");

ALTER TABLE "FinalSettlementWriteOff"
    ADD CONSTRAINT "FinalSettlementWriteOff_approved_actor_chk"
    CHECK ("status" NOT IN ('APPROVED', 'REVERSED') OR "approvedByUserId" IS NOT NULL);

ALTER TABLE "FinalSettlementWriteOff"
    ADD CONSTRAINT "FinalSettlementWriteOff_approved_journal_chk"
    CHECK ("status" NOT IN ('APPROVED', 'REVERSED') OR "journalEntryId" IS NOT NULL);

ALTER TABLE "FinalSettlementWriteOff"
    ADD CONSTRAINT "FinalSettlementWriteOff_reversed_journal_chk"
    CHECK ("status" <> 'REVERSED' OR "reversalJournalEntryId" IS NOT NULL);

-- EmployeeRecoveryReceipt
ALTER TABLE "EmployeeRecoveryReceipt"
    ADD CONSTRAINT "EmployeeRecoveryReceipt_amount_positive_chk"
    CHECK ("amount" > 0);

ALTER TABLE "EmployeeRecoveryReceipt"
    ADD CONSTRAINT "EmployeeRecoveryReceipt_posted_journal_chk"
    CHECK ("status" <> 'POSTED' OR "journalEntryId" IS NOT NULL);

ALTER TABLE "EmployeeRecoveryReceipt"
    ADD CONSTRAINT "EmployeeRecoveryReceipt_void_journal_chk"
    CHECK ("status" <> 'VOID' OR "reversalJournalEntryId" IS NOT NULL);

RESET lock_timeout;
