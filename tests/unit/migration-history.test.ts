import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('Database Migration History & Integrity Tests', () => {
  const migrationsDir = path.resolve(import.meta.dirname, '../../prisma/migrations');

  it('should maintain migration_lock.toml targeting postgresql', () => {
    const lockPath = path.join(migrationsDir, 'migration_lock.toml');
    expect(fs.existsSync(lockPath)).toBe(true);

    const lockContent = fs.readFileSync(lockPath, 'utf-8');
    expect(lockContent).toContain('provider = "postgresql"');
  });

  it('should preserve existing initial migration (20261011000000_init)', () => {
    const initMigrationSql = path.join(migrationsDir, '20261011000000_init', 'migration.sql');
    expect(fs.existsSync(initMigrationSql)).toBe(true);

    const content = fs.readFileSync(initMigrationSql, 'utf-8');
    expect(content).toContain('CREATE TABLE "Company"');
    expect(content).toContain('CREATE TABLE "User"');
  });

  it('should include version-controlled Phase 2 migration (20261011120000_core_tenant_foundation)', () => {
    const phase2MigrationSql = path.join(
      migrationsDir,
      '20261011120000_core_tenant_foundation',
      'migration.sql'
    );
    expect(fs.existsSync(phase2MigrationSql)).toBe(true);

    const content = fs.readFileSync(phase2MigrationSql, 'utf-8');
    // Verifies non-destructive DDL
    expect(content).toContain('ALTER TYPE "Role" ADD VALUE IF NOT EXISTS \'VICE_ADMIN\'');
    expect(content).toContain('ALTER TYPE "Role" ADD VALUE IF NOT EXISTS \'EMPLOYEE\'');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "CurrencyConfig"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "FiscalPeriod"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "CompanySetting"');
    expect(content).toContain('ALTER TABLE "AuditLog" ADD COLUMN IF NOT EXISTS "correlationId"');
  });

  it('should include version-controlled Phase 3 migration (20261011180000_auth_rbac_company_admin)', () => {
    const phase3MigrationSql = path.join(
      migrationsDir,
      '20261011180000_auth_rbac_company_admin',
      'migration.sql'
    );
    expect(fs.existsSync(phase3MigrationSql)).toBe(true);

    const content = fs.readFileSync(phase3MigrationSql, 'utf-8');
    expect(content).toContain('ALTER TABLE "User" ALTER COLUMN "role" SET DEFAULT \'EMPLOYEE\'');
    expect(content).toContain('ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "address"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "RolePermission"');
    expect(content).toContain('RolePermission_companyId_role_module_action_key');
  });

  it('should include version-controlled Phase 4 migration (20261012000000_core_accounting_engine)', () => {
    const phase4MigrationSql = path.join(
      migrationsDir,
      '20261012000000_core_accounting_engine',
      'migration.sql'
    );
    expect(fs.existsSync(phase4MigrationSql)).toBe(true);

    const content = fs.readFileSync(phase4MigrationSql, 'utf-8');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "AccountGroup"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "AccountLedger"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "JournalEntry"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "JournalLine"');
    expect(content).toContain('AccountGroup_companyId_code_key');
    expect(content).toContain('AccountLedger_companyId_name_key');
  });

  it('should include version-controlled Phase 5 migration (20261012120000_quotations_billing_receipts)', () => {
    const phase5MigrationSql = path.join(
      migrationsDir,
      '20261012120000_quotations_billing_receipts',
      'migration.sql'
    );
    expect(fs.existsSync(phase5MigrationSql)).toBe(true);

    const content = fs.readFileSync(phase5MigrationSql, 'utf-8');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Customer"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Quotation"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Invoice"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "CustomerReceipt"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "ReceiptAllocation"');
    expect(content).toContain('Invoice_companyId_invoiceNumber_key');
    expect(content).toContain('CustomerReceipt_companyId_receiptNumber_key');
  });

  it('should include version-controlled Phase 6 migration (20261012180000_employee_management_salary)', () => {
    const phase6MigrationSql = path.join(
      migrationsDir,
      '20261012180000_employee_management_salary',
      'migration.sql'
    );
    expect(fs.existsSync(phase6MigrationSql)).toBe(true);

    const content = fs.readFileSync(phase6MigrationSql, 'utf-8');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Department"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Designation"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Employee"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "SalaryRevision"');
    expect(content).toContain('Employee_companyId_employeeCode_key');
    expect(content).toContain('Employee_userId_key');
    expect(content).toContain('Employee_ledgerId_key');
  });

  it('should include version-controlled Phase 7.1 migration (20261013000000_attendance_shift_leave_payroll)', () => {
    const phase7MigrationSql = path.join(
      migrationsDir,
      '20261013000000_attendance_shift_leave_payroll',
      'migration.sql'
    );
    expect(fs.existsSync(phase7MigrationSql)).toBe(true);

    const content = fs.readFileSync(phase7MigrationSql, 'utf-8');
    expect(content).toContain('CREATE TYPE "AttendanceStatus"');
    expect(content).toContain('CREATE TYPE "AttendanceSource"');
    expect(content).toContain('CREATE TYPE "LeaveStatus"');
    expect(content).toContain('CREATE TYPE "PayrollStatus"');
    expect(content).toContain('CREATE TYPE "PayslipStatus"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Shift"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Attendance"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "LeaveType"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "LeaveRequest"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "PayrollPeriod"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Payslip"');
    expect(content).toContain('Shift_companyId_code_key');
    expect(content).toContain('Attendance_companyId_employeeId_workDate_key');
    expect(content).toContain('LeaveType_companyId_code_key');
    expect(content).toContain('PayrollPeriod_companyId_year_month_key');
    expect(content).toContain('Payslip_payrollPeriodId_employeeId_key');
  });

  it('should include version-controlled Phase 8.1 migration (20261019000000_biometric_terminals_and_raw_punches)', () => {
    const phase8MigrationSql = path.join(
      migrationsDir,
      '20261019000000_biometric_terminals_and_raw_punches',
      'migration.sql'
    );
    expect(fs.existsSync(phase8MigrationSql)).toBe(true);

    const content = fs.readFileSync(phase8MigrationSql, 'utf-8');
    expect(content).toContain('CREATE TYPE "BiometricTerminalStatus"');
    expect(content).toContain('CREATE TYPE "BiometricVerifyType"');
    expect(content).toContain('CREATE TYPE "PunchInOutMode"');
    expect(content).toContain('CREATE TYPE "PunchSyncStatus"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "BiometricTerminal"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "RawPunchLog"');
    expect(content).toContain('BiometricTerminal_companyId_deviceSerialNumber_key');
    expect(content).toContain('BiometricTerminal_apiKeyHash_key');
    expect(content).toContain('RawPunchLog_companyId_idempotencyKey_key');
  });

  it('should include version-controlled Stage 2.1 migration (20261030000000_persistent_admin_notifications)', () => {
    const stage21MigrationSql = path.join(
      migrationsDir,
      '20261030000000_persistent_admin_notifications',
      'migration.sql'
    );
    expect(fs.existsSync(stage21MigrationSql)).toBe(true);

    const content = fs.readFileSync(stage21MigrationSql, 'utf-8');
    expect(content).toContain('CREATE TYPE "NotificationSeverity"');
    expect(content).toContain('CREATE TYPE "NotificationEventStatus"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Notification"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "NotificationUserState"');
    expect(content).toContain('Notification_companyId_dedupeKey_key');
    expect(content).toContain('Notification_id_companyId_key');
    expect(content).toContain('User_id_companyId_key');
    expect(content).toContain('NotificationUserState_notificationId_companyId_fkey');
    expect(content).toContain('NotificationUserState_userId_companyId_fkey');
  });

  it('should include version-controlled Migration 10 (20261031120000_role_enum_cleanup)', () => {
    const migration10Sql = path.join(
      migrationsDir,
      '20261031120000_role_enum_cleanup',
      'migration.sql'
    );
    expect(fs.existsSync(migration10Sql)).toBe(true);

    const content = fs.readFileSync(migration10Sql, 'utf-8');

    // 1. Both legacy-role safety checks exist
    expect(content).toMatch(/IF EXISTS \(\s*SELECT 1 FROM "User"\s*WHERE "role"::text IN \('MANAGER', 'USER'\)\s*\) THEN\s*RAISE EXCEPTION/);
    expect(content).toMatch(/IF EXISTS \(\s*SELECT 1 FROM "RolePermission"\s*WHERE "role"::text IN \('MANAGER', 'USER'\)\s*\) THEN\s*RAISE EXCEPTION/);

    // 2. The replacement enum contains exactly the four active roles
    expect(content).toContain('ALTER TYPE "Role" RENAME TO "Role_old";');
    expect(content).toContain("CREATE TYPE \"Role\" AS ENUM ('SUPER_ADMIN', 'ADMIN', 'VICE_ADMIN', 'EMPLOYEE');");

    // 3. Both User.role and RolePermission.role conversions exist using text intermediate cast
    expect(content).toContain('ALTER TABLE "User" ALTER COLUMN "role" DROP DEFAULT;');
    expect(content).toMatch(/ALTER TABLE "User"[\s\S]*?ALTER COLUMN "role" TYPE "Role"[\s\S]*?USING \("role"::text::"Role"\);/);
    expect(content).toMatch(/ALTER TABLE "RolePermission"[\s\S]*?ALTER COLUMN "role" TYPE "Role"[\s\S]*?USING \("role"::text::"Role"\);/);

    // 4. User.role default is restored to EMPLOYEE
    expect(content).toContain("ALTER TABLE \"User\" ALTER COLUMN \"role\" SET DEFAULT 'EMPLOYEE';");

    // 5. DROP TYPE is used without CASCADE
    expect(content).toContain('DROP TYPE "Role_old";');
    expect(content).not.toMatch(/DROP\s+TYPE\s+.*CASCADE/i);

    // 6. No explicit BEGIN or COMMIT statements exist
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
  });

  it('should include version-controlled Phase 1.3 migration (20261103000000_four_eyes_payroll_approval)', () => {
    const migration11Sql = path.join(
      migrationsDir,
      '20261103000000_four_eyes_payroll_approval',
      'migration.sql'
    );
    expect(fs.existsSync(migration11Sql)).toBe(true);

    const content = fs.readFileSync(migration11Sql, 'utf-8');

    // 1. Alter PayrollStatus enum to include ACCOUNTS_APPROVED
    expect(content).toContain("ALTER TYPE \"PayrollStatus\" ADD VALUE IF NOT EXISTS 'ACCOUNTS_APPROVED';");

    // 2. Adds accounts approval tracking columns
    expect(content).toContain('"accountsApprovedAt"');
    expect(content).toContain('"accountsApprovedByUserId"');
    expect(content).toContain('"accountsApprovalNotes"');

    // 3. Adds admin approval tracking columns
    expect(content).toContain('"adminApprovedAt"');
    expect(content).toContain('"adminApprovedByUserId"');

    // 4. Foreign key constraints to User table
    expect(content).toContain('FOREIGN KEY ("accountsApprovedByUserId")');
    expect(content).toContain('FOREIGN KEY ("adminApprovedByUserId")');
  });

  it('should verify migrations order sequentially', () => {
    const subdirs = fs
      .readdirSync(migrationsDir)
      .filter((file) => fs.statSync(path.join(migrationsDir, file)).isDirectory())
      .sort((a, b) => a.localeCompare(b));

    expect(subdirs.length).toBeGreaterThanOrEqual(30);

    // Every migration directory must follow YYYYMMDDHHMMSS_<slug> naming, contain migration.sql,
    // and strictly advance monotonically in timestamp order.
    let prevTimestamp = '';
    for (const dir of subdirs) {
      expect(dir).toMatch(/^\d{14}_[a-z0-9_]+$/);
      const timestamp = dir.slice(0, 14);
      expect(timestamp > prevTimestamp).toBe(true);
      prevTimestamp = timestamp;
      expect(fs.existsSync(path.join(migrationsDir, dir, 'migration.sql'))).toBe(true);
    }

    expect(subdirs).toContain('20261011000000_init');
    expect(subdirs).toContain('20261227000000_phase2a_push_subscriptions');
    expect(subdirs).toContain('20261228000000_multi_branch_biometric_foundation');
  });

  it('should include version-controlled Phase 2.1 migration (20261105000000_phase2_1_company_settings_foundations)', () => {
    const migration12Dir = path.join(migrationsDir, '20261105000000_phase2_1_company_settings_foundations');
    expect(fs.existsSync(migration12Dir)).toBe(true);

    const migration12Sql = path.join(migration12Dir, 'migration.sql');
    expect(fs.existsSync(migration12Sql)).toBe(true);

    const content = fs.readFileSync(migration12Sql, 'utf-8');

    // 1. Create enums
    expect(content).toContain('"SettingsChangeRequestStatus"');
    expect(content).toContain('"DocumentNumberType"');

    // 2. Additive columns to Company
    expect(content).toContain('"registrationNumber"');
    expect(content).toContain('"taxRegistrationNumber"');
    expect(content).toContain('"country"');
    expect(content).toContain('"addressLine1"');
    expect(content).toContain('"fiscalYearStartMonth"');

    // 3. New foundation tables
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "CompanyBankAccount"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "CompanySettingsChangeRequest"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "DocumentNumberSequence"');

    // 4. Default bank account uniqueness + Prisma schema DRIFT GUARD comment (AUDIT-LOW-3)
    expect(content).toContain('"CompanyBankAccount_companyId_default_unique"');
    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('CompanyBankAccount_companyId_default_unique');
  });

  it('should include version-controlled Phase 2.2 migration (20261105120000_phase2_2_document_sequence_padding)', () => {
    const migration13Dir = path.join(migrationsDir, '20261105120000_phase2_2_document_sequence_padding');
    expect(fs.existsSync(migration13Dir)).toBe(true);

    const migration13Sql = path.join(migration13Dir, 'migration.sql');
    expect(fs.existsSync(migration13Sql)).toBe(true);

    const content = fs.readFileSync(migration13Sql, 'utf-8');
    expect(content).toContain('ALTER TABLE "DocumentNumberSequence"');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "paddingZeros"');
    expect(content).toContain('DEFAULT 5');
  });

  it('should include version-controlled Phase 2.3 migration (20261106000000_phase2_3_bank_account_encryption_capacity)', () => {
    const migration14Dir = path.join(migrationsDir, '20261106000000_phase2_3_bank_account_encryption_capacity');
    expect(fs.existsSync(migration14Dir)).toBe(true);

    const migration14Sql = path.join(migration14Dir, 'migration.sql');
    expect(fs.existsSync(migration14Sql)).toBe(true);

    const content = fs.readFileSync(migration14Sql, 'utf-8');
    expect(content).toContain('SET LOCAL lock_timeout = \'3s\'');
    expect(content).toContain('ALTER TABLE "CompanyBankAccount"');
    expect(content).toContain('ALTER COLUMN "accountNumber" TYPE VARCHAR(255)');
    expect(content).toContain('ALTER COLUMN "routingCode" TYPE VARCHAR(255)');
    expect(content).toContain('ALTER COLUMN "swiftBic" TYPE VARCHAR(255)');
    expect(content).toContain('ALTER COLUMN "iban" TYPE VARCHAR(255)');
    expect(content).toContain('ALTER COLUMN "upiId" TYPE VARCHAR(255)');
  });

  it('should include version-controlled Employee Expense Claims migration (20261112000000_employee_expense_claims_reimbursement)', () => {
    const migration15Dir = path.join(migrationsDir, '20261112000000_employee_expense_claims_reimbursement');
    expect(fs.existsSync(migration15Dir)).toBe(true);

    const migration15Sql = path.join(migration15Dir, 'migration.sql');
    expect(fs.existsSync(migration15Sql)).toBe(true);

    const content = fs.readFileSync(migration15Sql, 'utf-8');
    expect(content).toContain("ALTER TYPE \"DocumentNumberType\" ADD VALUE 'EXPENSE_CLAIM';");
    expect(content).toContain('CREATE TYPE "ExpenseClaimStatus"');
    expect(content).toContain('CREATE TABLE "ExpenseClaim"');
    expect(content).toContain('CREATE TABLE "ExpenseClaimLine"');
    expect(content).toContain('CREATE TABLE "ExpenseClaimAttachment"');
    expect(content).toContain('CREATE TABLE "ExpenseClaimEvent"');
    expect(content).toContain('"ExpenseClaim_companyId_claimNumber_key"');
  });

  it('should include version-controlled additive Employee Work Policy & Multi-Pair Attendance migration', () => {
    const migration16Dir = path.join(
      migrationsDir,
      '20261119000000_employee_work_policy_and_multi_pair_attendance'
    );
    expect(fs.existsSync(migration16Dir)).toBe(true);

    const migration16Sql = path.join(migration16Dir, 'migration.sql');
    expect(fs.existsSync(migration16Sql)).toBe(true);

    const content = fs.readFileSync(migration16Sql, 'utf-8');
    expect(content).toContain("SET lock_timeout = '3s';");
    expect(content).toContain('RESET lock_timeout;');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).toContain('"User_id_companyId_key"');
    expect(content).toContain('"Employee_id_companyId_key"');
    expect(content).toContain('"Shift_id_companyId_key"');
    expect(content).toContain('"Attendance_id_companyId_key"');
    expect(content).toContain('"RawPunchLog_id_companyId_key"');
    expect(content).toContain('ALTER TABLE "Employee"');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "dailyWorkingHours" DECIMAL(4, 2)');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "monthlyLeaveAllowance" DECIMAL(5, 2)');
    expect(content).toContain('"Employee_dailyWorkingHours_chk"');
    expect(content).toContain('"Employee_monthlyLeaveAllowance_chk"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "EmployeeWorkPolicyRevision"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_comp_emp_effFrom_key"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_companyId_employeeId_open_key"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_comp_emp_range_idx"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_employeeId_companyId_fkey"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_shiftId_companyId_fkey"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_createdByUserId_companyId_fkey"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_effective_dates_chk"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_dailyWorkingHours_chk"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_monthlyLeaveAllowance_chk"');
    expect(content).toContain('"enforce_employee_work_policy_no_overlap"');
    expect(content).toContain('"EmployeeWorkPolicyRevision_no_overlap_trg"');
    expect(content).toContain('ALTER TABLE "Attendance"');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "actualWorkedMinutes" INTEGER');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "hasIncompletePunch" BOOLEAN NOT NULL DEFAULT false');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "punchPairsCount" INTEGER NOT NULL DEFAULT 0');
    expect(content).toContain('"Attendance_actualWorkedMinutes_chk"');
    expect(content).toContain('"Attendance_punchPairsCount_chk"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "AttendancePunchEvent"');
    expect(content).toContain('"AttendancePunchEvent_rawPunchLogId_companyId_key"');
    expect(content).toContain('"AttendancePunchEvent_id_attendanceId_companyId_key"');
    expect(content).toContain('"AttendancePunchEvent_attendanceId_companyId_fkey"');
    expect(content).toContain('"AttendancePunchEvent_rawPunchLogId_companyId_fkey"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "AttendanceInterval"');
    expect(content).toContain('"AttendanceInterval_attendanceId_sequence_key"');
    expect(content).not.toContain('"AttendanceInterval_attendanceId_sequence_idx"');
    expect(content).toContain('"AttendanceInterval_inEventId_idx"');
    expect(content).toContain('"AttendanceInterval_outEventId_idx"');
    expect(content).toContain('"AttendanceInterval_attendanceId_companyId_fkey"');
    expect(content).toContain('"AttendanceInterval_inEventId_attendanceId_companyId_fkey"');
    expect(content).toContain('"AttendanceInterval_outEventId_attendanceId_companyId_fkey"');
    expect(content).toMatch(/ADD CONSTRAINT "AttendanceInterval_inEventId_attendanceId_companyId_fkey"[^;]*ON DELETE NO ACTION[^;]*DEFERRABLE INITIALLY DEFERRED;/);
    expect(content).toMatch(/ADD CONSTRAINT "AttendanceInterval_outEventId_attendanceId_companyId_fkey"[^;]*ON DELETE NO ACTION[^;]*DEFERRABLE INITIALLY DEFERRED;/);
    expect(content).toContain('"AttendanceInterval_sequence_chk"');
    expect(content).toContain('"AttendanceInterval_durationMinutes_chk"');
    expect(content).toContain('"AttendanceInterval_check_order_chk"');
    expect(content).not.toMatch(/^\s*(UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include version-controlled additive AttendanceSource SYSTEM_GENERATED migration', () => {
    const migration17Dir = path.join(
      migrationsDir,
      '20261126000000_attendance_auto_checkout_system_generated'
    );
    expect(fs.existsSync(migration17Dir)).toBe(true);

    const migration17Sql = path.join(migration17Dir, 'migration.sql');
    expect(fs.existsSync(migration17Sql)).toBe(true);

    const content = fs.readFileSync(migration17Sql, 'utf-8');
    expect(content).toContain(
      `ALTER TYPE "AttendanceSource" ADD VALUE IF NOT EXISTS 'SYSTEM_GENERATED';`
    );
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include separate Phase 1 Contra Voucher enum DDL migration (20261206000000_phase1_contra_voucher_enum)', () => {
    const dir = path.join(migrationsDir, '20261206000000_phase1_contra_voucher_enum');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain(`ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'CONTRA_VOUCHER';`);
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include idempotent Phase 1 Contra Voucher sequence backfill migration (20261206010000_phase1_contra_sequence_backfill)', () => {
    const dir = path.join(migrationsDir, '20261206010000_phase1_contra_sequence_backfill');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain('INSERT INTO "DocumentNumberSequence"');
    expect(content).toContain("'CONTRA_VOUCHER'::\"DocumentNumberType\"");
    expect(content).toContain('GREATEST("DocumentNumberSequence"."lastNumber", EXCLUDED."lastNumber")');
    expect(content).toContain('4,');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include additive many-to-one CompanyBankAccount GL ledger mapping migration (20261206020000_phase1_bank_account_gl_ledger_mapping)', () => {
    const dir = path.join(migrationsDir, '20261206020000_phase1_bank_account_gl_ledger_mapping');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain("SET lock_timeout = '3s';");
    expect(content).toContain('RESET lock_timeout;');
    expect(content).toContain('ALTER TABLE "CompanyBankAccount"');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "ledgerId" UUID;');
    expect(content).toContain('CompanyBankAccount_ledgerId_fkey');
    expect(content).toContain('REFERENCES "AccountLedger"("id")');
    expect(content).toContain('ON DELETE RESTRICT');
    expect(content).toContain('CREATE INDEX IF NOT EXISTS "CompanyBankAccount_companyId_ledgerId_idx"');
    expect(content).not.toContain('CREATE UNIQUE INDEX');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include additive Phase 1 critical integrity safeguards migration (20261206030000_phase1_critical_integrity_safeguards)', () => {
    const dir = path.join(migrationsDir, '20261206030000_phase1_critical_integrity_safeguards');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain("SET lock_timeout = '3s';");
    expect(content).toContain('RESET lock_timeout;');
    expect(content).toContain('ALTER TABLE "CompanySetting"');
    expect(content).toContain('ALTER COLUMN "key" TYPE VARCHAR(128);');
    expect(content).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "CustomerReceipt_journalEntryId_unique_not_null"'
    );
    expect(content).toContain('ON "CustomerReceipt"("journalEntryId")');
    expect(content).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_journalEntryId_unique_not_null"'
    );
    expect(content).toContain('ON "Invoice"("journalEntryId")');
    expect(content).toContain('WHERE "journalEntryId" IS NOT NULL;');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include additive Phase 2 Payment Voucher enum migration (20261206040000_phase2_payment_voucher_enums)', () => {
    const dir = path.join(migrationsDir, '20261206040000_phase2_payment_voucher_enums');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain("ALTER TYPE \"DocumentNumberType\" ADD VALUE IF NOT EXISTS 'PAYMENT_VOUCHER';");
    expect(content).toContain('"PaymentLedgerClassification"');
    expect(content).toContain('"PaymentVoucherCategory"');
    expect(content).toContain('"PaymentVoucherStatus"');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include additive Phase 2 Payment Voucher schema migration (20261206050000_phase2_payment_voucher_schema)', () => {
    const dir = path.join(migrationsDir, '20261206050000_phase2_payment_voucher_schema');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "paymentClassification" "PaymentLedgerClassification";');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "PaymentVoucher"');
    expect(content).toContain('PaymentVoucher_journalEntryId_unique_not_null');
    expect(content).toContain('PaymentVoucher_reversalJournalEntryId_unique_not_null');
    expect(content).toContain('PaymentVoucher_amount_positive_chk');
    expect(content).toContain('PaymentVoucher_settlement_nonneg_chk');
    expect(content).toContain('PaymentVoucher_excess_nonneg_chk');
    expect(content).toContain('ON DELETE RESTRICT');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(DELETE|DROP|TRUNCATE)\b/im);

    // Ensure prisma/schema.prisma DRIFT GUARD comments document the exact same SQL constraint names
    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('PaymentVoucher_amount_positive_chk');
    expect(schemaContent).toContain('PaymentVoucher_settlement_nonneg_chk');
    expect(schemaContent).toContain('PaymentVoucher_excess_nonneg_chk');
  });

  it('should include additive Phase 5B multi-ledger Receipt & Payment Voucher migration (20261221000000_phase5_receipt_payment_multi_ledger)', () => {
    const dir = path.join(migrationsDir, '20261221000000_phase5_receipt_payment_multi_ledger');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain("SET lock_timeout = '3s';");
    expect(content).toContain('RESET lock_timeout;');
    expect(content).toContain('CREATE TYPE "ReceiptLineType"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "CustomerReceiptLine"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "PaymentVoucherLine"');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "receivableAmount" DECIMAL(18, 4)');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "payeeName" VARCHAR(128)');
    expect(content).toContain('ALTER COLUMN "receivableLedgerId" DROP NOT NULL');
    expect(content).toContain('ALTER COLUMN "paidToLedgerId" DROP NOT NULL');
    expect(content).toContain('PaymentVoucherLine_settlement_pair_chk');
    expect(content).toContain('ON DELETE RESTRICT');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include additive Phase 6 Payment Voucher Cash source migration (20261222000000_phase6_payment_voucher_cash_source)', () => {
    const dir = path.join(migrationsDir, '20261222000000_phase6_payment_voucher_cash_source');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain("SET lock_timeout = '3s';");
    expect(content).toContain('ALTER TABLE "PaymentVoucher"');
    expect(content).toContain('ALTER COLUMN "bankAccountId" DROP NOT NULL;');
    expect(content).toContain('RESET lock_timeout;');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    // Confirm all 5 PaymentVoucher SQL-only constraints remain documented in schema.prisma
    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('bankAccountId');
    expect(schemaContent).toContain('PaymentVoucher_journalEntryId_unique_not_null');
    expect(schemaContent).toContain('PaymentVoucher_reversalJournalEntryId_unique_not_null');
    expect(schemaContent).toContain('PaymentVoucher_amount_positive_chk');
    expect(schemaContent).toContain('PaymentVoucher_settlement_nonneg_chk');
    expect(schemaContent).toContain('PaymentVoucher_excess_nonneg_chk');
  });

  it('should include additive Phase 12B Batch 1 unified in-app notifications migration (20261226000000_phase12b_unified_in_app_notifications)', () => {
    const dir = path.join(migrationsDir, '20261226000000_phase12b_unified_in_app_notifications');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain("SET lock_timeout = '3s';");
    expect(content).toContain('RESET lock_timeout;');
    expect(content).toContain('CREATE TYPE "NotificationAudience" AS ENUM (\'ADMIN_ONLY\', \'TARGET_USER\')');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "audience" "NotificationAudience" NOT NULL DEFAULT \'ADMIN_ONLY\'');
    expect(content).toContain('ADD COLUMN IF NOT EXISTS "targetUserId" UUID');
    expect(content).toContain('Notification_targetUserId_companyId_fkey');
    expect(content).toContain('FOREIGN KEY ("targetUserId", "companyId")');
    expect(content).toContain('REFERENCES "User"("id", "companyId")');
    expect(content).toContain('Notification_audience_target_chk');
    expect(content).toContain('Notification_companyId_audience_status_createdAt_idx');
    expect(content).toContain('Notification_companyId_targetUserId_status_createdAt_idx');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('enum NotificationAudience');
    expect(schemaContent).toContain('Notification_audience_target_chk');
  });

  it('should include additive Phase 2A PushSubscription migration (20261227000000_phase2a_push_subscriptions)', () => {
    const dir = path.join(migrationsDir, '20261227000000_phase2a_push_subscriptions');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain("SET lock_timeout = '3s';");
    expect(content).toContain('RESET lock_timeout;');
    expect(content).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "User_id_companyId_key"');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "PushSubscription"');
    expect(content).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "PushSubscription_endpointHash_key"');
    expect(content).toContain('PushSubscription_companyId_userId_isActive_idx');
    expect(content).toContain('PushSubscription_companyId_isActive_updatedAt_idx');
    expect(content).toContain('PushSubscription_userId_companyId_idx');
    expect(content).toContain('PushSubscription_companyId_fkey');
    expect(content).toContain('PushSubscription_userId_companyId_fkey');
    expect(content).toContain('FOREIGN KEY ("userId", "companyId")');
    expect(content).toContain('REFERENCES "User"("id", "companyId")');
    expect(content).toContain('ON DELETE CASCADE');
    expect(content).toContain('ON DELETE RESTRICT');
    expect(content).toContain('PushSubscription_consecutiveFailures_nonneg_chk');
    expect(content).toContain('PushSubscription_revoked_state_chk');
    expect(content).toContain('PushSubscription_endpointHash_hex64_chk');
    expect(content).toContain('PushSubscription_encrypted_envelopes_chk');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('model PushSubscription');
    expect(schemaContent).toContain('PushSubscription_encrypted_envelopes_chk');
  });

  it('should include additive Multi-Branch Biometric Foundation migration (20261228000000_multi_branch_biometric_foundation)', () => {
    const dir = path.join(migrationsDir, '20261228000000_multi_branch_biometric_foundation');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain('CREATE TYPE "BiometricProtocolType" AS ENUM');
    expect(content).toContain('CREATE TABLE "Branch"');
    expect(content).toContain('ALTER TABLE "Employee" ADD COLUMN "branchId" UUID;');
    expect(content).toContain('ALTER TABLE "BiometricTerminal"');
    expect(content).toContain('ADD COLUMN "branchId" UUID');
    expect(content).toContain('ADD COLUMN "manufacturer" VARCHAR(64)');
    expect(content).toContain('ADD COLUMN "protocol" "BiometricProtocolType"');
    expect(content).toContain('"Branch_companyId_code_key"');
    expect(content).toContain('"Branch_companyId_name_key"');
    expect(content).toContain('"Branch_id_companyId_key"');
    expect(content).toContain('"Employee_branchId_companyId_fkey"');
    expect(content).toContain('"BiometricTerminal_branchId_companyId_fkey"');
    expect(content).toContain('ON DELETE RESTRICT');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('enum BiometricProtocolType');
    expect(schemaContent).toContain('model Branch');
    expect(schemaContent).toContain('biometricTerminals BiometricTerminal[]');
    expect(schemaContent).toContain('fields: [branchId, companyId], references: [id, companyId], onDelete: Restrict');
  });

  it('should include additive Multi-Branch Phase 1A migration (20261228120000_phase1a_branch_admin_and_user_branch_access)', () => {
    const dir = path.join(migrationsDir, '20261228120000_phase1a_branch_admin_and_user_branch_access');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain(`SET lock_timeout = '3s';`);
    expect(content).toContain(`RESET lock_timeout;`);
    expect(content).toContain(`ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'BRANCH_ADMIN';`);
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "UserBranchAccess"');
    expect(content).toContain('"UserBranchAccess_companyId_userId_branchId_key"');
    expect(content).toContain('"UserBranchAccess_companyId_userId_single_primary_key"');
    expect(content).toContain('WHERE "isPrimary" = true;');
    expect(content).toContain('"UserBranchAccess_companyId_fkey"');
    expect(content).toContain('"UserBranchAccess_userId_companyId_fkey"');
    expect(content).toContain('"UserBranchAccess_branchId_companyId_fkey"');
    expect(content).toContain('ON DELETE RESTRICT');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('BRANCH_ADMIN');
    expect(schemaContent).toContain('model UserBranchAccess');
    expect(schemaContent).toContain('UserBranchAccess_companyId_userId_branchId_active_key');
    expect(schemaContent).toContain('UserBranchAccess_companyId_userId_single_primary_key');
  });

  it('should include additive Phase 4A Accounting Branch Foundation migration (20261229120000_phase4a_accounting_branch_foundation)', () => {
    const dir = path.join(migrationsDir, '20261229120000_phase4a_accounting_branch_foundation');
    expect(fs.existsSync(dir)).toBe(true);

    const sqlPath = path.join(dir, 'migration.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);

    const content = fs.readFileSync(sqlPath, 'utf-8');
    expect(content).toContain(`SET lock_timeout = '3s';`);
    expect(content).toContain(`RESET lock_timeout;`);

    for (const table of [
      'AccountLedger',
      'JournalEntry',
      'JournalLine',
      'CompanyBankAccount',
      'DocumentNumberSequence',
      'Customer',
      'Quotation',
      'Invoice',
      'CustomerReceipt',
      'ExpenseClaim',
      'PaymentVoucher',
    ]) {
      expect(content).toContain(`ALTER TABLE "${table}"`);
      expect(content).toContain(`"${table}_branchId_companyId_fkey"`);
    }

    expect(content).toContain('"CompanyBankAccount_companyId_default_unique"');
    expect(content).toContain('WHERE "branchId" IS NULL AND "isDefault" = true AND "isActive" = true');
    expect(content).toContain('"CompanyBankAccount_companyId_branchId_default_unique"');
    expect(content).toContain('WHERE "branchId" IS NOT NULL AND "isDefault" = true AND "isActive" = true');
    expect(content).toContain('"DocumentNumberSequence_companyId_shared_key"');
    expect(content).toContain('"DocumentNumberSequence_companyId_branchId_key"');
    expect(content).toContain('ON DELETE RESTRICT');
    expect(content).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(content).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|TRUNCATE|DROP TABLE|DROP COLUMN)\b/im);

    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('CompanyBankAccount_companyId_branchId_default_unique');
    expect(schemaContent).toContain('DocumentNumberSequence_companyId_shared_key');
    expect(schemaContent).toContain('DocumentNumberSequence_companyId_branchId_key');
  });

  it('should include additive Phase 5A Employee Resignation, Branch Access History, and Index Parity migrations', () => {
    // 1. Phase 5A resignation columns on Employee
    const resignDir = path.join(migrationsDir, '20261229180000_phase5a_employee_resignation');
    expect(fs.existsSync(resignDir)).toBe(true);
    const resignSql = fs.readFileSync(path.join(resignDir, 'migration.sql'), 'utf-8');
    expect(resignSql).toContain('ALTER TABLE "Employee"');
    expect(resignSql).toContain('"resignationDate"');
    expect(resignSql).toContain('"lastWorkingDate"');
    expect(resignSql).toContain('"resignationReason"');
    expect(resignSql).toContain('"approvedById"');
    expect(resignSql).toContain('"approvedAt"');
    expect(resignSql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);

    // 2. Phase 5A branch access history (preserved without rewrite: isActive + partial unique indexes)
    const historyDir = path.join(migrationsDir, '20261229190000_phase5a_branch_access_history');
    expect(fs.existsSync(historyDir)).toBe(true);
    const historySql = fs.readFileSync(path.join(historyDir, 'migration.sql'), 'utf-8');
    expect(historySql).toContain('ALTER TABLE "UserBranchAccess" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;');
    expect(historySql).toContain('"UserBranchAccess_companyId_userId_branchId_active_key"');
    expect(historySql).toContain('WHERE "isActive" = true;');
    expect(historySql).toContain('"UserBranchAccess_companyId_userId_single_primary_key"');
    expect(historySql).toContain('WHERE "isPrimary" = true AND "isActive" = true;');
    expect(historySql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);

    // 3. Phase 5A corrective composite index parity migration
    const parityDir = path.join(migrationsDir, '20261229200000_phase5a_branch_access_index_parity');
    expect(fs.existsSync(parityDir)).toBe(true);
    const paritySql = fs.readFileSync(path.join(parityDir, 'migration.sql'), 'utf-8');
    expect(paritySql).toContain(`SET lock_timeout = '3s';`);
    expect(paritySql).toContain(`RESET lock_timeout;`);
    expect(paritySql).toContain(
      'CREATE INDEX IF NOT EXISTS "UserBranchAccess_companyId_userId_branchId_isActive_idx"'
    );
    expect(paritySql).toContain(
      'ON "UserBranchAccess"("companyId", "userId", "branchId", "isActive");'
    );
    expect(paritySql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(paritySql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('@@index([companyId, userId, branchId, isActive])');
    expect(schemaContent).toContain('UserBranchAccess_companyId_userId_branchId_active_key');
    expect(schemaContent).toContain('UserBranchAccess_companyId_userId_single_primary_key');
  });

  it('should include additive Phase 5B Employee Rehire Lineage migration with tenant-safe FK, partial unique index, and CHECK constraints', () => {
    const rehireDir = path.join(migrationsDir, '20261230010000_phase5b_employee_rehire');
    expect(fs.existsSync(rehireDir)).toBe(true);
    const rehireSql = fs.readFileSync(path.join(rehireDir, 'migration.sql'), 'utf-8');

    expect(rehireSql).toContain(`SET lock_timeout = '3s';`);
    expect(rehireSql).toContain(`RESET lock_timeout;`);
    expect(rehireSql).toContain('ALTER TABLE "Employee"');
    expect(rehireSql).toContain('"previousEmployeeId"');
    expect(rehireSql).toContain('"rehireReason"');
    expect(rehireSql).toContain('"rehireApprovedById"');
    expect(rehireSql).toContain('"rehireApprovedAt"');
    expect(rehireSql).toContain('"Employee_companyId_previousEmployeeId_idx"');
    expect(rehireSql).toContain('"Employee_companyId_previousEmployeeId_not_null_key"');
    expect(rehireSql).toContain('WHERE "previousEmployeeId" IS NOT NULL;');
    expect(rehireSql).toContain('"Employee_previousEmployeeId_companyId_fkey"');
    expect(rehireSql).toContain('ON DELETE RESTRICT ON UPDATE CASCADE');
    expect(rehireSql).toContain('"Employee_rehireApprovedById_fkey"');
    expect(rehireSql).toContain('ON DELETE SET NULL ON UPDATE CASCADE');
    expect(rehireSql).toContain('"Employee_previousEmployeeId_not_self_chk"');
    expect(rehireSql).toContain('"Employee_rehire_metadata_consistency_chk"');
    expect(rehireSql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(rehireSql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    const schemaPath = path.resolve(migrationsDir, '..', 'schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
    expect(schemaContent).toContain('previousEmployeeId');
    expect(schemaContent).toContain('EmployeeRehireLineage');
    expect(schemaContent).toContain('EmployeeRehireApprovedBy');
    expect(schemaContent).toContain('@@index([companyId, previousEmployeeId])');
  });

  it('should include additive Phase 5E-A Final Settlement enum and schema migrations with partial unique indexes, CHECK constraints, and four-eyes SoD', () => {
    const enumsDir = path.join(migrationsDir, '20261230120000_phase5e_final_settlement_enums');
    const schemaMigDir = path.join(migrationsDir, '20261230130000_phase5e_final_settlement_schema');
    expect(fs.existsSync(enumsDir)).toBe(true);
    expect(fs.existsSync(schemaMigDir)).toBe(true);

    const enumsSql = fs.readFileSync(path.join(enumsDir, 'migration.sql'), 'utf-8');
    expect(enumsSql).toContain(`SET lock_timeout = '3s';`);
    expect(enumsSql).toContain(`RESET lock_timeout;`);
    expect(enumsSql).toContain(`ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'FINAL_SETTLEMENT';`);
    expect(enumsSql).toContain(`ALTER TYPE "PaymentLedgerClassification" ADD VALUE IF NOT EXISTS 'EMPLOYEE_RECOVERABLE';`);
    expect(enumsSql).toContain(`CREATE TYPE "FinalSettlementStatus"`);
    expect(enumsSql).toContain(`CREATE TYPE "FinalSettlementOutcome"`);
    expect(enumsSql).toContain(`CREATE TYPE "FinalSettlementLineType"`);
    expect(enumsSql).toContain(`CREATE TYPE "FinalSettlementWriteOffStatus"`);
    expect(enumsSql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(enumsSql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);

    const sql = fs.readFileSync(path.join(schemaMigDir, 'migration.sql'), 'utf-8');
    expect(sql).toContain(`SET lock_timeout = '3s';`);
    expect(sql).toContain(`RESET lock_timeout;`);
    expect(sql).toContain(`CREATE TABLE "FinalSettlement"`);
    expect(sql).toContain(`CREATE TABLE "FinalSettlementLine"`);
    expect(sql).toContain(`CREATE TABLE "FinalSettlementAdvanceRecovery"`);
    expect(sql).toContain(`CREATE TABLE "FinalSettlementWriteOff"`);
    expect(sql).toContain(`CREATE TABLE "EmployeeRecoveryReceipt"`);
    expect(sql).toContain(`ALTER TABLE "PaymentVoucher" ADD COLUMN "finalSettlementId" UUID;`);

    // Must NOT alter CustomerReceipt.customerId nullability or AccountLedger employeeId unique constraint
    expect(sql).not.toContain('ALTER TABLE "CustomerReceipt"');
    expect(sql).not.toContain('ALTER TABLE "AccountLedger"');

    // Partial unique indexes
    expect(sql).toContain('"FinalSettlement_companyId_employeeId_active_key"');
    expect(sql).toContain(`WHERE "status" NOT IN ('CANCELLED', 'REVERSED')`);
    expect(sql).toContain('"FinalSettlement_journalEntryId_unique_not_null"');
    expect(sql).toContain('"FinalSettlement_reversalJournalEntryId_unique_not_null"');
    expect(sql).toContain('"FinalSettlementWriteOff_journalEntryId_unique_not_null"');
    expect(sql).toContain('"FinalSettlementWriteOff_reversalJournalEntryId_unique_not_null"');
    expect(sql).toContain('"EmployeeRecoveryReceipt_journalEntryId_unique_not_null"');
    expect(sql).toContain('"EmployeeRecoveryReceipt_reversalJournalEntryId_unique_not_null"');

    // Four-eyes & math CHECK constraints
    expect(sql).toContain('"FinalSettlement_four_eyes_post_chk"');
    expect(sql).toContain('"FinalSettlement_posted_actor_chk"');
    expect(sql).toContain('"FinalSettlement_net_math_chk"');
    expect(sql).toContain('"FinalSettlement_outcome_consistency_chk"');
    expect(sql).toContain('"FinalSettlement_settled_paid_bounds_chk"');
    expect(sql).toContain('"FinalSettlement_recoverable_math_chk"');
    expect(sql).toContain('"FinalSettlementAdvanceRecovery_amount_bounds_chk"');
    expect(sql).toContain('"FinalSettlementWriteOff_four_eyes_chk"');
    expect(sql).toContain('"FinalSettlementWriteOff_approved_actor_chk"');
    expect(sql).toContain('"EmployeeRecoveryReceipt_amount_positive_chk"');

    // Non-destructive guardrails
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(sql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/im);
  });

  it('should include additive Phase 5E-C0 schema foundation migration with partial unique indexes, composite FKs, currency backfill, pure-ZERO exception, and 3-person SoD', () => {
    const migDir = path.join(migrationsDir, '20261230170000_phase5e_c0_schema_foundation');
    expect(fs.existsSync(migDir)).toBe(true);
    const sql = fs.readFileSync(path.join(migDir, 'migration.sql'), 'utf-8');

    expect(sql).toContain(`SET lock_timeout = '3s';`);
    expect(sql).toContain(`SET statement_timeout = '30s';`);
    expect(sql).toContain(`RESET statement_timeout;`);
    expect(sql).toContain(`RESET lock_timeout;`);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
    expect(sql).not.toContain('ALTER TABLE "CustomerReceipt"');
    expect(sql).not.toContain('ALTER TABLE "AccountLedger"');

    // DocumentNumberType additions
    expect(sql).toContain(`ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'FINAL_SETTLEMENT_WRITE_OFF';`);
    expect(sql).toContain(`ALTER TYPE "DocumentNumberType" ADD VALUE IF NOT EXISTS 'EMPLOYEE_RECOVERY_RECEIPT';`);

    // Composite unique keys & FKs
    expect(sql).toContain(`"FiscalPeriod_id_companyId_key"`);
    expect(sql).toContain(`"JournalEntry_id_companyId_key"`);
    expect(sql).toContain(`"FinalSettlement_fiscalPeriodId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlement_employeePayableLedgerId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlement_recoverableLedgerId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlement_journalEntryId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlement_reversalJournalEntryId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlementLine_ledgerId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlementAdvanceRecovery_paymentVoucherId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlementAdvanceRecovery_advanceLedgerId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlementWriteOff_expenseLedgerId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlementWriteOff_recoverableLedgerId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlementWriteOff_journalEntryId_companyId_fkey"`);
    expect(sql).toContain(`"FinalSettlementWriteOff_reversalJournalEntryId_companyId_fkey"`);
    expect(sql).toContain(`"EmployeeRecoveryReceipt_receivingLedgerId_companyId_fkey"`);
    expect(sql).toContain(`"EmployeeRecoveryReceipt_recoverableLedgerId_companyId_fkey"`);
    expect(sql).toContain(`"EmployeeRecoveryReceipt_journalEntryId_companyId_fkey"`);
    expect(sql).toContain(`"EmployeeRecoveryReceipt_reversalJournalEntryId_companyId_fkey"`);

    // H-6 columns & currency backfill
    expect(sql).toContain(`"priorLedgerBalanceSnapshot"`);
    expect(sql).toContain(`"newEarningsTotal"`);
    expect(sql).toContain(`"newDeductionsTotal"`);
    expect(sql).toContain(`UPDATE "FinalSettlementWriteOff"`);
    expect(sql).toContain(`UPDATE "EmployeeRecoveryReceipt"`);

    // Partial unique indexes replacing @@unique([finalSettlementId, paymentVoucherId])
    expect(sql).toContain(`DROP INDEX IF EXISTS "FinalSettlementAdvanceRecovery_finalSettlementId_paymentVou_key";`);
    expect(sql).toContain(`"FinalSettlementAdvanceRecovery_header_unique_key"`);
    expect(sql).toContain(`"FinalSettlementAdvanceRecovery_allocation_unique_key"`);

    // CHECK constraints
    expect(sql).toContain(`"FinalSettlement_new_accruals_nonneg_chk"`);
    expect(sql).toContain(`"FinalSettlement_posted_journal_chk"`);
    expect(sql).toContain(`"FinalSettlement_three_person_sod_chk"`);
  });
});



