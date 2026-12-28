-- Additive, backward-compatible migration for Company-scoped Branches and
-- nullable Multi-Branch Biometric metadata on Employee and BiometricTerminal.
-- Preserves all existing Employee, BiometricTerminal, Attendance, RawPunchLog,
-- Payroll, Accounting, and Notification data.

-- CreateEnum
CREATE TYPE "BiometricProtocolType" AS ENUM (
  'ZKTECO_TCP_4370',
  'ZKTECO_ADMS_HTTP',
  'ANVIZ_CROSSCHEX',
  'HIKVISION_ISAPI',
  'SUPREMA_BIOSTAR',
  'CUSTOM_BRIDGE_HTTPS'
);

-- CreateTable
CREATE TABLE "Branch" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "name" VARCHAR(128) NOT NULL,
    "city" VARCHAR(64),
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'UTC',
    "address" VARCHAR(255),
    "isHeadquarters" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "Branch_pkey" PRIMARY KEY ("id")
);

-- AlterTable (additive nullable column; preserves existing employees)
ALTER TABLE "Employee" ADD COLUMN "branchId" UUID;

-- AlterTable (additive nullable columns; preserves existing location and ESSL X2008 terminals)
ALTER TABLE "BiometricTerminal"
ADD COLUMN "branchId" UUID,
ADD COLUMN "manufacturer" VARCHAR(64),
ADD COLUMN "protocol" "BiometricProtocolType";

-- CreateIndex
CREATE INDEX "Branch_companyId_idx" ON "Branch"("companyId");

-- CreateIndex
CREATE INDEX "Branch_isActive_idx" ON "Branch"("isActive");

-- CreateIndex
CREATE UNIQUE INDEX "Branch_companyId_code_key" ON "Branch"("companyId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "Branch_companyId_name_key" ON "Branch"("companyId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Branch_id_companyId_key" ON "Branch"("id", "companyId");

-- CreateIndex
CREATE INDEX "Employee_branchId_idx" ON "Employee"("branchId");

-- CreateIndex
CREATE INDEX "BiometricTerminal_branchId_idx" ON "BiometricTerminal"("branchId");

-- AddForeignKey
ALTER TABLE "Branch" ADD CONSTRAINT "Branch_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey (composite tenant-scoped FK; NULL branchId permitted by MATCH SIMPLE)
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_branchId_companyId_fkey" FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey (composite tenant-scoped FK; NULL branchId permitted by MATCH SIMPLE)
ALTER TABLE "BiometricTerminal" ADD CONSTRAINT "BiometricTerminal_branchId_companyId_fkey" FOREIGN KEY ("branchId", "companyId") REFERENCES "Branch"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
