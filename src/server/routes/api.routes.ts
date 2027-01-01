import { Router } from 'express';
import { HealthController } from '../controllers/health.controller.js';
import { SetupController } from '../controllers/setup.controller.js';
import { AuthController } from '../controllers/auth.controller.js';
import { PreviewAuthController } from '../controllers/preview-auth.controller.js';
import { UserController } from '../controllers/user.controller.js';
import { CompanyController } from '../controllers/company.controller.js';
import { CompanyBankAccountController } from '../controllers/company-bank-account.controller.js';
import { PermissionController } from '../controllers/permission.controller.js';
import { AuditController } from '../controllers/audit.controller.js';
import { AccountingController } from '../controllers/accounting.controller.js';
import { ContraController } from '../controllers/contra.controller.js';
import { CustomerController } from '../controllers/customer.controller.js';
import { QuotationController } from '../controllers/quotation.controller.js';
import { BillingController } from '../controllers/billing.controller.js';
import { ReceiptController } from '../controllers/receipt.controller.js';
import { PaymentVoucherController } from '../controllers/payment-voucher.controller.js';
import { EmployeeAdvanceAllocationController } from '../controllers/employee-advance-allocation.controller.js';
import { DepartmentController } from '../controllers/department.controller.js';
import { DesignationController } from '../controllers/designation.controller.js';
import { EmployeeController } from '../controllers/employee.controller.js';
import { ShiftController } from '../controllers/shift.controller.js';
import { AttendanceController } from '../controllers/attendance.controller.js';
import { LeaveController } from '../controllers/leave.controller.js';
import { PayrollController } from '../controllers/payroll.controller.js';
import { FinalSettlementController } from '../controllers/final-settlement.controller.js';
import { BiometricController } from '../controllers/biometric.controller.js';
import { BranchController } from '../controllers/branch.controller.js';
import { ExpenseClaimController } from '../controllers/expense-claim.controller.js';
import { DocumentExportController } from '../controllers/document-export.controller.js';
import { FiscalPeriodController } from '../controllers/fiscal-period.controller.js';
import { ReportExportController } from '../controllers/report-export.controller.js';
import { BackupController } from '../controllers/backup.controller.js';
import { SetupRecoveryController } from '../controllers/setup-recovery.controller.js';
import { NotificationController } from '../controllers/notification.controller.js';
import {
  PushSubscriptionController,
  pushConfigRateLimiter,
  pushSubscriptionMutationRateLimiter,
  pushTestDeliveryRateLimiter,
} from '../controllers/push-subscription.controller.js';
import {
  requireAuth,
  requirePermission,
  requireAnyPermission,
  requirePublicMutationOrigin,
  enforceBranchScope,
} from '../middleware/auth.middleware.js';
import {
  requireLiveSuperAdmin,
  backupDownloadRateLimiter,
  backupMutationRateLimiter,
  backupVerifyOrRestoreRateLimiter,
  setupRecoveryRateLimiter,
} from '../middleware/backup-security.middleware.js';
import { requireDeviceAuth } from '../middleware/device-auth.middleware.js';

export const apiRouter = Router();

// 1. Health & Diagnostics Endpoints (Public)
apiRouter.get('/health', HealthController.getHealth);
apiRouter.get('/ready', HealthController.getReadiness);

// 2. Initial Setup & Bootstrap Endpoints
apiRouter.get('/setup/status', SetupController.getStatus);
apiRouter.post('/setup/bootstrap', requirePublicMutationOrigin, SetupController.bootstrap);
apiRouter.post('/setup/branding/upload', requirePublicMutationOrigin, SetupController.uploadBrandingAsset);
apiRouter.get('/setup/branding/assets/:id/file', SetupController.getStagedBrandingAssetFile);
apiRouter.delete('/setup/branding/assets/:id', requirePublicMutationOrigin, SetupController.deleteStagedBrandingAsset);
apiRouter.post(
  '/setup/recovery/verify-upload',
  requirePublicMutationOrigin,
  setupRecoveryRateLimiter,
  SetupRecoveryController.verifyUpload
);
apiRouter.post(
  '/setup/recovery/restore',
  requirePublicMutationOrigin,
  setupRecoveryRateLimiter,
  SetupRecoveryController.restore
);

// 3. Authentication Endpoints
apiRouter.post('/auth/login', requirePublicMutationOrigin, AuthController.login);
apiRouter.post('/auth/logout', AuthController.logout);
apiRouter.get('/auth/me', requireAuth, AuthController.getMe);
apiRouter.post('/auth/preview-login', requirePublicMutationOrigin, PreviewAuthController.login);
apiRouter.get('/auth/preview-status', PreviewAuthController.getStatus);

// 4. User Administration Endpoints (Server-enforced permissions)
apiRouter.get('/users', requireAuth, requirePermission('USER', 'VIEW'), UserController.list);
apiRouter.post('/users', requireAuth, requirePermission('USER', 'CREATE'), UserController.create);
apiRouter.patch('/users/:id/role', requireAuth, requirePermission('USER', 'EDIT'), UserController.updateRole);
apiRouter.patch('/users/:id/status', requireAuth, requirePermission('USER', 'DEACTIVATE'), UserController.updateStatus);
apiRouter.post('/users/:id/reset-password', requireAuth, requirePermission('USER', 'EDIT'), UserController.resetPassword);

