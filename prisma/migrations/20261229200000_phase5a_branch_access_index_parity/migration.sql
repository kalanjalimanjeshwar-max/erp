-- CoreERP Phase 5A Hardening: Align UserBranchAccess composite active index with Prisma schema
-- Strictly additive, idempotent migration preserving all prior migration checksums and historical data.

SET lock_timeout = '3s';

CREATE INDEX IF NOT EXISTS "UserBranchAccess_companyId_userId_branchId_isActive_idx"
    ON "UserBranchAccess"("companyId", "userId", "branchId", "isActive");

RESET lock_timeout;
