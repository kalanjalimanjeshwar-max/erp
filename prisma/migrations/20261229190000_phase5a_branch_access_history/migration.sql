-- AlterTable
ALTER TABLE "UserBranchAccess" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;

-- Drop old unique constraint if exists and create partial unique indexes for active assignments
DROP INDEX IF EXISTS "UserBranchAccess_companyId_userId_branchId_key";
CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_branchId_active_key" ON "UserBranchAccess"("companyId", "userId", "branchId") WHERE "isActive" = true;

-- Update primary assignment partial unique index to require isActive = true
DROP INDEX IF EXISTS "UserBranchAccess_companyId_userId_single_primary_key";
CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_single_primary_key" ON "UserBranchAccess"("companyId", "userId") WHERE "isPrimary" = true AND "isActive" = true;