// 5. Company Administration Endpoints
apiRouter.get('/company/profile', requireAuth, requirePermission('COMPANY', 'VIEW'), CompanyController.getProfile);
apiRouter.patch('/company/profile', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.updateProfile);
apiRouter.get('/company/print-settings', requireAuth, requirePermission('COMPANY', 'VIEW'), enforceBranchScope({ requireCompanyWide: true }), CompanyController.getPrintSettings);
apiRouter.put('/company/print-settings', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.updatePrintSettings);
apiRouter.get('/company/employee-ledger-group', requireAuth, requirePermission('COMPANY', 'VIEW'), enforceBranchScope({ requireCompanyWide: true }), CompanyController.getDefaultEmployeeLedgerGroup);
apiRouter.put('/company/employee-ledger-group', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.updateDefaultEmployeeLedgerGroup);
apiRouter.get('/company/financial-controls', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), CompanyController.getFinancialControls);
apiRouter.put('/company/financial-controls', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.updateFinancialControls);
apiRouter.get('/company/change-requests', requireAuth, requirePermission('COMPANY', 'VIEW'), enforceBranchScope({ requireCompanyWide: true }), CompanyController.listChangeRequests);
apiRouter.post('/company/change-requests/:id/approve', requireAuth, requirePermission('COMPANY', 'APPROVE'), CompanyController.approveChangeRequest);
apiRouter.post('/company/change-requests/:id/reject', requireAuth, requirePermission('COMPANY', 'APPROVE'), CompanyController.rejectChangeRequest);
apiRouter.get('/company/sequences', requireAuth, requirePermission('COMPANY', 'VIEW'), enforceBranchScope({ requireCompanyWide: true }), CompanyController.getSequences);
apiRouter.get('/company/branding', requireAuth, requirePermission('COMPANY', 'VIEW'), CompanyController.getBrandingAssets);
apiRouter.post('/company/branding/upload', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.uploadBrandingAsset);
apiRouter.post('/company/branding/:assetType', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.uploadBrandingAsset);
apiRouter.delete('/company/branding/:assetType', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.removeBrandingAsset);
apiRouter.get('/company/branding/assets/:id/file', requireAuth, CompanyController.getBrandingAssetFile);
apiRouter.get('/company/bank-details', requireAuth, CompanyController.getBankDetails);
apiRouter.put('/company/bank-details', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.upsertBankDetails);
apiRouter.delete('/company/bank-details', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyController.deleteBankDetails);
apiRouter.get('/company/bank-accounts', requireAuth, requirePermission('COMPANY', 'VIEW'), CompanyBankAccountController.list);
apiRouter.get('/company/bank-accounts/:id', requireAuth, requirePermission('COMPANY', 'VIEW'), CompanyBankAccountController.getById);
apiRouter.post('/company/bank-accounts', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyBankAccountController.create);
apiRouter.patch('/company/bank-accounts/:id', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyBankAccountController.update);
apiRouter.post('/company/bank-accounts/:id/default', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyBankAccountController.setDefault);
apiRouter.patch('/company/bank-accounts/:id/status', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyBankAccountController.updateStatus);
apiRouter.delete('/company/bank-accounts/:id', requireAuth, requirePermission('COMPANY', 'EDIT'), CompanyBankAccountController.delete);

// 6. Permission Matrix Endpoints
apiRouter.get('/permissions/matrix', requireAuth, requirePermission('ROLE_PERMISSION', 'VIEW'), PermissionController.getMatrix);
apiRouter.patch('/permissions/override', requireAuth, requirePermission('ROLE_PERMISSION', 'EDIT'), PermissionController.setOverride);

// 7. Audit Trail Endpoints (Company-isolated)
apiRouter.get('/audit-logs', requireAuth, requirePermission('AUDIT_LOG', 'VIEW'), AuditController.list);

// 8. Core Accounting & Chart of Accounts Endpoints (Phase 4)
// Account Groups
apiRouter.get('/accounting/groups', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.listGroups);
apiRouter.post('/accounting/groups', requireAuth, requirePermission('ACCOUNTING', 'CREATE'), AccountingController.createGroup);

// Account Ledgers
apiRouter.get('/accounting/ledgers', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.listLedgers);
apiRouter.get('/accounting/ledgers/suggest-code', requireAuth, requirePermission('ACCOUNTING', 'CREATE'), AccountingController.suggestLedgerCode);
apiRouter.post('/accounting/ledgers', requireAuth, requirePermission('ACCOUNTING', 'CREATE'), AccountingController.createLedger);
apiRouter.patch('/accounting/ledgers/:id', requireAuth, requirePermission('ACCOUNTING', 'EDIT'), AccountingController.updateLedger);
apiRouter.patch('/accounting/ledgers/:id/status', requireAuth, requirePermission('ACCOUNTING', 'EDIT'), AccountingController.toggleLedgerStatus);

// Double-Entry Journals
apiRouter.get('/accounting/journals', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.listJournals);
apiRouter.post('/accounting/journals', requireAuth, requirePermission('ACCOUNTING', 'CREATE'), AccountingController.createJournal);
apiRouter.get('/accounting/journals/:id', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getJournal);
apiRouter.patch('/accounting/journals/:id', requireAuth, requirePermission('ACCOUNTING', 'EDIT'), AccountingController.updateJournal);
apiRouter.delete(
  '/accounting/journals/:id',
  requireAuth,
  requireAnyPermission([
    { module: 'ACCOUNTING', action: 'DELETE' },
    { module: 'ACCOUNTING', action: 'EDIT' },
  ]),
  AccountingController.deleteJournal
);
apiRouter.post('/accounting/journals/:id/post', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), AccountingController.postJournal);
apiRouter.post('/accounting/journals/:id/reverse', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), AccountingController.reverseJournal);

