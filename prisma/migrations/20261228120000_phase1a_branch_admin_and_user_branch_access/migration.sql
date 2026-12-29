-- CoreERP Multi-Branch Phase 1A: BRANCH_ADMIN Role & UserBranchAccess Foundation
-- Strictly additive, idempotent, zero-downtime migration preserving all existing company data,
-- roles, employees, attendance, accounting, payroll, and biometric bridge configurations.

SET lock_timeout = '3s';

-- 1. Add BRANCH_ADMIN value to Role enum (non-destructive, preserves existing SUPER_ADMIN/ADMIN/VICE_ADMIN/EMPLOYEE)
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'BRANCH_ADMIN';

-- 2. Create UserBranchAccess join table for single-branch and multi-branch user assignments
CREATE TABLE IF NOT EXISTS "UserBranchAccess" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "UserBranchAccess_pkey" PRIMARY KEY ("id")
);

-- 3. Uniqueness & query performance indexes
CREATE UNIQUE INDEX IF NOT EXISTS "UserBranchAccess_companyId_userId_branchId_key"
    ON "UserBranchAccess"("companyId", "userId", "branchId");

CREATE INDEX IF NOT EXISTS "UserBranchAccess_companyId_idx"
    ON "UserBranchAccess"("companyId");

CREATE INDEX IF NOT EXISTS "UserBranchAccess_companyId_userId_idx"
    ON "UserBranchAccess"("companyId", "userId");

CREATE INDEX IF NOT EXISTS "UserBranchAccess_companyId_branchId_idx"
    ON "UserBranchAccess"("companyId", "branchId");

CREATE INDEX IF NOT EXISTS "UserBranchAccess_companyId_userId_isPrimary_idx"
    ON "UserBranchAccess"("companyId", "userId", "isPrimary");

-- Enforce at most ONE primary branch per user within the same company at the database level
CREATE UNIQUE INDEX IF NOT EXISTS "UserBranchAccess_companyId_userId_single_primary_key"
    ON "UserBranchAccess"("companyId", "userId")
    WHERE "isPrimary" = true;

-- 4. Tenant-isolated composite foreign keys with ON DELETE RESTRICT
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'UserBranchAccess_companyId_fkey'
    ) THEN
        ALTER TABLE "UserBranchAccess"
            ADD CONSTRAINT "UserBranchAccess_companyId_fkey"
            FOREIGN KEY ("companyId") REFERENCES "Company"("id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'UserBranchAccess_userId_companyId_fkey'
    ) THEN
        ALTER TABLE "UserBranchAccess"
            ADD CONSTRAINT "UserBranchAccess_userId_companyId_fkey"
            FOREIGN KEY ("userId", "companyId") REFERENCES "User"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'UserBranchAccess_branchId_companyId_fkey'
    ) THEN
        ALTER TABLE "UserBranchAccess"
            ADD CONSTRAINT "UserBranchAccess_branchId_companyId_fkey"
            FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

RESET lock_timeout;
