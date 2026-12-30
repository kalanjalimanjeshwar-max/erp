-- CoreERP Phase 5B: Rehire Policy Enforcement & Self-Referential Employment Lineage
-- Strictly additive, backward-compatible migration preserving all 35 prior migration checksums
-- and all existing employee, payroll, attendance, leave, ledger, and audit history.

SET lock_timeout = '3s';

-- AlterTable: Add nullable Phase 5B rehire lineage and approval columns
ALTER TABLE "Employee" ADD COLUMN "previousEmployeeId" UUID;
ALTER TABLE "Employee" ADD COLUMN "rehireReason" TEXT;
ALTER TABLE "Employee" ADD COLUMN "rehireApprovedById" UUID;
ALTER TABLE "Employee" ADD COLUMN "rehireApprovedAt" TIMESTAMPTZ(6);

-- CreateIndex: Lookup index for rehire lineage traversal within a company
CREATE INDEX "Employee_companyId_previousEmployeeId_idx"
    ON "Employee"("companyId", "previousEmployeeId");

-- CreateIndex: Partial unique index guaranteeing at most one immediate successor per previous employment
-- while allowing multi-rehire chains (E1 -> E2 -> E3) and unlimited non-rehire rows (previousEmployeeId IS NULL)
CREATE UNIQUE INDEX "Employee_companyId_previousEmployeeId_not_null_key"
    ON "Employee"("companyId", "previousEmployeeId")
    WHERE "previousEmployeeId" IS NOT NULL;

-- AddForeignKey: Tenant-safe composite self-referential FK (ON DELETE RESTRICT preserves historical chain)
ALTER TABLE "Employee"
    ADD CONSTRAINT "Employee_previousEmployeeId_companyId_fkey"
    FOREIGN KEY ("previousEmployeeId", "companyId")
    REFERENCES "Employee"("id", "companyId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey: Audit actor who approved the rehire
ALTER TABLE "Employee"
    ADD CONSTRAINT "Employee_rehireApprovedById_fkey"
    FOREIGN KEY ("rehireApprovedById")
    REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

-- AddCheckConstraint: Prevent direct self-reference (an Employee cannot reference itself as previousEmployeeId)
ALTER TABLE "Employee"
    ADD CONSTRAINT "Employee_previousEmployeeId_not_self_chk"
    CHECK ("previousEmployeeId" IS NULL OR "previousEmployeeId" <> "id");

-- AddCheckConstraint: Rehire metadata consistency
ALTER TABLE "Employee"
    ADD CONSTRAINT "Employee_rehire_metadata_consistency_chk"
    CHECK (
        ("previousEmployeeId" IS NULL AND "rehireApprovedById" IS NULL AND "rehireApprovedAt" IS NULL AND "rehireReason" IS NULL)
        OR
        ("previousEmployeeId" IS NOT NULL AND "rehireApprovedAt" IS NOT NULL)
    );

RESET lock_timeout;