// Contra Entry Vouchers (Internal Cash & Bank Transfers)
apiRouter.get('/accounting/contra/eligible-ledgers', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), ContraController.getEligibleLedgers);
apiRouter.get('/contra/eligible-ledgers', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), ContraController.getEligibleLedgers);
apiRouter.get('/accounting/contra', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), ContraController.list);
apiRouter.get('/contra', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), ContraController.list);
apiRouter.get('/accounting/contra/:id', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), ContraController.getById);
apiRouter.get('/contra/:id', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), ContraController.getById);
apiRouter.post('/accounting/contra', requireAuth, requirePermission('ACCOUNTING', 'CREATE'), ContraController.create);
apiRouter.post('/contra', requireAuth, requirePermission('ACCOUNTING', 'CREATE'), ContraController.create);
apiRouter.patch('/accounting/contra/:id', requireAuth, requirePermission('ACCOUNTING', 'EDIT'), ContraController.update);
apiRouter.patch('/contra/:id', requireAuth, requirePermission('ACCOUNTING', 'EDIT'), ContraController.update);
apiRouter.delete(
  '/accounting/contra/:id',
  requireAuth,
  requireAnyPermission([
    { module: 'ACCOUNTING', action: 'DELETE' },
    { module: 'ACCOUNTING', action: 'EDIT' },
  ]),
  ContraController.delete
);
apiRouter.delete(
  '/contra/:id',
  requireAuth,
  requireAnyPermission([
    { module: 'ACCOUNTING', action: 'DELETE' },
    { module: 'ACCOUNTING', action: 'EDIT' },
  ]),
  ContraController.delete
);
apiRouter.post('/accounting/contra/:id/post', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), ContraController.post);
apiRouter.post('/contra/:id/post', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), ContraController.post);
apiRouter.post('/accounting/contra/:id/reverse', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), ContraController.reverse);
apiRouter.post('/contra/:id/reverse', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), ContraController.reverse);

// Fiscal Periods Lifecycle (Batch 9 BR-3)
apiRouter.get('/accounting/fiscal-periods', requireAuth, requirePermission('FISCAL_PERIOD', 'VIEW'), FiscalPeriodController.list);
apiRouter.post('/accounting/fiscal-periods', requireAuth, requirePermission('FISCAL_PERIOD', 'CREATE'), FiscalPeriodController.create);
apiRouter.post('/accounting/fiscal-periods/generate-year', requireAuth, requirePermission('FISCAL_PERIOD', 'CREATE'), FiscalPeriodController.generateYear);
apiRouter.get('/accounting/fiscal-periods/:id/blockers', requireAuth, requirePermission('FISCAL_PERIOD', 'VIEW'), FiscalPeriodController.getBlockers);
apiRouter.post('/accounting/fiscal-periods/:id/close', requireAuth, requirePermission('FISCAL_PERIOD', 'APPROVE'), FiscalPeriodController.close);
apiRouter.post('/accounting/fiscal-periods/:id/reopen', requireAuth, requirePermission('FISCAL_PERIOD', 'APPROVE'), FiscalPeriodController.reopen);
apiRouter.post('/accounting/fiscal-periods/:id/lock', requireAuth, requirePermission('FISCAL_PERIOD', 'APPROVE'), FiscalPeriodController.lock);

// Accounting Reports & Opening Balances
apiRouter.get('/accounting/opening-balances/validate', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.validateOpeningBalances);
apiRouter.get('/accounting/reports/ledger-statement/:ledgerId', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getLedgerStatement);
apiRouter.get('/accounting/reports/trial-balance', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getTrialBalance);
apiRouter.get('/accounting/reports/profit-and-loss', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getProfitAndLoss);
apiRouter.get('/accounting/reports/balance-sheet', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getBalanceSheet);
apiRouter.get('/accounting/reports/cash-book', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getCashBook);
apiRouter.get('/accounting/reports/bank-book', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getBankBook);
apiRouter.get('/accounting/reports/day-book', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getDayBook);
apiRouter.get('/accounting/reports/receivables-aging', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getReceivablesAging);
apiRouter.get('/accounting/reports/supplier-payables', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getSupplierPayables);
apiRouter.get('/accounting/reports/sales-tax-summary', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getSalesTaxSummary);
apiRouter.get('/accounting/reports/financial-integrity', requireAuth, requirePermission('ACCOUNTING', 'VIEW'), AccountingController.getFinancialIntegrity);

// Authoritative Financial & Control Report Exports (PDF / XLSX / CSV)
apiRouter.get('/reports/export/:reportType', requireAuth, ReportExportController.exportReport);

// 9. Customer Management Endpoints (Phase 5)
apiRouter.get('/customers', requireAuth, requirePermission('CUSTOMER', 'VIEW'), CustomerController.list);
apiRouter.post('/customers/check-duplicates', requireAuth, requirePermission('CUSTOMER', 'VIEW'), CustomerController.checkDuplicates);
apiRouter.get('/customers/:id', requireAuth, requirePermission('CUSTOMER', 'VIEW'), CustomerController.getById);
apiRouter.post('/customers', requireAuth, requirePermission('CUSTOMER', 'CREATE'), CustomerController.create);
apiRouter.patch('/customers/:id', requireAuth, requirePermission('CUSTOMER', 'EDIT'), CustomerController.update);
apiRouter.delete(
  '/customers/:id',
  requireAuth,
  requireAnyPermission([
    { module: 'CUSTOMER', action: 'CREATE' },
    { module: 'CUSTOMER', action: 'EDIT' },
  ]),
  CustomerController.delete
);

// 10. Quotations Endpoints (Accounting-Neutral, Phase 5 + Batch 7 Hardening)
apiRouter.get('/quotations', requireAuth, requirePermission('QUOTATION', 'VIEW'), QuotationController.list);
apiRouter.get('/quotations/:id', requireAuth, requirePermission('QUOTATION', 'VIEW'), QuotationController.getById);
apiRouter.post('/quotations', requireAuth, requirePermission('QUOTATION', 'CREATE'), QuotationController.create);
apiRouter.patch('/quotations/:id', requireAuth, requirePermission('QUOTATION', 'EDIT'), QuotationController.update);
apiRouter.patch('/quotations/:id/status', requireAuth, requirePermission('QUOTATION', 'EDIT'), QuotationController.updateStatus);
apiRouter.delete('/quotations/:id', requireAuth, requirePermission('QUOTATION', 'DELETE'), QuotationController.softDelete);
apiRouter.post(
  '/quotations/:id/convert-to-invoice',
  requireAuth,
  requirePermission('QUOTATION', 'VIEW'),
  requirePermission('INVOICE', 'CREATE'),
  QuotationController.convertToInvoice
);

