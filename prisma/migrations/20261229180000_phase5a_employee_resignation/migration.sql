-- AlterTable
ALTER TABLE "Employee" ADD COLUMN "resignationDate" DATE;
ALTER TABLE "Employee" ADD COLUMN "lastWorkingDate" DATE;
ALTER TABLE "Employee" ADD COLUMN "resignationReason" TEXT;
ALTER TABLE "Employee" ADD COLUMN "approvedById" UUID;
ALTER TABLE "Employee" ADD COLUMN "approvedAt" TIMESTAMPTZ(6);

-- AddForeignKey
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