// 11. Invoices & Billing Endpoints (Accounting Integrated, Phase 5)
apiRouter.get('/invoices', requireAuth, requirePermission('INVOICE', 'VIEW'), BillingController.list);
apiRouter.get('/invoices/:id', requireAuth, requirePermission('INVOICE', 'VIEW'), BillingController.getById);
apiRouter.post('/invoices', requireAuth, requirePermission('INVOICE', 'CREATE'), BillingController.create);
apiRouter.patch('/invoices/:id', requireAuth, requirePermission('INVOICE', 'EDIT'), BillingController.update);
apiRouter.post('/invoices/:id/issue', requireAuth, requirePermission('INVOICE', 'APPROVE'), BillingController.issue);
apiRouter.post('/invoices/:id/void', requireAuth, requirePermission('INVOICE', 'APPROVE'), BillingController.void);

// 11b. Document Export Endpoints (PDF & Word .docx)
apiRouter.post('/documents/export/pdf', requireAuth, DocumentExportController.exportPdf);
apiRouter.post('/documents/export/docx', requireAuth, DocumentExportController.exportDocx);

// 12. Customer Receipts Endpoints (Accounting Integrated, Phase 5)
apiRouter.get('/receipts/eligible-ledgers', requireAuth, requirePermission('RECEIPT', 'VIEW'), ReceiptController.getEligibleLedgers);
apiRouter.get('/receipts', requireAuth, requirePermission('RECEIPT', 'VIEW'), ReceiptController.list);
apiRouter.get('/receipts/:id', requireAuth, requirePermission('RECEIPT', 'VIEW'), ReceiptController.getById);
apiRouter.post('/receipts', requireAuth, requirePermission('RECEIPT', 'CREATE'), ReceiptController.create);
apiRouter.post('/receipts/:id/void', requireAuth, requirePermission('RECEIPT', 'APPROVE'), ReceiptController.void);

// 12b. General Payment Voucher Endpoints (Phase 2 Accounting Hardening)
apiRouter.get('/payment-vouchers/eligible-ledgers', requireAuth, requirePermission('PAYMENT_VOUCHER', 'VIEW'), PaymentVoucherController.getEligibleLedgers);
apiRouter.get('/payment-vouchers', requireAuth, requirePermission('PAYMENT_VOUCHER', 'VIEW'), enforceBranchScope({ mode: 'read' }), PaymentVoucherController.list);
apiRouter.get('/payment-vouchers/:id', requireAuth, requirePermission('PAYMENT_VOUCHER', 'VIEW'), PaymentVoucherController.getById);
apiRouter.post('/payment-vouchers', requireAuth, requirePermission('PAYMENT_VOUCHER', 'CREATE'), PaymentVoucherController.create);
apiRouter.patch('/payment-vouchers/:id', requireAuth, requirePermission('PAYMENT_VOUCHER', 'EDIT'), PaymentVoucherController.update);
apiRouter.post('/payment-vouchers/:id/approve', requireAuth, requirePermission('PAYMENT_VOUCHER', 'APPROVE'), PaymentVoucherController.approve);
apiRouter.post('/payment-vouchers/:id/return-to-draft', requireAuth, requirePermission('PAYMENT_VOUCHER', 'APPROVE'), PaymentVoucherController.returnToDraft);
apiRouter.post('/payment-vouchers/:id/cancel', requireAuth, requirePermission('PAYMENT_VOUCHER', 'APPROVE'), PaymentVoucherController.cancel);
apiRouter.post('/payment-vouchers/:id/post', requireAuth, requirePermission('PAYMENT_VOUCHER', 'APPROVE'), PaymentVoucherController.post);
apiRouter.post('/payment-vouchers/:id/reverse', requireAuth, requirePermission('PAYMENT_VOUCHER', 'APPROVE'), PaymentVoucherController.reverse);

// 12c. Employee Advance Allocation Endpoints (Phase 5E-B2-B)
apiRouter.get(
  '/advance-allocations/eligible-vouchers',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'VIEW'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.listEligibleVouchers
);
apiRouter.get(
  '/advance-allocations/employees',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'VIEW'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.listEmployees
);
apiRouter.get(
  '/advance-allocations',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'VIEW'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.list
);
apiRouter.get(
  '/advance-allocations/:id',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'VIEW'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.getById
);
apiRouter.post(
  '/advance-allocations',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'CREATE'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.create
);
apiRouter.post(
  '/advance-allocations/:id/approve',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'APPROVE'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.approve
);
apiRouter.post(
  '/advance-allocations/:id/release',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'APPROVE'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.release
);
apiRouter.post(
  '/advance-allocations/:id/void',
  requireAuth,
  requirePermission('PAYMENT_VOUCHER', 'APPROVE'),
  enforceBranchScope({ requireCompanyWide: true, forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeAdvanceAllocationController.void
);

// 13. Department Master Endpoints (Phase 6)
apiRouter.get('/departments', requireAuth, requirePermission('DEPARTMENT', 'VIEW'), DepartmentController.list);
apiRouter.get('/departments/:id', requireAuth, requirePermission('DEPARTMENT', 'VIEW'), DepartmentController.getById);
apiRouter.post('/departments', requireAuth, requirePermission('DEPARTMENT', 'CREATE'), DepartmentController.create);
apiRouter.patch('/departments/:id', requireAuth, requirePermission('DEPARTMENT', 'EDIT'), DepartmentController.update);
apiRouter.post('/departments/:id/deactivate', requireAuth, requirePermission('DEPARTMENT', 'DEACTIVATE'), DepartmentController.deactivate);

// 14. Designation Master Endpoints (Phase 6)
apiRouter.get('/designations', requireAuth, requirePermission('DESIGNATION', 'VIEW'), DesignationController.list);
apiRouter.get('/designations/:id', requireAuth, requirePermission('DESIGNATION', 'VIEW'), DesignationController.getById);
apiRouter.post('/designations', requireAuth, requirePermission('DESIGNATION', 'CREATE'), DesignationController.create);
apiRouter.patch('/designations/:id', requireAuth, requirePermission('DESIGNATION', 'EDIT'), DesignationController.update);
apiRouter.post('/designations/:id/deactivate', requireAuth, requirePermission('DESIGNATION', 'DEACTIVATE'), DesignationController.deactivate);

// 15. Employee Management & Salary Structure Endpoints (Phase 6)
apiRouter.get(
  '/employees',
  requireAuth,
  requirePermission('EMPLOYEE', 'VIEW'),
  enforceBranchScope({
    mode: 'read',
    validationErrorCode: 'VALIDATION_ERROR',
    forbidEmployeeWithCode: 'FORBIDDEN',
  }),
  EmployeeController.list
);
apiRouter.get(
  '/employees/biometric-options',
  requireAuth,
  requirePermission('EMPLOYEE', 'VIEW'),
  enforceBranchScope({ mode: 'read', forbidEmployeeWithCode: 'FORBIDDEN' }),
  EmployeeController.getBiometricOptions
);
apiRouter.get('/employees/self', requireAuth, EmployeeController.getSelf);
apiRouter.get('/employees/self/salaries', requireAuth, EmployeeController.listSelfSalaries);
apiRouter.get('/employees/self/statement', requireAuth, EmployeeController.getSelfStatement);
apiRouter.get('/employees/:id', requireAuth, EmployeeController.getById);
apiRouter.get('/employees/:id/statement', requireAuth, EmployeeController.getStatement);
apiRouter.post(
  '/employees',
  requireAuth,
  requirePermission('EMPLOYEE', 'CREATE'),
  enforceBranchScope({
    mode: 'write',
    validationErrorCode: 'VALIDATION_ERROR',
    rejectEmptyStringBranchId: true,
    forbidEmployeeWithCode: 'FORBIDDEN',
  }),
  EmployeeController.create
);
apiRouter.patch(
  '/employees/:id',
  requireAuth,
  requirePermission('EMPLOYEE', 'EDIT'),
  enforceBranchScope({
    mode: 'write',
    allowUndefinedOnPatch: true,
    validationErrorCode: 'VALIDATION_ERROR',
    rejectEmptyStringBranchId: true,
    forbidEmployeeWithCode: 'FORBIDDEN',
  }),
  EmployeeController.update
);
apiRouter.post('/employees/:id/activate', requireAuth, requirePermission('EMPLOYEE', 'EDIT'), EmployeeController.activate);
apiRouter.post(
  '/employees/:id/resign',
  requireAuth,
  requirePermission('EMPLOYEE', 'DEACTIVATE'),
  enforceBranchScope({
    mode: 'write',
    allowUndefinedOnPatch: true,
    validationErrorCode: 'VALIDATION_ERROR',
    rejectEmptyStringBranchId: true,
    forbidEmployeeWithCode: 'FORBIDDEN',
  }),
  EmployeeController.resign
);
apiRouter.post(
  '/employees/:id/rehire',
  requireAuth,
  requirePermission('EMPLOYEE', 'CREATE'),
  requirePermission('USER', 'CREATE'),
  enforceBranchScope({
    mode: 'write',
    validationErrorCode: 'VALIDATION_ERROR',
    rejectEmptyStringBranchId: true,
    forbidEmployeeWithCode: 'FORBIDDEN',
  }),
  EmployeeController.rehire
);
apiRouter.get(
  '/employees/:id/employment-history',
  requireAuth,
  EmployeeController.getEmploymentHistory
);
apiRouter.put('/employees/:id/biometric-mappings', requireAuth, requirePermission('EMPLOYEE', 'EDIT'), EmployeeController.updateBiometricMappings);
apiRouter.post('/employees/:id/deactivate', requireAuth, requirePermission('EMPLOYEE', 'DEACTIVATE'), EmployeeController.deactivate);
apiRouter.post('/employees/:id/login', requireAuth, requirePermission('USER', 'CREATE'), EmployeeController.createLogin);
apiRouter.patch('/employees/:id/login/status', requireAuth, requirePermission('USER', 'EDIT'), EmployeeController.toggleLogin);
apiRouter.post('/employees/:id/ledger', requireAuth, requirePermission('ACCOUNTING', 'CREATE'), EmployeeController.linkLedger);
apiRouter.get('/employees/:id/salaries', requireAuth, EmployeeController.listSalaries);
apiRouter.post('/employees/:id/salaries', requireAuth, requirePermission('EMPLOYEE', 'EDIT'), EmployeeController.createSalaryRevision);
apiRouter.get('/employees/:id/work-policies', requireAuth, EmployeeController.listWorkPolicies);
apiRouter.post('/employees/:id/work-policies', requireAuth, requirePermission('EMPLOYEE', 'EDIT'), EmployeeController.createWorkPolicyRevision);

// 16. Shift Management Endpoints (Phase 7.2)
apiRouter.get('/shifts', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), ShiftController.list);
apiRouter.get('/shifts/:id', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), ShiftController.getById);
apiRouter.post('/shifts', requireAuth, requirePermission('ATTENDANCE', 'CREATE'), enforceBranchScope({ requireCompanyWide: true }), ShiftController.create);
apiRouter.patch('/shifts/:id', requireAuth, requirePermission('ATTENDANCE', 'EDIT'), enforceBranchScope({ requireCompanyWide: true }), ShiftController.update);
apiRouter.post('/shifts/:id/deactivate', requireAuth, requirePermission('ATTENDANCE', 'DEACTIVATE'), enforceBranchScope({ requireCompanyWide: true }), ShiftController.deactivate);

// 17. Attendance Management Endpoints (Phase 7.2 & Stage 1.4)
apiRouter.get('/attendance/logout-summary', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), AttendanceController.getWorkingHoursSummary);
apiRouter.get('/attendance/admin-notifications', requireAuth, AttendanceController.getAdminNotifications);
apiRouter.get(
  '/attendance/online',
  requireAuth,
  requirePermission('ATTENDANCE', 'VIEW'),
  enforceBranchScope({ mode: 'read', forbidEmployeeWithCode: 'FORBIDDEN_PERMISSION_DENIED' }),
  AttendanceController.listOnline
);
apiRouter.get(
  '/attendance',
  requireAuth,
  requirePermission('ATTENDANCE', 'VIEW'),
  enforceBranchScope({ mode: 'read', allowEmployeeSelfService: true }),
  AttendanceController.list
);
apiRouter.get('/attendance/:id', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), AttendanceController.getById);
apiRouter.post('/attendance', requireAuth, requirePermission('ATTENDANCE', 'CREATE'), AttendanceController.create);
apiRouter.patch('/attendance/:id', requireAuth, requirePermission('ATTENDANCE', 'EDIT'), AttendanceController.update);

// 17A. Company Branch Master Endpoints (Multi-Branch Option A)
apiRouter.get(
  '/branches',
  requireAuth,
  requireAnyPermission([
    { module: 'BIOMETRIC', action: 'VIEW' },
    { module: 'ATTENDANCE', action: 'VIEW' },
    { module: 'EMPLOYEE', action: 'VIEW' },
  ]),
  enforceBranchScope({ mode: 'read', forbidEmployeeWithCode: 'FORBIDDEN_PERMISSION_DENIED' }),
  BranchController.list
);
apiRouter.post(
  '/branches',
  requireAuth,
  requirePermission('BIOMETRIC', 'CREATE'),
  enforceBranchScope({ requireCompanyWide: true }),
  BranchController.create
);
apiRouter.patch(
  '/branches/:id',
  requireAuth,
  requirePermission('BIOMETRIC', 'EDIT'),
  enforceBranchScope({ requireCompanyWide: true }),
  BranchController.update
);

// 17B. Unified Persistent In-App Notification Endpoints (Phase 12B Batch 1)
apiRouter.get('/notifications', requireAuth, NotificationController.list);
apiRouter.get('/notifications/unread-count', requireAuth, NotificationController.getUnreadCount);
apiRouter.post('/notifications/read-all', requireAuth, NotificationController.markAllAsRead);
apiRouter.post('/notifications/:id/read', requireAuth, NotificationController.markAsRead);
apiRouter.post('/notifications/:id/dismiss', requireAuth, NotificationController.dismiss);

// 17C. Web Push Subscription Lifecycle Endpoints (Phase 2B)
apiRouter.get(
  '/notifications/push/config',
  requireAuth,
  pushConfigRateLimiter,
  PushSubscriptionController.getConfig
);
apiRouter.post(
  '/notifications/push/subscriptions',
  requireAuth,
  pushSubscriptionMutationRateLimiter,
  PushSubscriptionController.register
);
apiRouter.delete(
  '/notifications/push/subscriptions',
  requireAuth,
  pushSubscriptionMutationRateLimiter,
  PushSubscriptionController.deleteCurrent
);
apiRouter.delete(
  '/notifications/push/subscriptions/all',
  requireAuth,
  pushSubscriptionMutationRateLimiter,
  PushSubscriptionController.deleteAll
);
apiRouter.post(
  '/notifications/push/test',
  requireAuth,
  pushTestDeliveryRateLimiter,
  PushSubscriptionController.sendTestPush
);

// 18. Leave Management Endpoints (Phase 7.2)
// Leave Types
apiRouter.get('/leave/types', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), LeaveController.listTypes);
apiRouter.get('/leave/types/:id', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), LeaveController.getTypeById);
apiRouter.post('/leave/types', requireAuth, requirePermission('ATTENDANCE', 'CREATE'), enforceBranchScope({ requireCompanyWide: true }), LeaveController.createType);
apiRouter.patch('/leave/types/:id', requireAuth, requirePermission('ATTENDANCE', 'EDIT'), enforceBranchScope({ requireCompanyWide: true }), LeaveController.updateType);
apiRouter.post('/leave/types/:id/deactivate', requireAuth, requirePermission('ATTENDANCE', 'DEACTIVATE'), enforceBranchScope({ requireCompanyWide: true }), LeaveController.deactivateType);

// Leave Requests
apiRouter.get('/leave/summary', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), LeaveController.getSummary);
apiRouter.get(
  '/leave/requests',
  requireAuth,
  requirePermission('ATTENDANCE', 'VIEW'),
  enforceBranchScope({ mode: 'read', allowEmployeeSelfService: true }),
  LeaveController.listRequests
);
apiRouter.get('/leave/requests/:id', requireAuth, requirePermission('ATTENDANCE', 'VIEW'), LeaveController.getRequestById);
apiRouter.post('/leave/requests', requireAuth, requirePermission('ATTENDANCE', 'CREATE'), LeaveController.submitRequest);
apiRouter.post('/leave/requests/:id/approve', requireAuth, requirePermission('ATTENDANCE', 'APPROVE'), LeaveController.approveRequest);
apiRouter.post('/leave/requests/:id/reject', requireAuth, requirePermission('ATTENDANCE', 'APPROVE'), LeaveController.rejectRequest);

// 19. Payroll Management & Calculation Endpoints (Phase 7.3)
apiRouter.get('/payroll/scheduler/status', requireAuth, requirePermission('PAYROLL', 'VIEW'), PayrollController.getSchedulerStatus);
apiRouter.get('/payroll/periods', requireAuth, requirePermission('PAYROLL', 'VIEW'), PayrollController.listPeriods);
apiRouter.get('/payroll/periods/:id', requireAuth, requirePermission('PAYROLL', 'VIEW'), PayrollController.getPeriodById);
apiRouter.post('/payroll/periods', requireAuth, requirePermission('PAYROLL', 'CREATE'), PayrollController.createPeriod);
apiRouter.post('/payroll/periods/:id/process', requireAuth, requirePermission('PAYROLL', 'EDIT'), PayrollController.processPeriod);
apiRouter.post('/payroll/periods/:id/approve-accounts', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), PayrollController.approveAccounts);
apiRouter.post('/payroll/periods/:id/post', requireAuth, requirePermission('PAYROLL', 'APPROVE'), PayrollController.postPeriod);
apiRouter.post('/payroll/periods/:id/cancel', requireAuth, requirePermission('PAYROLL', 'EDIT'), PayrollController.cancelPeriod);
apiRouter.get('/payroll/periods/:id/payslips', requireAuth, requirePermission('PAYROLL', 'VIEW'), PayrollController.listPayslips);
apiRouter.get('/payroll/payslips/:id', requireAuth, requirePermission('PAYROLL', 'VIEW'), PayrollController.getPayslipById);

// 20. Employee Self-Service Payroll Endpoint (Phase 7.3B)
apiRouter.get('/payroll/my-payslips', requireAuth, PayrollController.listMyPayslips);

// 20B. Final Settlement (F&F) Safety Plumbing & Posting Endpoints (Phase 5E-C1 / 5E-C2-B)
apiRouter.get(
  '/final-settlements',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'VIEW'),
  enforceBranchScope({ mode: 'read' }),
  FinalSettlementController.list
);
apiRouter.get(
  '/final-settlements/:id',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'VIEW'),
  FinalSettlementController.getById
);
apiRouter.post(
  '/final-settlements',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'CREATE'),
  enforceBranchScope({ requireCompanyWide: true }),
  FinalSettlementController.create
);
apiRouter.post(
  '/final-settlements/:id/calculate',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'EDIT'),
  enforceBranchScope({ requireCompanyWide: true }),
  FinalSettlementController.calculate
);
apiRouter.post(
  '/final-settlements/:id/approve-accounts',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'APPROVE'),
  enforceBranchScope({ requireCompanyWide: true }),
  FinalSettlementController.approveAccounts
);
apiRouter.post(
  '/final-settlements/:id/cancel',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'EDIT'),
  enforceBranchScope({ requireCompanyWide: true }),
  FinalSettlementController.cancel
);
apiRouter.post(
  '/final-settlements/:id/post',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'APPROVE'),
  enforceBranchScope({ requireCompanyWide: true }),
  FinalSettlementController.post
);
apiRouter.post(
  '/final-settlements/:id/reverse',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'APPROVE'),
  enforceBranchScope({ requireCompanyWide: true }),
  FinalSettlementController.reverse
);
apiRouter.get(
  '/final-settlements/:id/payouts',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'VIEW'),
  FinalSettlementController.listPayouts
);
apiRouter.post(
  '/final-settlements/:id/payouts',
  requireAuth,
  requirePermission('FINAL_SETTLEMENT', 'EDIT'),
  requirePermission('PAYMENT_VOUCHER', 'CREATE'),
  enforceBranchScope({ requireCompanyWide: true }),
  FinalSettlementController.createPayout
);

// 21. Biometric Hardware LAN Bridge & Terminal Management Endpoints (Phase 8.1)
apiRouter.get(
  '/biometric/devices',
  requireAuth,
  requirePermission('BIOMETRIC', 'VIEW'),
  enforceBranchScope({ mode: 'read' }),
  BiometricController.list
);
apiRouter.post(
  '/biometric/devices',
  requireAuth,
  requirePermission('BIOMETRIC', 'CREATE'),
  enforceBranchScope({ mode: 'write' }),
  BiometricController.create
);
apiRouter.patch(
  '/biometric/devices/:id',
  requireAuth,
  requirePermission('BIOMETRIC', 'EDIT'),
  enforceBranchScope({ mode: 'write', allowUndefinedOnPatch: true }),
  BiometricController.update
);
apiRouter.post('/biometric/devices/:id/deactivate', requireAuth, requirePermission('BIOMETRIC', 'DEACTIVATE'), BiometricController.deactivate);
apiRouter.post('/biometric/devices/:id/rotate-key', requireAuth, requirePermission('BIOMETRIC', 'EDIT'), BiometricController.rotateKey);
apiRouter.post('/biometric/devices/:id/test-connection', requireAuth, requirePermission('BIOMETRIC', 'VIEW'), BiometricController.testConnection);
apiRouter.post('/biometric/devices/:id/sync', requireAuth, requirePermission('BIOMETRIC', 'EDIT'), BiometricController.syncTerminal);
apiRouter.post('/biometric/devices/:id/sync-users', requireAuth, requirePermission('BIOMETRIC', 'EDIT'), BiometricController.syncTerminalUsers);
apiRouter.get('/biometric/devices/:id/user-sync-status', requireAuth, requirePermission('BIOMETRIC', 'VIEW'), BiometricController.getUserSyncStatus);
apiRouter.get('/biometric/devices/:id/users', requireAuth, requirePermission('BIOMETRIC', 'VIEW'), BiometricController.listDeviceUsers);
apiRouter.post('/biometric/heartbeat', requireDeviceAuth, BiometricController.heartbeat);
apiRouter.post('/biometric/users/jobs/claim', requireDeviceAuth, BiometricController.claimUserSyncJob);
apiRouter.post('/biometric/users/jobs/fail', requireDeviceAuth, BiometricController.failUserSyncJob);
apiRouter.post('/biometric/users', requireDeviceAuth, BiometricController.ingestUsers);
apiRouter.post('/biometric/punches', requireDeviceAuth, BiometricController.ingestPunches);

// 22. Biometric Punch Reconciliation & Sync Endpoints (Phase 8.2)
apiRouter.get(
  '/biometric/multi-branch/summary',
  requireAuth,
  requirePermission('BIOMETRIC', 'VIEW'),
  enforceBranchScope({ mode: 'read' }),
  BranchController.getMultiBranchSummary
);
apiRouter.get(
  '/biometric/enrollments',
  requireAuth,
  requirePermission('BIOMETRIC', 'VIEW'),
  enforceBranchScope({ mode: 'read' }),
  BiometricController.listEnrollments
);
apiRouter.get(
  '/biometric/punches',
  requireAuth,
  requirePermission('BIOMETRIC', 'VIEW'),
  enforceBranchScope({ mode: 'read' }),
  BiometricController.listPunches
);
apiRouter.post(
  '/biometric/sync',
  requireAuth,
  requirePermission('BIOMETRIC', 'EDIT'),
  enforceBranchScope({ requireCompanyWide: true }),
  BiometricController.triggerSync
);
apiRouter.get(
  '/biometric/sync/summary',
  requireAuth,
  requirePermission('BIOMETRIC', 'VIEW'),
  enforceBranchScope({ mode: 'read' }),
  BiometricController.getSummary
);
apiRouter.get(
  '/biometric/health',
  requireAuth,
  requirePermission('BIOMETRIC', 'VIEW'),
  enforceBranchScope({ requireCompanyWide: true }),
  BiometricController.getHealth
);

// 23. Employee Expense Claims & Reimbursements Endpoints (Stage 2.2)
apiRouter.get('/expenses/capabilities', requireAuth, requirePermission('EXPENSE', 'VIEW'), ExpenseClaimController.getCapabilities);
apiRouter.post('/expenses/attachments', requireAuth, requirePermission('EXPENSE', 'CREATE'), ExpenseClaimController.uploadAttachment);
apiRouter.get('/expenses/attachments/:id', requireAuth, requirePermission('EXPENSE', 'VIEW'), ExpenseClaimController.getAttachmentFile);

apiRouter.get('/expenses/claims', requireAuth, requirePermission('EXPENSE', 'VIEW'), ExpenseClaimController.listClaims);
apiRouter.get('/expenses/claims/:id', requireAuth, requirePermission('EXPENSE', 'VIEW'), ExpenseClaimController.getClaimById);
apiRouter.post('/expenses/claims', requireAuth, requirePermission('EXPENSE', 'CREATE'), ExpenseClaimController.createClaim);
apiRouter.patch('/expenses/claims/:id', requireAuth, requirePermission('EXPENSE', 'EDIT'), ExpenseClaimController.updateClaim);
apiRouter.post('/expenses/claims/:id/submit', requireAuth, requirePermission('EXPENSE', 'EDIT'), ExpenseClaimController.submitClaim);
apiRouter.post('/expenses/claims/:id/cancel', requireAuth, requirePermission('EXPENSE', 'EDIT'), ExpenseClaimController.cancelClaim);

apiRouter.post('/expenses/claims/:id/manager-review', requireAuth, requirePermission('EXPENSE', 'APPROVE'), ExpenseClaimController.managerReview);
apiRouter.post('/expenses/claims/:id/accounts-review', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), ExpenseClaimController.accountsReview);
apiRouter.post('/expenses/claims/:id/pay', requireAuth, requirePermission('ACCOUNTING', 'APPROVE'), ExpenseClaimController.recordPayment);

apiRouter.get('/expenses/reports/summary', requireAuth, requirePermission('EXPENSE', 'VIEW'), ExpenseClaimController.getSummaryReport);

// 24. Company Backup Download, Upload Verification & Restore Endpoints (Phase 11D — Live SUPER_ADMIN Only)
apiRouter.get('/backups', requireAuth, requireLiveSuperAdmin, BackupController.list);
apiRouter.post(
  '/backups',
  requireAuth,
  requireLiveSuperAdmin,
  backupMutationRateLimiter,
  BackupController.create
);
apiRouter.post(
  '/backups/prune',
  requireAuth,
  requireLiveSuperAdmin,
  backupMutationRateLimiter,
  BackupController.prune
);
apiRouter.post(
  '/backups/verify-upload',
  requireAuth,
  requireLiveSuperAdmin,
  backupVerifyOrRestoreRateLimiter,
  BackupController.verifyUpload
);
apiRouter.post(
  '/backups/restore-upload',
  requireAuth,
  requireLiveSuperAdmin,
  backupVerifyOrRestoreRateLimiter,
  BackupController.restoreUpload
);
apiRouter.get(
  '/backups/:backupId/download',
  requireAuth,
  requireLiveSuperAdmin,
  backupDownloadRateLimiter,
  BackupController.download
);
apiRouter.post(
  '/backups/:backupId/verify',
  requireAuth,
  requireLiveSuperAdmin,
  backupVerifyOrRestoreRateLimiter,
  BackupController.verify
);
apiRouter.post(
  '/backups/:backupId/restore-preview',
  requireAuth,
  requireLiveSuperAdmin,
  backupVerifyOrRestoreRateLimiter,
  BackupController.previewServerRestore
);
apiRouter.post(
  '/backups/:backupId/restore',
  requireAuth,
  requireLiveSuperAdmin,
  backupVerifyOrRestoreRateLimiter,
  BackupController.restoreServerBackup
);
apiRouter.delete(
  '/backups/:backupId',
  requireAuth,
  requireLiveSuperAdmin,
  backupMutationRateLimiter,
  BackupController.delete
);
