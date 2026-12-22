import Decimal from 'decimal.js';
import {
  UserListItem,
  AuthUser,
  Role,
  AccountGroupItem,
  AccountLedgerItem,
  JournalEntryItem,
  ContraEntryItem,
  CreateContraEntryRequest,
  UpdateContraEntryRequest,
  UpdateJournalEntryRequest,
  DeleteVoucherDraftResult,
  InvoiceItem,
  CustomerItem,
  PayrollPeriodItem,
  PayslipItem,
  BalanceType,
  TrialBalanceReport,
  TrialBalanceRow,
  LedgerStatementReport,
  LedgerStatementLine,
  ProfitAndLossReport,
  BalanceSheetReport,
  OpeningBalanceValidationResult,
  CashBankBookType,
  CashBankBookLine,
  CashBankBookEligibleLedger,
  CashBankBookReport,
  CustomerReceiptItem,
  CustomerReceiptLineItem,
  CreateCustomerReceiptRequest,
  ReceiptCreditEligibleLedgerItem,
  ReceiptLineType,
  ReceiptStatus,
  QuotationItem,
  CreateQuotationRequest,
  UpdateQuotationRequest,
  QuotationStatus,
  CreateCustomerRequest,
  DeleteCustomerResponse,
  UpdateCustomerRequest,
  CustomerDuplicateMatch,
  CreateInvoiceRequest,
  UpdateInvoiceRequest,
  CreateJournalEntryRequest,
  CreateAccountGroupRequest,
  CreateAccountLedgerRequest,
  SuggestedLedgerCodeResponse,
  JournalStatus,
  CompanyBankDetailsConfig,
  UpsertCompanyBankDetailsRequest,
  CompanyBankAccountItem,
  CreateCompanyBankAccountRequest,
  UpdateCompanyBankAccountRequest,
  PaymentVoucherCategory,
  PaymentVoucherEligibleLedgerItem,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
  PaymentVoucherLineItem,
  PaymentVoucherStatus,
  PaymentMethod,
  CreatePaymentVoucherRequest,
  UpdatePaymentVoucherRequest,
} from '../../shared/types.ts';
import { getDefaultAccountNature } from '../../shared/account-nature.ts';
import {
  getAllowedCodeRangeLabel,
  getDefaultRootCodeForType,
  suggestNextLedgerCode,
  validateLedgerCodeForGroup,
} from '../../shared/account-code.ts';
import {
  findDuplicateCustomers,
  formatCustomerBillingAddress,
  validateInlineCustomerInput,
  validateTaxRegistrationNumber,
} from '../../shared/customer-validation.ts';

/**
 * In-memory store for temporary preview demo data.
 * 
 * IMPORTANT:
 * - IN-MEMORY ONLY. Never sent to PostgreSQL.
 * - Cleared on browser page reload.
 * - Does NOT store real passwords.
 * - Used exclusively for UI exploration and workflow verification in Google AI Studio Preview.
 */

export const PREVIEW_ACCOUNT_GROUPS: AccountGroupItem[] = [
  {
    id: 'preview-grp-1000',
    companyId: 'preview-company-id',
    code: '1000',
    name: 'Assets',
    rootType: 'ASSET',
    parentGroupId: null,
    parentGroupName: null,
    isSystem: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-grp-2000',
    companyId: 'preview-company-id',
    code: '2000',
    name: 'Liabilities',
    rootType: 'LIABILITY',
    parentGroupId: null,
    parentGroupName: null,
    isSystem: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-grp-3000',
    companyId: 'preview-company-id',
    code: '3000',
    name: 'Equity',
    rootType: 'EQUITY',
    parentGroupId: null,
    parentGroupName: null,
    isSystem: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-grp-4000',
    companyId: 'preview-company-id',
    code: '4000',
    name: 'Income',
    rootType: 'INCOME',
    parentGroupId: null,
    parentGroupName: null,
    isSystem: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-grp-5000',
    companyId: 'preview-company-id',
    code: '5000',
    name: 'Expenses',
    rootType: 'EXPENSE',
    parentGroupId: null,
    parentGroupName: null,
    isSystem: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

export const PREVIEW_DEFAULT_CASH_LEDGER_ID = 'preview-ldr-1005';

export const PREVIEW_ACCOUNT_LEDGERS: AccountLedgerItem[] = [
  {
    id: 'preview-ldr-1010',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-1000',
    groupName: 'Assets',
    rootType: 'ASSET',
    code: '1010',
    name: 'Cash on Hand (Vault)',
    description: 'Petty cash and liquid currency reserves',
    currency: 'USD',
    isActive: true,
    openingBalance: '15000.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '15000.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: PREVIEW_DEFAULT_CASH_LEDGER_ID,
    companyId: 'preview-company-id',
    groupId: 'preview-grp-1000',
    groupName: 'Assets',
    rootType: 'ASSET',
    code: '1005',
    name: 'Cash',
    description: 'Company default Cash ledger',
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '0.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-1015',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-1000',
    groupName: 'Assets',
    rootType: 'ASSET',
    code: '1015',
    name: 'Petty Cash Register (Front Desk Till)',
    description: 'Front desk cash till and minor expense replenishment',
    currency: 'USD',
    isActive: true,
    openingBalance: '2500.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '2500.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-1020',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-1000',
    groupName: 'Assets',
    rootType: 'ASSET',
    code: '1020',
    name: 'Operating Bank Account (JPMorgan)',
    description: 'Main commercial checking account',
    currency: 'USD',
    isActive: true,
    openingBalance: '125000.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '125000.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-1025',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-1000',
    groupName: 'Assets',
    rootType: 'ASSET',
    code: '1025',
    name: 'Payroll Operating Bank (Silicon Valley Bank)',
    description: 'Dedicated compensation and statutory payroll clearing account',
    currency: 'USD',
    isActive: true,
    openingBalance: '50000.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '50000.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-1030',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-1000',
    groupName: 'Assets',
    rootType: 'ASSET',
    code: '1030',
    name: 'Accounts Receivable (Trade Debtors)',
    description: 'Unsettled customer sales invoices',
    currency: 'USD',
    isActive: true,
    openingBalance: '48500.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '48500.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-2010',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-2000',
    groupName: 'Liabilities',
    rootType: 'LIABILITY',
    code: '2010',
    name: 'Accounts Payable (Trade Creditors)',
    description: 'Vendor payables and supplier invoices',
    currency: 'USD',
    isActive: true,
    openingBalance: '26400.0000',
    openingBalanceType: 'CREDIT',
    currentBalance: '26400.0000',
    currentBalanceType: 'CREDIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-2020',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-2000',
    groupName: 'Liabilities',
    rootType: 'LIABILITY',
    code: '2020',
    name: 'Accrued Payroll & Salaries Payable',
    description: 'Withheld and accrued compensation payable',
    currency: 'USD',
    isActive: true,
    openingBalance: '32000.0000',
    openingBalanceType: 'CREDIT',
    currentBalance: '32000.0000',
    currentBalanceType: 'CREDIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-3010',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-3000',
    groupName: 'Equity',
    rootType: 'EQUITY',
    code: '3010',
    name: 'Shareholder Common Equity',
    description: 'Issued equity and founder contributions',
    currency: 'USD',
    isActive: true,
    openingBalance: '152500.0000',
    openingBalanceType: 'CREDIT',
    currentBalance: '152500.0000',
    currentBalanceType: 'CREDIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-4010',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-4000',
    groupName: 'Income',
    rootType: 'INCOME',
    code: '4010',
    name: 'Enterprise Software & Service Revenue',
    description: 'B2B recurring contract and milestone revenue',
    currency: 'USD',
    isActive: true,
    openingBalance: '68500.0000',
    openingBalanceType: 'CREDIT',
    currentBalance: '68500.0000',
    currentBalanceType: 'CREDIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-5010',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-5000',
    groupName: 'Expenses',
    rootType: 'EXPENSE',
    code: '5010',
    name: 'Staff Wages & Payroll Expenses',
    description: 'Monthly direct employee compensation',
    currency: 'USD',
    isActive: true,
    openingBalance: '32000.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '32000.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preview-ldr-5020',
    companyId: 'preview-company-id',
    groupId: 'preview-grp-5000',
    groupName: 'Expenses',
    rootType: 'EXPENSE',
    code: '5020',
    name: 'Cloud Infrastructure & Hosting',
    description: 'Production hosting, compute and storage',
    currency: 'USD',
    isActive: true,
    openingBalance: '6400.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '6400.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

export const PREVIEW_JOURNALS: JournalEntryItem[] = [
  {
    id: 'preview-jrn-1',
    companyId: 'preview-company-id',
    voucherNumber: 'JV-2026-0001',
    entryDate: '2026-01-15',
    narration: 'Opening balance capital contribution by founders',
    reference: 'REF-FOUNDERS-CAPITAL',
    status: 'POSTED',
    totalDebit: '100000.0000',
    totalCredit: '100000.0000',
    postedAt: '2026-01-15T10:00:00.000Z',
    postedByUserName: 'Preview Super Admin',
    createdAt: '2026-01-15T09:30:00.000Z',
    lines: [
      {
        id: 'line-1',
        ledgerId: 'preview-ldr-1020',
        ledgerCode: '1020',
        ledgerName: 'Operating Bank Account (JPMorgan)',
        lineNumber: 1,
        debit: '100000.0000',
        credit: '0.0000',
        description: 'Capital deposit into operating account',
      },
      {
        id: 'line-2',
        ledgerId: 'preview-ldr-3010',
        ledgerCode: '3010',
        ledgerName: 'Shareholder Common Equity',
        lineNumber: 2,
        debit: '0.0000',
        credit: '100000.0000',
        description: 'Initial common stock issue',
      },
    ],
  },
  {
    id: 'preview-jrn-2',
    companyId: 'preview-company-id',
    voucherNumber: 'JV-2026-0002',
    entryDate: '2026-01-31',
    narration: 'Monthly payroll expense accrual for January',
    reference: 'PAYROLL-JAN-2026',
    status: 'POSTED',
    totalDebit: '32000.0000',
    totalCredit: '32000.0000',
    postedAt: '2026-01-31T17:00:00.000Z',
    postedByUserName: 'Preview Super Admin',
    createdAt: '2026-01-31T16:00:00.000Z',
    lines: [
      {
        id: 'line-3',
        ledgerId: 'preview-ldr-5010',
        ledgerCode: '5010',
        ledgerName: 'Staff Wages & Payroll Expenses',
        lineNumber: 1,
        debit: '32000.0000',
        credit: '0.0000',
        description: 'Direct compensation expense accrual',
      },
      {
        id: 'line-4',
        ledgerId: 'preview-ldr-2020',
        ledgerCode: '2020',
        ledgerName: 'Accrued Payroll & Salaries Payable',
        lineNumber: 2,
        debit: '0.0000',
        credit: '32000.0000',
        description: 'Gross payroll obligations payable',
      },
    ],
  },
];

export const PREVIEW_CUSTOMERS: CustomerItem[] = [
  {
    id: 'preview-cust-1',
    companyId: 'preview-company-id',
    code: 'CUST-001',
    name: 'Apex Industrial Dynamics',
    email: 'billing@apexindustrial.example.com',
    phone: '+1 555-019-2831',
    address: '100 Enterprise Way, Industrial Park, Suite 400',
    taxId: 'US-EIN-987654321',
    currency: 'USD',
    paymentTermsDays: 30,
    receivableLedgerId: 'preview-ldr-1030',
    receivableLedgerName: 'Accounts Receivable (Trade Debtors)',
    isActive: true,
    createdAt: '2026-01-05T08:00:00.000Z',
    totalInvoiced: '34500.0000',
    totalPaid: '20000.0000',
    balanceDue: '14500.0000',
  },
  {
    id: 'preview-cust-2',
    companyId: 'preview-company-id',
    code: 'CUST-002',
    name: 'Global Logistics & Supply Co.',
    email: 'accounts@globallogistics.example.com',
    phone: '+1 555-014-9988',
    address: '742 Commerce Blvd, Bayview Logistics Hub',
    taxId: 'US-EIN-456789123',
    currency: 'USD',
    paymentTermsDays: 15,
    receivableLedgerId: 'preview-ldr-1030',
    receivableLedgerName: 'Accounts Receivable (Trade Debtors)',
    isActive: true,
    createdAt: '2026-01-10T09:00:00.000Z',
    totalInvoiced: '18000.0000',
    totalPaid: '18000.0000',
    balanceDue: '0.0000',
  },
];

export const PREVIEW_INVOICES: InvoiceItem[] = [
  {
    id: 'preview-inv-1',
    companyId: 'preview-company-id',
    invoiceNumber: 'INV-2026-0001',
    quotationId: null,
    customerId: 'preview-cust-1',
    customerName: 'Apex Industrial Dynamics',
    customerEmail: 'billing@apexindustrial.example.com',
    customerPhone: '+1 555-019-2831',
    customerAddress: '100 Enterprise Way, Industrial Park, Suite 400',
    customerTaxId: 'US-EIN-987654321',
    invoiceDate: '2026-02-01',
    dueDate: '2026-03-03',
    status: 'ISSUED',
    currency: 'USD',
    subtotal: '13500.0000',
    discountTotal: '0.0000',
    taxTotal: '1000.0000',
    total: '14500.0000',
    amountPaid: '0.0000',
    balanceDue: '14500.0000',
    notes: 'Standard enterprise billing terms apply.',
    terms: 'Payment is due within 30 days of invoice date.',
    documentTitle: 'Commercial Sales Invoice',
    journalEntryId: 'preview-jrn-inv-1',
    journalVoucherNumber: 'JV-2026-0003',
    issuedAt: '2026-02-01T10:00:00.000Z',
    issuedByUserName: 'Preview Super Admin',
    voidedAt: null,
    voidedByUserName: null,
    voidReason: null,
    createdByUserName: 'Preview Super Admin',
    createdAt: '2026-02-01T09:00:00.000Z',
    lines: [
      {
        id: 'line-inv-1',
        lineNumber: 1,
        itemDescription: 'CoreERP Enterprise License (Q1 2026)',
        quantity: '1',
        unitPrice: '13500.0000',
        discountAmount: '0.0000',
        taxRate: '7.4074',
        taxAmount: '1000.0000',
        lineTotal: '14500.0000',
        revenueLedgerId: 'preview-ldr-4010',
        revenueLedgerName: 'Enterprise Software & Service Revenue',
      },
    ],
  },
];

export const PREVIEW_RECEIPTS: CustomerReceiptItem[] = [
  {
    id: 'preview-rct-1',
    companyId: 'preview-company-id',
    receiptNumber: 'CR-2026-0001',
    receiptDate: '2026-01-20',
    customerId: 'preview-cust-1',
    customerName: 'Apex Industrial Dynamics',
    amount: '20000.0000',
    allocatedTotal: '20000.0000',
    unallocatedAmount: '0.0000',
    paymentMethod: 'BANK_TRANSFER',
    referenceNumber: 'WIRE-APEX-991',
    receivingLedgerId: 'preview-ldr-1020',
    receivingLedgerName: 'Operating Bank Account (JPMorgan)',
    receivableLedgerId: 'preview-ldr-1030',
    receivableLedgerName: 'Accounts Receivable (Trade Debtors)',
    journalEntryId: 'preview-jrn-rct-1',
    journalVoucherNumber: 'JV-2026-0004',
    status: 'POSTED',
    notes: 'Advance settlement of initial hardware invoice',
    voidedAt: null,
    voidedByUserName: null,
    voidReason: null,
    createdByUserName: 'Preview Super Admin',
    createdAt: '2026-01-20T11:00:00.000Z',
    allocations: [],
  },
];

export const PREVIEW_QUOTATIONS: QuotationItem[] = [
  {
    id: 'preview-qt-1',
    companyId: 'preview-company-id',
    quotationNumber: 'QT-2026-0001',
    customerId: 'preview-cust-1',
    customerName: 'Apex Industrial Dynamics',
    customerEmail: 'billing@apexindustrial.example.com',
    customerPhone: '+1 555-019-2831',
    customerAddress: '100 Enterprise Way, Industrial Park, Suite 400',
    quotationDate: '2026-01-15',
    validUntilDate: '2026-02-15',
    status: 'ACCEPTED',
    currency: 'USD',
    subtotal: '13500.0000',
    discountTotal: '0.0000',
    taxTotal: '1000.0000',
    total: '14500.0000',
    notes: 'Standard enterprise package proposal',
    terms: 'Valid for 30 days.',
    documentTitle: 'Commercial Proposal',
    convertedToInvoiceId: 'preview-inv-1',
    createdByUserName: 'Preview Super Admin',
    createdAt: '2026-01-15T09:30:00.000Z',
    lines: [
      {
        id: 'line-qt-1',
        lineNumber: 1,
        itemDescription: 'CoreERP Enterprise License (Q1 2026)',
        quantity: '1',
        unitPrice: '13500.0000',
        discountAmount: '0.0000',
        taxRate: '7.4074',
        taxAmount: '1000.0000',
        lineTotal: '14500.0000',
      },
    ],
  },
  {
    id: 'preview-qt-2',
    companyId: 'preview-company-id',
    quotationNumber: 'QT-2026-0002',
    customerId: 'preview-cust-2',
    customerName: 'Global Logistics & Supply Co.',
    customerEmail: 'accounts@globallogistics.example.com',
    customerPhone: '+1 555-014-9988',
    customerAddress: '742 Commerce Blvd, Bayview Logistics Hub',
    quotationDate: '2026-02-05',
    validUntilDate: '2026-03-05',
    status: 'DRAFT',
    currency: 'USD',
    subtotal: '8500.0000',
    discountTotal: '500.0000',
    taxTotal: '640.0000',
    total: '8640.0000',
    notes: 'Annual fleet and supply chain tracking module renewal',
    terms: 'Net 30 upon invoice.',
    documentTitle: 'Quotation',
    convertedToInvoiceId: null,
    createdByUserName: 'Preview Super Admin',
    createdAt: '2026-02-05T14:15:00.000Z',
    lines: [
      {
        id: 'line-qt-2',
        lineNumber: 1,
        itemDescription: 'Supply Chain Sync Extension',
        quantity: '1',
        unitPrice: '8500.0000',
        discountAmount: '500.0000',
        taxRate: '8.0000',
        taxAmount: '640.0000',
        lineTotal: '8640.0000',
      },
    ],
  },
];

export const PREVIEW_PAYROLL_PERIODS: PayrollPeriodItem[] = [
  {
    id: 'preview-pay-period-1',
    companyId: 'preview-company-id',
    month: 1,
    year: 2026,
    name: 'January 2026',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    status: 'POSTED',
    processedAt: '2026-01-31T15:00:00.000Z',
    postedAt: '2026-01-31T17:00:00.000Z',
    createdByUserId: 'preview-session-id',
    createdByUserName: 'Preview Super Admin',
    totalGross: '32000.0000',
    totalDeductions: '4800.0000',
    totalNet: '27200.0000',
    payslipsCount: 4,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-31T17:00:00.000Z',
  },
  {
    id: 'preview-pay-period-2',
    companyId: 'preview-company-id',
    month: 2,
    year: 2026,
    name: 'February 2026',
    startDate: '2026-02-01',
    endDate: '2026-02-28',
    status: 'DRAFT',
    processedAt: null,
    postedAt: null,
    createdByUserId: 'preview-session-id',
    createdByUserName: 'Preview Super Admin',
    totalGross: '32000.0000',
    totalDeductions: '4800.0000',
    totalNet: '27200.0000',
    payslipsCount: 4,
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
  },
];

export const PREVIEW_PAYSLIPS: PayslipItem[] = [
  {
    id: 'preview-ps-1',
    companyId: 'preview-company-id',
    payrollPeriodId: 'preview-pay-period-1',
    payrollPeriodName: 'January 2026',
    payrollPeriodMonth: 1,
    payrollPeriodYear: 2026,
    employeeId: 'preview-emp-1',
    employeeCode: 'EMP-001',
    employeeName: 'Sarah Jenkins',
    basicSalary: '6500.0000',
    allowances: '1000.0000',
    overtimePay: '0.0000',
    grossSalary: '7500.0000',
    deductions: '1125.0000',
    lossOfPayDeduction: '0.0000',
    netSalary: '6375.0000',
    status: 'PAID',
    paymentMethod: 'DIRECT_DEPOSIT',
    paymentDate: '2026-01-31',
    ledgerId: 'preview-ldr-5010',
    ledgerName: 'Staff Wages & Payroll Expenses',
    journalEntryId: 'preview-jrn-2',
    journalVoucherNumber: 'JV-2026-0002',
    notes: 'Regular January compensation',
    createdAt: '2026-01-31T15:00:00.000Z',
    updatedAt: '2026-01-31T17:00:00.000Z',
  },
];

const INITIAL_PREVIEW_ADMIN: UserListItem = {
  id: 'preview-session-id',
  companyId: 'preview-company-id',
  email: 'preview_admin@preview.local',
  fullName: 'Temporary Preview Account — Not a Real Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  lastLoginAt: new Date().toISOString(),
  createdAt: '2026-01-01T00:00:00.000Z',
  isPreviewUser: true,
  isDemoOnly: true,
};

export const INITIAL_PREVIEW_CONTRA_ENTRIES: ContraEntryItem[] = [
  {
    id: 'preview-contra-1',
    companyId: 'preview-company-id',
    voucherNumber: 'CV-2026-0001',
    idempotencyKey: null,
    entryDate: '2026-01-15',
    fiscalPeriodId: null,
    contraType: 'CASH_TO_BANK',
    sourceLedgerId: 'preview-ldr-1010',
    sourceLedgerName: 'Cash on Hand (Vault)',
    sourceLedgerCode: '1010',
    destinationLedgerId: 'preview-ldr-1020',
    destinationLedgerName: 'Operating Bank Account (JPMorgan)',
    destinationLedgerCode: '1020',
    amount: '5000.0000',
    reference: 'DEP-2026-004',
    narration: 'Deposit surplus vault cash into main operating checking account',
    status: 'POSTED',
    postedAt: '2026-01-15T14:30:00.000Z',
    postedByUserName: 'Preview Admin',
    reversedAt: null,
    reversedByUserName: null,
    reversalOfId: null,
    createdByUserName: 'Preview Admin',
    createdAt: '2026-01-15T14:30:00.000Z',
    lines: [
      {
        id: 'cv1-l1',
        ledgerId: 'preview-ldr-1020',
        ledgerName: 'Operating Bank Account (JPMorgan)',
        ledgerCode: '1020',
        lineNumber: 1,
        debit: '5000.0000',
        credit: '0.0000',
        description: 'Contra Transfer To: Operating Bank Account (JPMorgan)',
      },
      {
        id: 'cv1-l2',
        ledgerId: 'preview-ldr-1010',
        ledgerName: 'Cash on Hand (Vault)',
        ledgerCode: '1010',
        lineNumber: 2,
        debit: '0.0000',
        credit: '5000.0000',
        description: 'Contra Transfer From: Cash on Hand (Vault)',
      },
    ],
  },
  {
    id: 'preview-contra-2',
    companyId: 'preview-company-id',
    voucherNumber: 'CV-2026-0002',
    idempotencyKey: null,
    entryDate: '2026-01-22',
    fiscalPeriodId: null,
    contraType: 'BANK_TO_CASH',
    sourceLedgerId: 'preview-ldr-1020',
    sourceLedgerName: 'Operating Bank Account (JPMorgan)',
    sourceLedgerCode: '1020',
    destinationLedgerId: 'preview-ldr-1015',
    destinationLedgerName: 'Petty Cash Register (Front Desk Till)',
    destinationLedgerCode: '1015',
    amount: '750.0000',
    reference: 'CHK-88021',
    narration: 'Withdrawal from JPMorgan checking to replenish front desk petty cash',
    status: 'POSTED',
    postedAt: '2026-01-22T10:15:00.000Z',
    postedByUserName: 'Preview Admin',
    reversedAt: null,
    reversedByUserName: null,
    reversalOfId: null,
    createdByUserName: 'Preview Admin',
    createdAt: '2026-01-22T10:15:00.000Z',
    lines: [
      {
        id: 'cv2-l1',
        ledgerId: 'preview-ldr-1015',
        ledgerName: 'Petty Cash Register (Front Desk Till)',
        ledgerCode: '1015',
        lineNumber: 1,
        debit: '750.0000',
        credit: '0.0000',
        description: 'Contra Transfer To: Petty Cash Register (Front Desk Till)',
      },
      {
        id: 'cv2-l2',
        ledgerId: 'preview-ldr-1020',
        ledgerName: 'Operating Bank Account (JPMorgan)',
        ledgerCode: '1020',
        lineNumber: 2,
        debit: '0.0000',
        credit: '750.0000',
        description: 'Contra Transfer From: Operating Bank Account (JPMorgan)',
      },
    ],
  },
  {
    id: 'preview-contra-3',
    companyId: 'preview-company-id',
    voucherNumber: 'CV-2026-0003',
    idempotencyKey: null,
    entryDate: '2026-02-01',
    fiscalPeriodId: null,
    contraType: 'BANK_TO_BANK',
    sourceLedgerId: 'preview-ldr-1020',
    sourceLedgerName: 'Operating Bank Account (JPMorgan)',
    sourceLedgerCode: '1020',
    destinationLedgerId: 'preview-ldr-1025',
    destinationLedgerName: 'Payroll Operating Bank (Silicon Valley Bank)',
    destinationLedgerCode: '1025',
    amount: '25000.0000',
    reference: 'WIRE-99214',
    narration: 'Internal wire transfer to fund upcoming mid-month payroll',
    status: 'DRAFT',
    postedAt: null,
    postedByUserName: null,
    reversedAt: null,
    reversedByUserName: null,
    reversalOfId: null,
    createdByUserName: 'Preview Admin',
    createdAt: '2026-02-01T09:00:00.000Z',
    lines: [
      {
        id: 'cv3-l1',
        ledgerId: 'preview-ldr-1025',
        ledgerName: 'Payroll Operating Bank (Silicon Valley Bank)',
        ledgerCode: '1025',
        lineNumber: 1,
        debit: '25000.0000',
        credit: '0.0000',
        description: 'Contra Transfer To: Payroll Operating Bank (Silicon Valley Bank)',
      },
      {
        id: 'cv3-l2',
        ledgerId: 'preview-ldr-1020',
        ledgerName: 'Operating Bank Account (JPMorgan)',
        ledgerCode: '1020',
        lineNumber: 2,
        debit: '0.0000',
        credit: '25000.0000',
        description: 'Contra Transfer From: Operating Bank Account (JPMorgan)',
      },
    ],
  },
];

class PreviewUserStore {
  private users: UserListItem[] = [{ ...INITIAL_PREVIEW_ADMIN }];

  /**
   * Retrieves preview users with optional search and role filtering.
   */
  getPreviewUsers(filter?: { search?: string; role?: Role | '' }): UserListItem[] {
    let result = [...this.users];

    if (filter?.search) {
      const q = filter.search.toLowerCase().trim();
      result = result.filter(
        (u) =>
          u.fullName.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q)
      );
    }

    if (filter?.role) {
      result = result.filter((u) => u.role === filter.role);
    }

    return result;
  }

  /**
   * Creates an in-memory preview demo user.
   * Never calls the real backend user creation API.
   * Does NOT store real passwords.
   */
  createPreviewUser(input: {
    fullName: string;
    email: string;
    role: Role;
    isActive?: boolean;
    employeeId?: string;
  }): UserListItem {
    const trimmedEmail = input.email.trim().toLowerCase();
    const trimmedName = input.fullName.trim();

    // Check duplicate within preview store
    const existing = this.users.find(
      (u) =>
        u.email.toLowerCase() === trimmedEmail ||
        u.email.toLowerCase() === `${trimmedEmail}@preview.local`
    );

    if (existing) {
      const err = new Error(`A preview demo account with identifier "${trimmedEmail}" already exists in memory.`);
      throw err;
    }

    const newUser: UserListItem = {
      id: `preview-user-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      companyId: 'preview-company-id',
      email: trimmedEmail,
      fullName: trimmedName,
      role: input.role,
      isActive: input.isActive !== undefined ? input.isActive : true,
      lastLoginAt: null,
      createdAt: new Date().toISOString(),
      isPreviewUser: true,
      isDemoOnly: true,
    };

    // Prepend after root preview admin
    this.users = [this.users[0], newUser, ...this.users.slice(1)];
    return newUser;
  }

  /**
   * Updates a preview user's role in memory
   */
  updatePreviewUserRole(id: string, role: Role): UserListItem | null {
    const idx = this.users.findIndex((u) => u.id === id);
    if (idx === -1) return null;

    const updated = { ...this.users[idx], role };
    this.users[idx] = updated;
    return updated;
  }

  /**
   * Updates a preview user's active status in memory
   */
  updatePreviewUserStatus(id: string, isActive: boolean): UserListItem | null {
    const idx = this.users.findIndex((u) => u.id === id);
    if (idx === -1) return null;

    const updated = { ...this.users[idx], isActive };
    this.users[idx] = updated;
    return updated;
  }

  /**
   * Finds a preview user by username, email, or ID
   */
  findPreviewUser(identifier: string): UserListItem | undefined {
    const clean = identifier.trim().toLowerCase();
    return this.users.find(
      (u) =>
        u.id === clean ||
        u.email.toLowerCase() === clean ||
        u.email.toLowerCase().split('@')[0] === clean
    );
  }

  /**
   * Generates a restricted mock AuthUser object for preview exploration.
   * Always sets isPreview: true to enforce read-only exploration.
   */
  createMockAuthUser(previewUser: UserListItem): AuthUser {
    const isSuperAdmin = previewUser.role === 'SUPER_ADMIN';
    const isAdmin = previewUser.role === 'ADMIN';
    const isViceAdmin = previewUser.role === 'VICE_ADMIN';
    const canViewBilling = isSuperAdmin || isAdmin || isViceAdmin;
    return {
      id: previewUser.id,
      userId: previewUser.id,
      companyId: previewUser.companyId,
      email: previewUser.email,
      fullName: `${previewUser.fullName} (Preview Demo Account)`,
      role: previewUser.role,
      isActive: previewUser.isActive,
      tokenVersion: 1,
      isPreview: true,
      effectivePermissions: {
        COMPANY: { VIEW: true, EDIT: isSuperAdmin || isAdmin },
        ACCOUNTING: { VIEW: canViewBilling, CREATE: isSuperAdmin || isAdmin, EDIT: isSuperAdmin || isAdmin },
        INVOICE: { VIEW: canViewBilling, CREATE: isSuperAdmin || isAdmin, EDIT: isSuperAdmin || isAdmin },
        QUOTATION: {
          VIEW: canViewBilling,
          CREATE: isSuperAdmin || isAdmin,
          EDIT: isSuperAdmin || isAdmin,
          APPROVE: isSuperAdmin || isAdmin,
          DELETE: isSuperAdmin,
        },
        RECEIPT: { VIEW: canViewBilling, CREATE: isSuperAdmin || isAdmin },
        PAYMENT_VOUCHER: { VIEW: canViewBilling, CREATE: isSuperAdmin || isAdmin, EDIT: isSuperAdmin || isAdmin, APPROVE: isSuperAdmin || isAdmin },
      },
    };
  }

  private companySettings = {
    salesInvoiceEnabled: true,
  };

  /**
   * Retrieves preview company settings in memory
   */
  getCompanySettings(): { salesInvoiceEnabled: boolean } {
    return { ...this.companySettings };
  }

  /**
   * Sets sales invoice enabled toggle in preview mode memory
   */
  setSalesInvoiceEnabled(enabled: boolean): void {
    this.companySettings.salesInvoiceEnabled = enabled;
  }

  private companyBankDetails: {
    accountHolderName: string;
    bankName: string;
    accountNumber: string;
    ifscCode: string;
    branchName: string;
    upiId: string | null;
    updatedAt: string;
  } | null = null;

  private maskPreviewAccountNumber(raw: string): string {
    const clean = raw.replace(/\s+/g, '');
    if (clean.length <= 4) return '****';
    return `${'*'.repeat(Math.max(4, clean.length - 4))}${clean.slice(-4)}`;
  }

  private maskPreviewUpiId(raw: string | null): string | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    const atIndex = trimmed.indexOf('@');
    if (atIndex <= 0) return '****';
    const local = trimmed.slice(0, atIndex);
    const domain = trimmed.slice(atIndex);
    const prefix = local.length <= 2 ? `${local.charAt(0)}*` : `${local.slice(0, 2)}***`;
    return `${prefix}${domain}`;
  }

  getCompanyBankDetails(mode: 'admin' | 'print' = 'admin'): CompanyBankDetailsConfig | null {
    if (!this.companyBankDetails) return null;
    const item = this.companyBankDetails;
    return {
      accountHolderName: item.accountHolderName,
      bankName: item.bankName,
      ...(mode === 'print' ? { accountNumber: item.accountNumber } : {}),
      accountNumberMasked: this.maskPreviewAccountNumber(item.accountNumber),
      hasAccountNumber: Boolean(item.accountNumber),
      ifscCode: item.ifscCode,
      branchName: item.branchName,
      ...(mode === 'print' ? { upiId: item.upiId } : {}),
      upiIdMasked: this.maskPreviewUpiId(item.upiId),
      hasUpiId: Boolean(item.upiId),
      updatedAt: item.updatedAt,
      source: 'COMPANY_BANK_DETAILS_V1',
    };
  }

  upsertCompanyBankDetails(input: UpsertCompanyBankDetailsRequest): CompanyBankDetailsConfig {
    const accountHolderName = input.accountHolderName.trim();
    const bankName = input.bankName.trim();
    const branchName = input.branchName.trim();
    const ifscCode = input.ifscCode.trim().toUpperCase();
    const rawAccountNumber =
      input.accountNumber && input.accountNumber.trim().length > 0
        ? input.accountNumber.trim()
        : this.companyBankDetails?.accountNumber || '';
    const accountNumber = rawAccountNumber.replace(/\s+/g, '');
    const upiId =
      input.upiId === undefined
        ? this.companyBankDetails?.upiId ?? null
        : input.upiId === null || input.upiId.trim() === ''
        ? null
        : input.upiId.trim();

    if (!accountHolderName) throw new Error('Account Holder Name is required.');
    if (!bankName) throw new Error('Bank Name is required.');
    if (!accountNumber || !/^[A-Za-z0-9-]{6,34}$/.test(accountNumber)) {
      throw new Error('Account Number must be 6 to 34 alphanumeric characters (hyphens allowed).');
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscCode)) {
      throw new Error('IFSC Code must match the 11-character Indian IFSC format (e.g., HDFC0001234).');
    }
    if (!branchName) throw new Error('Branch Name is required.');

    this.companyBankDetails = {
      accountHolderName,
      bankName,
      accountNumber,
      ifscCode,
      branchName,
      upiId,
      updatedAt: new Date().toISOString(),
    };
    return this.getCompanyBankDetails('admin')!;
  }

  deleteCompanyBankDetails(): void {
    this.companyBankDetails = null;
  }

  private companyBankAccounts: CompanyBankAccountItem[] = [
    {
      id: 'preview-bank-1',
      companyId: 'preview-company-id',
      bankName: 'Primary Operating Bank',
      accountHolderName: 'CoreERP Preview Sandbox',
      accountNumber: '•••• •••• 4821',
      routingCode: '•••••0042',
      branchName: 'Main Commercial Branch',
      swiftBic: 'COREUS33',
      iban: null,
      upiId: null,
      accountType: 'CURRENT',
      currency: 'USD',
      isDefault: true,
      isActive: true,
      showOnInvoices: true,
      showOnQuotations: false,
      ledgerId: 'preview-ldr-1020',
      ledgerCode: '1020',
      ledgerName: 'Bank Operating Account',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  private resolvePreviewBankLedger(ledgerId?: string | null): {
    ledgerId: string | null;
    ledgerCode: string | null;
    ledgerName: string | null;
  } {
    if (!ledgerId || !ledgerId.trim()) {
      return { ledgerId: null, ledgerCode: null, ledgerName: null };
    }
    const ledger = this.accountLedgers.find((l) => l.id === ledgerId.trim());
    if (!ledger || !ledger.isActive || ledger.rootType !== 'ASSET') {
      throw new Error('Selected General Ledger must be an active ASSET account.');
    }
    if (/\b(receivable|debtor)\b/i.test(ledger.name)) {
      throw new Error('Receivable/debtor ledgers cannot be mapped to a company bank account.');
    }
    return {
      ledgerId: ledger.id,
      ledgerCode: ledger.code ?? null,
      ledgerName: ledger.name,
    };
  }

  getCompanyBankAccounts(isActive?: boolean): CompanyBankAccountItem[] {
    const items =
      isActive === undefined
        ? [...this.companyBankAccounts]
        : this.companyBankAccounts.filter((b) => b.isActive === isActive);
    return items.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  createCompanyBankAccount(input: CreateCompanyBankAccountRequest): CompanyBankAccountItem {
    if (!input.bankName?.trim()) throw new Error('bankName is required.');
    if (!input.accountHolderName?.trim()) throw new Error('accountHolderName is required.');
    if (!input.accountNumber?.trim()) throw new Error('accountNumber is required.');

    const ledgerMeta = this.resolvePreviewBankLedger(input.ledgerId);
    const shouldBeDefault = Boolean(input.isDefault);
    if (shouldBeDefault) {
      this.companyBankAccounts = this.companyBankAccounts.map((b) => ({ ...b, isDefault: false }));
    }
    const now = new Date().toISOString();
    const created: CompanyBankAccountItem = {
      id: `preview-bank-${Date.now()}`,
      companyId: 'preview-company-id',
      bankName: input.bankName.trim(),
      accountHolderName: input.accountHolderName.trim(),
      accountNumber: this.maskPreviewAccountNumber(input.accountNumber.trim()),
      routingCode: input.routingCode ? `•••••${input.routingCode.trim().slice(-4)}` : null,
      branchName: input.branchName?.trim() || null,
      swiftBic: input.swiftBic?.trim().toUpperCase() || null,
      iban: input.iban ? `•••• •••• ${input.iban.trim().slice(-4)}` : null,
      upiId: this.maskPreviewUpiId(input.upiId),
      accountType: input.accountType?.trim() || null,
      currency: (input.currency || 'USD').trim().toUpperCase(),
      isDefault: shouldBeDefault,
      isActive: true,
      showOnInvoices: input.showOnInvoices ?? true,
      showOnQuotations: input.showOnQuotations ?? false,
      ...ledgerMeta,
      createdAt: now,
      updatedAt: now,
    };
    this.companyBankAccounts = [created, ...this.companyBankAccounts];
    return created;
  }

  updateCompanyBankAccount(
    id: string,
    input: UpdateCompanyBankAccountRequest
  ): CompanyBankAccountItem {
    const idx = this.companyBankAccounts.findIndex((b) => b.id === id);
    if (idx === -1) throw new Error('Bank account not found.');
    const existing = this.companyBankAccounts[idx];
    const ledgerMeta =
      input.ledgerId !== undefined
        ? this.resolvePreviewBankLedger(input.ledgerId)
        : {
            ledgerId: existing.ledgerId ?? null,
            ledgerCode: existing.ledgerCode ?? null,
            ledgerName: existing.ledgerName ?? null,
          };

    if (input.isDefault === false && existing.isDefault) {
      throw new Error('Cannot unset the active default account directly. Please designate another account as default.');
    }
    if (input.isDefault === true) {
      this.companyBankAccounts = this.companyBankAccounts.map((b) => ({ ...b, isDefault: false }));
    }

    const updated: CompanyBankAccountItem = {
      ...existing,
      ...(input.bankName !== undefined ? { bankName: input.bankName.trim() } : {}),
      ...(input.accountHolderName !== undefined ? { accountHolderName: input.accountHolderName.trim() } : {}),
      ...(input.accountNumber !== undefined && input.accountNumber.trim()
        ? { accountNumber: this.maskPreviewAccountNumber(input.accountNumber.trim()) }
        : {}),
      ...(input.routingCode !== undefined
        ? { routingCode: input.routingCode ? `•••••${input.routingCode.trim().slice(-4)}` : null }
        : {}),
      ...(input.branchName !== undefined ? { branchName: input.branchName?.trim() || null } : {}),
      ...(input.swiftBic !== undefined ? { swiftBic: input.swiftBic?.trim().toUpperCase() || null } : {}),
      ...(input.iban !== undefined
        ? { iban: input.iban ? `•••• •••• ${input.iban.trim().slice(-4)}` : null }
        : {}),
      ...(input.upiId !== undefined ? { upiId: this.maskPreviewUpiId(input.upiId) } : {}),
      ...(input.accountType !== undefined ? { accountType: input.accountType?.trim() || null } : {}),
      ...(input.currency !== undefined ? { currency: input.currency.trim().toUpperCase() } : {}),
      ...(input.isDefault === true ? { isDefault: true, isActive: true } : {}),
      ...(input.showOnInvoices !== undefined ? { showOnInvoices: input.showOnInvoices } : {}),
      ...(input.showOnQuotations !== undefined ? { showOnQuotations: input.showOnQuotations } : {}),
      ...ledgerMeta,
      updatedAt: new Date().toISOString(),
    };
    this.companyBankAccounts[idx] = updated;
    return updated;
  }

  setDefaultCompanyBankAccount(id: string): CompanyBankAccountItem {
    const existing = this.companyBankAccounts.find((b) => b.id === id);
    if (!existing) throw new Error('Bank account not found.');
    if (!existing.isActive) {
      throw new Error('Cannot designate an inactive bank account as default. Activate it first.');
    }
    this.companyBankAccounts = this.companyBankAccounts.map((b) => ({
      ...b,
      isDefault: b.id === id,
      updatedAt: b.id === id ? new Date().toISOString() : b.updatedAt,
    }));
    return this.companyBankAccounts.find((b) => b.id === id)!;
  }

  updateCompanyBankAccountStatus(id: string, isActive: boolean): CompanyBankAccountItem {
    const idx = this.companyBankAccounts.findIndex((b) => b.id === id);
    if (idx === -1) throw new Error('Bank account not found.');
    const existing = this.companyBankAccounts[idx];
    if (!isActive && existing.isDefault && existing.isActive) {
      throw new Error('Cannot deactivate the active default bank account. Please designate another active account as default before deactivating this account.');
    }
    const updated: CompanyBankAccountItem = {
      ...existing,
      isActive,
      updatedAt: new Date().toISOString(),
    };
    this.companyBankAccounts[idx] = updated;
    return updated;
  }

  deleteCompanyBankAccount(id: string): { success: boolean; id: string } {
    const existing = this.companyBankAccounts.find((b) => b.id === id);
    if (!existing) throw new Error('Bank account not found.');
    if (existing.isDefault) {
      throw new Error('Cannot delete the default bank account. Please designate another account as default first.');
    }
    this.companyBankAccounts = this.companyBankAccounts.filter((b) => b.id !== id);
    return { success: true, id };
  }

  setCompanySettings(settings: Partial<{ salesInvoiceEnabled: boolean }>): void {
    this.companySettings = { ...this.companySettings, ...settings };
  }

  private contraEntries: ContraEntryItem[] = [...INITIAL_PREVIEW_CONTRA_ENTRIES];
  private journals: JournalEntryItem[] = [...PREVIEW_JOURNALS];
  private customers: CustomerItem[] = [...PREVIEW_CUSTOMERS];
  private invoices: InvoiceItem[] = [...PREVIEW_INVOICES];
  private receipts: CustomerReceiptItem[] = [...PREVIEW_RECEIPTS];
  private quotations: QuotationItem[] = [...PREVIEW_QUOTATIONS];
  private accountGroups: AccountGroupItem[] = [...PREVIEW_ACCOUNT_GROUPS];
  private accountLedgers: AccountLedgerItem[] = [...PREVIEW_ACCOUNT_LEDGERS];
  private paymentVouchers: PaymentVoucherItem[] = [
    {
      id: 'preview-pv-1',
      companyId: 'preview-company-id',
      voucherNumber: 'PV-2026-00001',
      voucherDate: '2026-02-10',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: 'preview-ldr-2010',
      paidToLedgerCode: '2010',
      paidToLedgerName: 'Accounts Payable (Trade Creditors)',
      bankAccountId: 'preview-bank-1',
      bankAccountName: 'Primary Operating Bank',
      bankAccountMaskedNumber: '•••• •••• 4821',
      paymentFromLedgerId: 'preview-ldr-1020',
      paymentFromLedgerCode: '1020',
      paymentFromLedgerName: 'Operating Bank Account (JPMorgan)',
      currency: 'USD',
      amount: '1500.0000',
      supportsOutstandingBalance: true,
      outstandingBalanceSnapshot: '26400.0000',
      currentOutstandingBalance: '26400.0000',
      settlementAmount: '1500.0000',
      excessAdvanceAmount: '0.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'PREVIEW-UTR-001',
      narration: 'Preview supplier payable settlement (draft created by demo maker for four-eyes verification)',
      status: 'DRAFT',
      createdByUserId: 'preview-demo-maker',
      createdByUserName: 'Preview Maker Clerk',
      createdAt: '2026-02-10T09:00:00.000Z',
      updatedAt: '2026-02-10T09:00:00.000Z',
    },
  ];

  getContraEntries(filters?: {
    status?: string;
    search?: string;
    fromDate?: string;
    toDate?: string;
  }): ContraEntryItem[] {
    let result = [...this.contraEntries];
    if (filters?.status && filters.status !== 'ALL') {
      result = result.filter((c) => c.status === filters.status);
    }
    if (filters?.search) {
      const q = filters.search.toLowerCase().trim();
      result = result.filter(
        (c) =>
          c.voucherNumber.toLowerCase().includes(q) ||
          c.narration.toLowerCase().includes(q) ||
          (c.reference && c.reference.toLowerCase().includes(q))
      );
    }
    return result;
  }

  getContraEntryById(id: string): ContraEntryItem | undefined {
    return this.contraEntries.find((c) => c.id === id);
  }

  private buildPreviewContraLines(
    input: Pick<
      CreateContraEntryRequest,
      | 'sourceLedgerId'
      | 'destinationLedgerId'
      | 'amount'
      | 'sourceDescription'
      | 'destinationDescription'
      | 'lines'
      | 'contraType'
    >
  ) {
    const allLedgers = [...this.accountLedgers, ...PREVIEW_ACCOUNT_LEDGERS];
    const findLedger = (id: string) => allLedgers.find((l) => l.id === id);

    const hasLines = Array.isArray(input.lines) && input.lines.length > 0;
    const rawLines = hasLines
      ? input.lines!
      : [
          {
            ledgerId: input.destinationLedgerId || '',
            debit: input.amount || '0',
            credit: '0',
            description: input.destinationDescription ?? null,
          },
          {
            ledgerId: input.sourceLedgerId || '',
            debit: '0',
            credit: input.amount || '0',
            description: input.sourceDescription ?? null,
          },
        ];

    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);
    const lines = rawLines.map((l, idx) => {
      const d = new Decimal(l.debit || '0');
      const c = new Decimal(l.credit || '0');
      totalDebit = totalDebit.plus(d);
      totalCredit = totalCredit.plus(c);
      const ledger = findLedger(l.ledgerId);
      const trimmedDesc =
        typeof l.description === 'string' && l.description.trim().length > 0
          ? l.description.trim()
          : null;
      return {
        id: `line-${Date.now()}-${idx + 1}`,
        ledgerId: l.ledgerId,
        ledgerName: ledger?.name || 'Cash/Bank Account',
        ledgerCode: ledger?.code || null,
        lineNumber: idx + 1,
        debit: d.toFixed(4),
        credit: c.toFixed(4),
        description: trimmedDesc,
      };
    });

    if (!totalDebit.gt(0) || !totalDebit.equals(totalCredit)) {
      throw new Error('Contra voucher is out of balance: Total Debit must equal Total Credit.');
    }

    const debitLines = lines.filter((l) => new Decimal(l.debit).gt(0));
    const creditLines = lines.filter((l) => new Decimal(l.credit).gt(0));
    const firstDebit = debitLines[0];
    const firstCredit = creditLines[0];

    const classifyPreview = (name: string) =>
      /\b(cash|petty|vault|till|drawer)\b/i.test(name) ? 'CASH' : 'BANK';
    const srcSet = new Set(creditLines.map((l) => classifyPreview(l.ledgerName)));
    const dstSet = new Set(debitLines.map((l) => classifyPreview(l.ledgerName)));
    let contraType: ContraEntryItem['contraType'] = input.contraType || 'INTERNAL_TRANSFER';
    if (!input.contraType && srcSet.size === 1 && dstSet.size === 1) {
      const [s] = Array.from(srcSet);
      const [d] = Array.from(dstSet);
      if (s === 'CASH' && d === 'BANK') contraType = 'CASH_TO_BANK';
      else if (s === 'BANK' && d === 'CASH') contraType = 'BANK_TO_CASH';
      else if (s === 'BANK' && d === 'BANK') contraType = 'BANK_TO_BANK';
      else if (s === 'CASH' && d === 'CASH') contraType = 'CASH_TO_CASH';
    }

    return {
      lines,
      totalStr: totalDebit.toFixed(4),
      firstDebit,
      firstCredit,
      sourceLineCount: creditLines.length,
      destinationLineCount: debitLines.length,
      contraType,
    };
  }

  createContraEntry(input: CreateContraEntryRequest, user?: AuthUser | null): ContraEntryItem {
    const seq = (this.contraEntries.length + 1).toString().padStart(4, '0');
    const year = new Date(input.entryDate).getFullYear() || 2026;
    const voucherNumber = `CV-${year}-${seq}`;

    const built = this.buildPreviewContraLines(input);
    const now = new Date().toISOString();
    const shouldAutoPost = Boolean(input.autoPost);

    const newEntry: ContraEntryItem = {
      id: `preview-contra-${Date.now()}`,
      companyId: 'preview-company-id',
      voucherNumber,
      idempotencyKey: input.idempotencyKey || null,
      entryDate: input.entryDate,
      fiscalPeriodId: input.fiscalPeriodId || null,
      contraType: built.contraType,
      sourceLedgerId: built.firstCredit?.ledgerId || '',
      sourceLedgerName: built.firstCredit?.ledgerName || 'Cash/Bank Source',
      sourceLedgerCode: built.firstCredit?.ledgerCode || null,
      destinationLedgerId: built.firstDebit?.ledgerId || '',
      destinationLedgerName: built.firstDebit?.ledgerName || 'Cash/Bank Destination',
      destinationLedgerCode: built.firstDebit?.ledgerCode || null,
      sourceLineCount: built.sourceLineCount,
      destinationLineCount: built.destinationLineCount,
      amount: built.totalStr,
      totalDebit: built.totalStr,
      totalCredit: built.totalStr,
      reference: input.reference?.trim() || null,
      narration:
        input.narration?.trim() ||
        `Internal Contra Transfer (${built.contraType.replace(/_/g, ' ')}): ${built.firstCredit?.ledgerName || 'source'} to ${built.firstDebit?.ledgerName || 'destination'}`,
      status: shouldAutoPost ? 'POSTED' : 'DRAFT',
      postedAt: shouldAutoPost ? now : null,
      postedByUserName: shouldAutoPost ? (user?.fullName || 'Preview Admin') : null,
      reversedAt: null,
      reversedByUserName: null,
      reversalOfId: null,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: now,
      lines: built.lines,
    };

    this.contraEntries = [newEntry, ...this.contraEntries];
    return newEntry;
  }

  updateContraDraft(id: string, input: UpdateContraEntryRequest): ContraEntryItem {
    const idx = this.contraEntries.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error('Contra voucher not found.');
    }
    const existing = this.contraEntries[idx];
    if (existing.status !== 'DRAFT') {
      throw new Error(`Only DRAFT contra vouchers can be edited. Current status: ${existing.status}.`);
    }
    const built = this.buildPreviewContraLines(input);
    const updated: ContraEntryItem = {
      ...existing,
      entryDate: input.entryDate,
      fiscalPeriodId: input.fiscalPeriodId ?? existing.fiscalPeriodId ?? null,
      contraType: built.contraType,
      sourceLedgerId: built.firstCredit?.ledgerId || '',
      sourceLedgerName: built.firstCredit?.ledgerName || 'Cash/Bank Source',
      sourceLedgerCode: built.firstCredit?.ledgerCode || null,
      destinationLedgerId: built.firstDebit?.ledgerId || '',
      destinationLedgerName: built.firstDebit?.ledgerName || 'Cash/Bank Destination',
      destinationLedgerCode: built.firstDebit?.ledgerCode || null,
      sourceLineCount: built.sourceLineCount,
      destinationLineCount: built.destinationLineCount,
      amount: built.totalStr,
      totalDebit: built.totalStr,
      totalCredit: built.totalStr,
      reference: input.reference?.trim() || null,
      narration:
        input.narration?.trim() ||
        `Internal Contra Transfer (${built.contraType.replace(/_/g, ' ')}): ${built.firstCredit?.ledgerName || 'source'} to ${built.firstDebit?.ledgerName || 'destination'}`,
      lines: built.lines,
    };
    this.contraEntries[idx] = updated;
    return updated;
  }

  deleteContraDraft(id: string): DeleteVoucherDraftResult {
    const idx = this.contraEntries.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error('Contra voucher not found.');
    }
    const existing = this.contraEntries[idx];
    if (existing.status !== 'DRAFT') {
      throw new Error(`Only DRAFT contra vouchers can be deleted. Current status: ${existing.status}.`);
    }
    this.contraEntries = this.contraEntries.filter((c) => c.id !== id);
    return {
      deleted: true,
      id: existing.id,
      voucherNumber: existing.voucherNumber,
    };
  }

  postContraEntry(id: string, user?: AuthUser | null): ContraEntryItem | null {
    const idx = this.contraEntries.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    const now = new Date().toISOString();
    const updated = {
      ...this.contraEntries[idx],
      status: 'POSTED' as const,
      postedAt: now,
      postedByUserName: user?.fullName || 'Preview Admin',
    };
    this.contraEntries[idx] = updated;
    return updated;
  }

  reverseContraEntry(
    id: string,
    reason: string,
    user?: AuthUser | null
  ): { original: ContraEntryItem; reversal: ContraEntryItem } | null {
    const idx = this.contraEntries.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    const original = this.contraEntries[idx];
    const now = new Date().toISOString();
    const year = new Date().getFullYear();
    const seq = (this.contraEntries.length + 1).toString().padStart(4, '0');
    const reversalVoucherNumber = `CV-${year}-${seq}`;

    const invertedLines = original.lines.map((line, i) => ({
      id: `rev-line-${Date.now()}-${i + 1}`,
      ledgerId: line.ledgerId,
      ledgerName: line.ledgerName,
      ledgerCode: line.ledgerCode ?? null,
      lineNumber: i + 1,
      debit: line.credit,
      credit: line.debit,
      description: line.description
        ? `Reversal of ${original.voucherNumber} line ${line.lineNumber}: ${line.description}`
        : `Reversal of ${original.voucherNumber} line ${line.lineNumber}`,
    }));

    const reversal: ContraEntryItem = {
      id: `preview-contra-${Date.now()}`,
      companyId: 'preview-company-id',
      voucherNumber: reversalVoucherNumber,
      idempotencyKey: null,
      entryDate: now.split('T')[0],
      fiscalPeriodId: original.fiscalPeriodId,
      contraType: original.contraType,
      sourceLedgerId: original.destinationLedgerId,
      sourceLedgerName: original.destinationLedgerName,
      sourceLedgerCode: original.destinationLedgerCode,
      destinationLedgerId: original.sourceLedgerId,
      destinationLedgerName: original.sourceLedgerName,
      destinationLedgerCode: original.sourceLedgerCode,
      sourceLineCount: original.destinationLineCount ?? 1,
      destinationLineCount: original.sourceLineCount ?? 1,
      amount: original.amount,
      totalDebit: original.amount,
      totalCredit: original.amount,
      reference: `REV-${original.voucherNumber}`,
      narration: `Reversal of Contra Voucher ${original.voucherNumber}. Reason: ${reason}`,
      status: 'POSTED',
      postedAt: now,
      postedByUserName: user?.fullName || 'Preview Admin',
      reversedAt: null,
      reversedByUserName: null,
      reversalOfId: original.id,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: now,
      lines: invertedLines,
    };

    const updatedOriginal = {
      ...original,
      status: 'REVERSED' as const,
      reversedAt: now,
      reversedByUserName: user?.fullName || 'Preview Admin',
    };

    this.contraEntries[idx] = updatedOriginal;
    this.contraEntries = [reversal, ...this.contraEntries];
    return { original: updatedOriginal, reversal };
  }

  // ==========================================
  // In-Memory Chart of Accounts (Preview Exploration)
  // ==========================================

  getAccountGroups(): AccountGroupItem[] {
    return [...this.accountGroups];
  }

  createAccountGroup(input: CreateAccountGroupRequest): AccountGroupItem {
    const parentGroup = input.parentGroupId
      ? this.accountGroups.find((g) => g.id === input.parentGroupId)
      : null;
    const newGroup: AccountGroupItem = {
      id: `preview-grp-${Date.now()}`,
      companyId: 'preview-company-id',
      code: input.code.trim(),
      name: input.name.trim(),
      rootType: input.rootType,
      parentGroupId: input.parentGroupId || null,
      parentGroupName: parentGroup ? parentGroup.name : null,
      isSystem: false,
      createdAt: new Date().toISOString(),
    };
    this.accountGroups = [...this.accountGroups, newGroup];
    return newGroup;
  }

  getAccountLedgers(filter?: {
    rootType?: string;
    isActive?: boolean;
    search?: string;
  }): AccountLedgerItem[] {
    let result = [...this.accountLedgers];
    if (filter?.rootType) {
      result = result.filter((l) => l.rootType === filter.rootType);
    }
    if (filter?.isActive !== undefined) {
      result = result.filter((l) => l.isActive === filter.isActive);
    }
    if (filter?.search) {
      const q = filter.search.toLowerCase().trim();
      result = result.filter(
        (l) =>
          l.name.toLowerCase().includes(q) ||
          (l.code && l.code.toLowerCase().includes(q))
      );
    }
    return result;
  }

  suggestAccountLedgerCode(groupId: string): SuggestedLedgerCodeResponse {
    const grp = this.accountGroups.find((g) => g.id === groupId);
    if (!grp) {
      throw new Error('Target account group not found.');
    }
    const existingLedgerCodes = this.accountLedgers
      .map((l) => l.code)
      .filter((c): c is string => Boolean(c));
    return {
      groupId: grp.id,
      groupCode: grp.code || getDefaultRootCodeForType(grp.rootType),
      groupName: grp.name,
      suggestedCode: suggestNextLedgerCode({
        targetGroup: grp,
        allGroups: this.accountGroups,
        existingLedgerCodes,
      }),
      allowedRangeLabel: getAllowedCodeRangeLabel(grp, this.accountGroups),
    };
  }

  createAccountLedger(input: CreateAccountLedgerRequest): AccountLedgerItem {
    const grp = this.accountGroups.find((g) => g.id === input.groupId);
    if (!grp) {
      throw new Error('Target account group not found.');
    }
    const name = input.name.trim();
    if (!name) {
      throw new Error('Ledger name is required.');
    }
    const ob = parseFloat(input.openingBalance || '0').toFixed(4);
    const derivedNature = getDefaultAccountNature(grp);
    if (input.openingBalanceType && input.openingBalanceType !== derivedNature) {
      throw new Error(
        `Account nature "${input.openingBalanceType}" is not allowed for account group "${grp.name}". Default nature must be ${derivedNature}.`
      );
    }

    const existingCodes = this.accountLedgers
      .map((l) => l.code)
      .filter((c): c is string => Boolean(c));
    const rawCode = input.code ? input.code.trim() : '';
    const isAuto = !rawCode || input.codeSource === 'AUTO';

    let resolvedCode: string;
    if (isAuto) {
      if (rawCode) {
        const check = validateLedgerCodeForGroup({
          code: rawCode,
          targetGroup: grp,
          allGroups: this.accountGroups,
        });
        if (!check.valid) {
          throw new Error(check.error || 'Invalid ledger code.');
        }
        const usedSet = new Set(existingCodes.map((c) => c.toUpperCase()));
        resolvedCode = usedSet.has(check.normalizedCode.toUpperCase())
          ? suggestNextLedgerCode({
              targetGroup: grp,
              allGroups: this.accountGroups,
              existingLedgerCodes: existingCodes,
            })
          : check.normalizedCode;
      } else {
        resolvedCode = suggestNextLedgerCode({
          targetGroup: grp,
          allGroups: this.accountGroups,
          existingLedgerCodes: existingCodes,
        });
      }
    } else {
      const check = validateLedgerCodeForGroup({
        code: rawCode,
        targetGroup: grp,
        allGroups: this.accountGroups,
      });
      if (!check.valid) {
        throw new Error(check.error || 'Invalid ledger code.');
      }
      resolvedCode = check.normalizedCode;
    }

    if (this.accountLedgers.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`A ledger with name "${name}" already exists.`);
    }
    if (
      this.accountLedgers.some(
        (l) => l.code && l.code.toUpperCase() === resolvedCode.toUpperCase()
      )
    ) {
      throw new Error(`Ledger code "${resolvedCode}" already exists.`);
    }

    const obType = derivedNature;
    const newLedger: AccountLedgerItem = {
      id: `preview-ldr-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      companyId: 'preview-company-id',
      groupId: input.groupId,
      groupName: grp.name,
      rootType: grp.rootType,
      code: resolvedCode,
      name,
      description: input.description ? input.description.trim() : null,
      currency: input.currency || 'USD',
      isActive: true,
      openingBalance: ob,
      openingBalanceType: obType,
      currentBalance: ob,
      currentBalanceType: obType,
      createdAt: new Date().toISOString(),
    };
    this.accountLedgers = [...this.accountLedgers, newLedger];
    return newLedger;
  }

  // ==========================================
  // In-Memory Journal Entries (Preview Exploration)
  // ==========================================

  getJournals(filters?: {
    status?: string;
    search?: string;
    fromDate?: string;
    toDate?: string;
  }): JournalEntryItem[] {
    let result = [...this.journals];
    if (filters?.status && filters.status !== 'ALL') {
      result = result.filter((j) => j.status === filters.status);
    }
    if (filters?.fromDate) {
      result = result.filter((j) => j.entryDate >= filters.fromDate!);
    }
    if (filters?.toDate) {
      result = result.filter((j) => j.entryDate <= filters.toDate!);
    }
    if (filters?.search) {
      const q = filters.search.toLowerCase().trim();
      result = result.filter(
        (j) =>
          j.voucherNumber.toLowerCase().includes(q) ||
          j.narration.toLowerCase().includes(q) ||
          (j.reference && j.reference.toLowerCase().includes(q))
      );
    }
    return result;
  }

  createJournal(
    input: CreateJournalEntryRequest,
    user?: AuthUser | null
  ): JournalEntryItem {
    const seq = (this.journals.length + 1).toString().padStart(4, '0');
    const year = new Date(input.entryDate).getFullYear() || 2026;
    const voucherNumber = `JV-${year}-${seq}`;
    const now = new Date().toISOString();
    const shouldAutoPost = Boolean(input.autoPost);

    let totDebit = 0;
    let totCredit = 0;
    const lines = input.lines.map((l, idx) => {
      const d = parseFloat(l.debit || '0');
      const c = parseFloat(l.credit || '0');
      totDebit += d;
      totCredit += c;
      const targetLedger = this.accountLedgers.find((al) => al.id === l.ledgerId);
      return {
        id: `line-${Date.now()}-${idx + 1}`,
        ledgerId: l.ledgerId,
        ledgerCode: targetLedger?.code || null,
        ledgerName: targetLedger?.name || 'Ledger',
        lineNumber: idx + 1,
        debit: d.toFixed(4),
        credit: c.toFixed(4),
        description: l.description || null,
      };
    });

    const newJournal: JournalEntryItem = {
      id: `preview-jrn-${Date.now()}`,
      companyId: 'preview-company-id',
      voucherNumber,
      idempotencyKey: input.idempotencyKey || null,
      entryDate: input.entryDate,
      fiscalPeriodId: input.fiscalPeriodId || null,
      narration: input.narration.trim(),
      reference: input.reference ? input.reference.trim() : null,
      status: shouldAutoPost ? 'POSTED' : 'DRAFT',
      totalDebit: totDebit.toFixed(4),
      totalCredit: totCredit.toFixed(4),
      postedAt: shouldAutoPost ? now : null,
      postedByUserName: shouldAutoPost ? user?.fullName || 'Preview Admin' : null,
      reversedAt: null,
      reversedByUserName: null,
      reversalOfId: null,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: now,
      lines,
    };

    this.journals = [newJournal, ...this.journals];
    return newJournal;
  }

  getJournalById(id: string): JournalEntryItem | undefined {
    return this.journals.find((j) => j.id === id);
  }

  updateJournalDraft(id: string, input: UpdateJournalEntryRequest): JournalEntryItem {
    const idx = this.journals.findIndex((j) => j.id === id);
    if (idx === -1) {
      throw new Error(`Journal voucher with id "${id}" not found.`);
    }
    const existing = this.journals[idx];
    if (existing.voucherNumber.startsWith('CV-')) {
      throw new Error('Contra vouchers must be edited through the Contra Entries workflow.');
    }
    if (existing.status !== 'DRAFT') {
      throw new Error(`Only DRAFT journal vouchers can be edited. Current status: ${existing.status}.`);
    }
    if (existing.sourceModule && existing.sourceModule !== 'MANUAL') {
      throw new Error('Subledger-linked journals cannot be edited directly.');
    }

    let totDebit = new Decimal(0);
    let totCredit = new Decimal(0);
    const lines = input.lines.map((l, i) => {
      const d = new Decimal(l.debit || '0');
      const c = new Decimal(l.credit || '0');
      totDebit = totDebit.plus(d);
      totCredit = totCredit.plus(c);
      const targetLedger = this.accountLedgers.find((al) => al.id === l.ledgerId);
      const trimmedDesc =
        typeof l.description === 'string' && l.description.trim().length > 0
          ? l.description.trim()
          : null;
      return {
        id: `line-${Date.now()}-${i + 1}`,
        ledgerId: l.ledgerId,
        ledgerCode: targetLedger?.code || null,
        ledgerName: targetLedger?.name || 'Ledger',
        lineNumber: i + 1,
        debit: d.toFixed(4),
        credit: c.toFixed(4),
        description: trimmedDesc,
      };
    });

    if (!totDebit.gt(0) || !totDebit.equals(totCredit)) {
      throw new Error('Journal entry is out of balance.');
    }

    const updated: JournalEntryItem = {
      ...existing,
      entryDate: input.entryDate,
      fiscalPeriodId: input.fiscalPeriodId ?? existing.fiscalPeriodId ?? null,
      narration: input.narration.trim(),
      reference: input.reference ? input.reference.trim() : null,
      totalDebit: totDebit.toFixed(4),
      totalCredit: totCredit.toFixed(4),
      lines,
    };
    this.journals[idx] = updated;
    return updated;
  }

  deleteJournalDraft(id: string): DeleteVoucherDraftResult {
    const idx = this.journals.findIndex((j) => j.id === id);
    if (idx === -1) {
      throw new Error(`Journal voucher with id "${id}" not found.`);
    }
    const existing = this.journals[idx];
    if (existing.voucherNumber.startsWith('CV-')) {
      throw new Error('Contra vouchers must be deleted through the Contra Entries workflow.');
    }
    if (existing.status !== 'DRAFT') {
      throw new Error(`Only DRAFT journal vouchers can be deleted. Current status: ${existing.status}.`);
    }
    if (existing.sourceModule && existing.sourceModule !== 'MANUAL') {
      throw new Error('Subledger-linked journals cannot be deleted directly.');
    }
    this.journals = this.journals.filter((j) => j.id !== id);
    return {
      deleted: true,
      id: existing.id,
      voucherNumber: existing.voucherNumber,
    };
  }

  postJournal(id: string, user?: AuthUser | null): JournalEntryItem {
    const idx = this.journals.findIndex((j) => j.id === id);
    if (idx === -1) {
      throw new Error(`Journal voucher with id "${id}" not found.`);
    }
    const now = new Date().toISOString();
    const updated = {
      ...this.journals[idx],
      status: 'POSTED' as JournalStatus,
      postedAt: now,
      postedByUserName: user?.fullName || 'Preview Admin',
    };
    this.journals[idx] = updated;
    return updated;
  }

  reverseJournal(
    id: string,
    reason: string,
    user?: AuthUser | null
  ): { original: JournalEntryItem; reversal: JournalEntryItem } {
    const idx = this.journals.findIndex((j) => j.id === id);
    if (idx === -1) {
      throw new Error(`Journal voucher with id "${id}" not found.`);
    }
    const original = this.journals[idx];
    if (original.status !== 'POSTED') {
      throw new Error('Only posted journal vouchers can be reversed.');
    }
    const now = new Date().toISOString();
    const year = new Date().getFullYear();
    const seq = (this.journals.length + 1).toString().padStart(4, '0');
    const reversalVoucherNumber = `JV-${year}-${seq}`;

    const reversalLines = original.lines.map((l) => ({
      id: `rev-line-${Date.now()}-${l.lineNumber}`,
      ledgerId: l.ledgerId,
      ledgerCode: l.ledgerCode,
      ledgerName: l.ledgerName,
      lineNumber: l.lineNumber,
      debit: l.credit,
      credit: l.debit,
      description: `Reversal of line ${l.lineNumber}: ${l.description || original.narration}`,
    }));

    const reversal: JournalEntryItem = {
      id: `preview-jrn-${Date.now()}`,
      companyId: 'preview-company-id',
      voucherNumber: reversalVoucherNumber,
      idempotencyKey: null,
      entryDate: now.split('T')[0],
      fiscalPeriodId: original.fiscalPeriodId,
      narration: `Reversal of ${original.voucherNumber}. Reason: ${reason}`,
      reference: `REV-${original.voucherNumber}`,
      status: 'POSTED',
      totalDebit: original.totalCredit,
      totalCredit: original.totalDebit,
      postedAt: now,
      postedByUserName: user?.fullName || 'Preview Admin',
      reversedAt: null,
      reversedByUserName: null,
      reversalOfId: original.id,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: now,
      lines: reversalLines,
    };

    const updatedOriginal = {
      ...original,
      status: 'REVERSED' as JournalStatus,
      reversedAt: now,
      reversedByUserName: user?.fullName || 'Preview Admin',
    };

    this.journals[idx] = updatedOriginal;
    this.journals = [reversal, ...this.journals];
    return { original: updatedOriginal, reversal };
  }

  // ==========================================
  // In-Memory Customers (Preview Exploration)
  // ==========================================

  getCustomers(filter?: { search?: string; isActive?: boolean }): CustomerItem[] {
    let result = [...this.customers];
    if (filter?.isActive !== undefined) {
      result = result.filter((c) => c.isActive === filter.isActive);
    }
    if (filter?.search) {
      const q = filter.search.toLowerCase().trim();
      result = result.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.code.toLowerCase().includes(q) ||
          (c.email && c.email.toLowerCase().includes(q))
      );
    }
    return result;
  }

  checkCustomerDuplicates(
    candidate: {
      name?: string | null;
      email?: string | null;
      phone?: string | null;
      taxId?: string | null;
    },
    excludeCustomerId?: string
  ): CustomerDuplicateMatch[] {
    return findDuplicateCustomers(candidate, this.customers, excludeCustomerId);
  }

  private generateNextCustomerCode(): string {
    let maxNum = this.customers.length;
    for (const c of this.customers) {
      const m = c.code.match(/^CUST-(\d+)$/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > maxNum) maxNum = n;
      }
    }
    let candidate = `CUST-${String(maxNum + 1).padStart(4, '0')}`;
    while (this.customers.some((c) => c.code.toUpperCase() === candidate)) {
      maxNum += 1;
      candidate = `CUST-${String(maxNum + 1).padStart(4, '0')}`;
    }
    return candidate;
  }

  createCustomer(input: CreateCustomerRequest): CustomerItem {
    const validation = validateInlineCustomerInput({
      name: input.name,
      customerType: input.customerType,
      email: input.email,
      phone: input.phone,
      country: input.country,
      postalCode: input.postalCode,
      taxId: input.taxId,
    });
    if (!validation.valid) {
      const firstErr = Object.values(validation.errors)[0] || 'Invalid customer fields.';
      throw new Error(firstErr);
    }

    const taxCheck = validateTaxRegistrationNumber(input.taxId, input.country);
    const normalizedTaxId = taxCheck.normalized;

    const duplicates = findDuplicateCustomers(
      {
        name: input.name,
        email: input.email,
        phone: input.phone,
        taxId: normalizedTaxId,
      },
      this.customers
    );
    if (duplicates.length > 0) {
      const first = duplicates[0];
      throw new Error(
        `Possible duplicate customer detected: "${first.name}" (${first.code}) matches on ${first.matchedOn.join(', ')}.`
      );
    }

    const code = input.code && input.code.trim()
      ? input.code.trim().toUpperCase()
      : this.generateNextCustomerCode();

    if (this.customers.some((c) => c.code.toUpperCase() === code)) {
      throw new Error(`Customer code "${code}" already exists.`);
    }

    const arLedger = input.receivableLedgerId
      ? this.accountLedgers.find((l) => l.id === input.receivableLedgerId)
      : this.accountLedgers.find((l) => l.name.toLowerCase().includes('receivable'));

    const formattedAddress = formatCustomerBillingAddress({
      address: input.address,
      city: input.city,
      state: input.state,
      postalCode: input.postalCode,
      country: input.country,
    });

    const newCustomer: CustomerItem = {
      id: `preview-cust-${Date.now()}`,
      companyId: 'preview-company-id',
      code,
      name: input.name.trim(),
      customerType: input.customerType || 'BUSINESS',
      contactPerson: input.contactPerson ? input.contactPerson.trim() : null,
      email: input.email ? input.email.trim() : null,
      phone: input.phone ? input.phone.trim() : null,
      address: formattedAddress,
      shippingAddress: input.shippingAddress ? input.shippingAddress.trim() : null,
      country: input.country ? input.country.trim() : null,
      state: input.state ? input.state.trim() : null,
      city: input.city ? input.city.trim() : null,
      postalCode: input.postalCode ? input.postalCode.trim() : null,
      taxId: normalizedTaxId,
      notes: input.notes ? input.notes.trim() : null,
      currency: (input.currency || 'INR').trim().toUpperCase(),
      paymentTermsDays: input.paymentTermsDays ?? 30,
      receivableLedgerId: arLedger ? arLedger.id : null,
      receivableLedgerName: arLedger ? arLedger.name : null,
      isActive: true,
      createdAt: new Date().toISOString(),
      totalInvoiced: '0.0000',
      totalPaid: '0.0000',
      balanceDue: '0.0000',
    };
    this.customers = [...this.customers, newCustomer];
    return newCustomer;
  }

  updateCustomer(id: string, input: UpdateCustomerRequest): CustomerItem {
    const idx = this.customers.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error(`Customer with id "${id}" not found.`);
    }
    const current = this.customers[idx];

    const nextCountry = input.country !== undefined ? input.country : current.country;
    const nextTaxIdRaw = input.taxId !== undefined ? input.taxId : current.taxId;
    const validation = validateInlineCustomerInput({
      name: input.name !== undefined ? input.name : current.name,
      customerType: input.customerType || current.customerType,
      email: input.email !== undefined ? input.email : current.email,
      phone: input.phone !== undefined ? input.phone : current.phone,
      country: nextCountry,
      postalCode: input.postalCode !== undefined ? input.postalCode : current.postalCode,
      taxId: nextTaxIdRaw,
    });
    if (!validation.valid) {
      const firstErr = Object.values(validation.errors)[0] || 'Invalid customer fields.';
      throw new Error(firstErr);
    }

    const taxCheck = validateTaxRegistrationNumber(nextTaxIdRaw, nextCountry);
    const normalizedTaxId = taxCheck.normalized;

    const duplicates = findDuplicateCustomers(
      {
        name: input.name !== undefined ? input.name : current.name,
        email: input.email !== undefined ? input.email : current.email,
        phone: input.phone !== undefined ? input.phone : current.phone,
        taxId: normalizedTaxId,
      },
      this.customers,
      id
    );
    if (duplicates.length > 0) {
      const first = duplicates[0];
      throw new Error(
        `Update conflicts with existing customer "${first.name}" (${first.code}) on ${first.matchedOn.join(', ')}.`
      );
    }

    const arLedger = input.receivableLedgerId
      ? this.accountLedgers.find((l) => l.id === input.receivableLedgerId)
      : this.accountLedgers.find((l) => l.id === current.receivableLedgerId);

    const nextAddress =
      input.address !== undefined ||
      input.city !== undefined ||
      input.state !== undefined ||
      input.postalCode !== undefined ||
      input.country !== undefined
        ? formatCustomerBillingAddress({
            address: input.address !== undefined ? input.address : current.address,
            city: input.city !== undefined ? input.city : current.city,
            state: input.state !== undefined ? input.state : current.state,
            postalCode: input.postalCode !== undefined ? input.postalCode : current.postalCode,
            country: nextCountry,
          })
        : current.address;

    const updated: CustomerItem = {
      ...current,
      code: input.code ? input.code.trim().toUpperCase() : current.code,
      name: input.name !== undefined ? input.name.trim() : current.name,
      customerType: input.customerType !== undefined ? input.customerType : current.customerType,
      contactPerson:
        input.contactPerson !== undefined
          ? input.contactPerson
            ? input.contactPerson.trim()
            : null
          : current.contactPerson,
      email: input.email !== undefined ? (input.email ? input.email.trim() : null) : current.email,
      phone: input.phone !== undefined ? (input.phone ? input.phone.trim() : null) : current.phone,
      address: nextAddress,
      shippingAddress:
        input.shippingAddress !== undefined
          ? input.shippingAddress
            ? input.shippingAddress.trim()
            : null
          : current.shippingAddress,
      country: nextCountry ? nextCountry.trim() : null,
      state:
        input.state !== undefined
          ? input.state
            ? input.state.trim()
            : null
          : current.state,
      city:
        input.city !== undefined ? (input.city ? input.city.trim() : null) : current.city,
      postalCode:
        input.postalCode !== undefined
          ? input.postalCode
            ? input.postalCode.trim()
            : null
          : current.postalCode,
      taxId: normalizedTaxId,
      notes:
        input.notes !== undefined
          ? input.notes
            ? input.notes.trim()
            : null
          : current.notes,
      paymentTermsDays:
        input.paymentTermsDays !== undefined ? input.paymentTermsDays : current.paymentTermsDays,
      receivableLedgerId: arLedger ? arLedger.id : null,
      receivableLedgerName: arLedger ? arLedger.name : null,
      isActive: input.isActive !== undefined ? input.isActive : current.isActive,
    };
    this.customers[idx] = updated;
    return updated;
  }

  deleteCustomer(id: string): DeleteCustomerResponse {
    const idx = this.customers.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error('Customer not found in this company.');
    }
    const existing = this.customers[idx];

    const invoiceCount = this.invoices.filter((inv) => inv.customerId === existing.id).length;
    const receiptCount = this.receipts.filter((r) => r.customerId === existing.id).length;
    const quotationCount = this.quotations.filter((q) => q.customerId === existing.id).length;
    const journalCount = this.journals.filter(
      (j) =>
        (j.reference && j.reference.toUpperCase() === existing.code.toUpperCase()) ||
        j.reference === existing.id
    ).length;

    const parts: string[] = [];
    if (invoiceCount > 0) parts.push(`${invoiceCount} sales invoice${invoiceCount === 1 ? '' : 's'}`);
    if (receiptCount > 0) parts.push(`${receiptCount} customer receipt${receiptCount === 1 ? '' : 's'}`);
    if (quotationCount > 0) parts.push(`${quotationCount} quotation${quotationCount === 1 ? '' : 's'}`);
    if (journalCount > 0) {
      parts.push(`${journalCount} accounting journal entr${journalCount === 1 ? 'y' : 'ies'}`);
    }

    if (parts.length > 0) {
      const err = new Error(
        `Cannot permanently delete customer "${existing.name}" (${existing.code}) because it has linked historical records: ${parts.join(', ')}.${existing.isActive ? ' You can deactivate this customer instead to preserve historical records while preventing new transactions.' : ' Historical records must remain preserved.'}`
      );
      (err as { code?: string; statusCode?: number }).code = 'CUSTOMER_DELETE_BLOCKED';
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    this.customers = this.customers.filter((c) => c.id !== existing.id);
    return {
      success: true,
      deletedCustomerId: existing.id,
      code: existing.code,
      name: existing.name,
      message: `Customer "${existing.name}" (${existing.code}) was permanently deleted.`,
    };
  }

  // ==========================================
  // In-Memory Quotations (Preview Exploration)
  // ==========================================

  private deletedQuotationIds = new Set<string>();

  getQuotations(filters?: {
    status?: string;
    search?: string;
    fromDate?: string;
    toDate?: string;
  }): QuotationItem[] {
    let result = this.quotations.filter((q) => !this.deletedQuotationIds.has(q.id));
    if (filters?.status && filters.status !== 'ALL') {
      result = result.filter((q) => q.status === filters.status);
    }
    if (filters?.fromDate) {
      result = result.filter((q) => q.quotationDate >= filters.fromDate!);
    }
    if (filters?.toDate) {
      result = result.filter((q) => q.quotationDate <= filters.toDate!);
    }
    if (filters?.search) {
      const q = filters.search.toLowerCase().trim();
      result = result.filter(
        (item) =>
          item.quotationNumber.toLowerCase().includes(q) ||
          item.customerName.toLowerCase().includes(q) ||
          (item.documentTitle && item.documentTitle.toLowerCase().includes(q))
      );
    }
    return result;
  }

  getQuotation(id: string): QuotationItem {
    if (this.deletedQuotationIds.has(id)) {
      throw new Error('Quotation not found.');
    }
    const found = this.quotations.find((q) => q.id === id);
    if (!found) {
      throw new Error(`Quotation with id "${id}" not found.`);
    }
    return { ...found, lines: found.lines.map((l) => ({ ...l })) };
  }

  createQuotation(input: CreateQuotationRequest, user?: AuthUser | null): QuotationItem {
    const seq = (this.quotations.length + 1).toString().padStart(4, '0');
    const voucherNumber = `QT-${new Date().getFullYear()}-${seq}`;
    let subtotalNum = 0;
    let discNum = 0;
    let taxNum = 0;

    const lines = input.lines.map((l, idx) => {
      const qty = parseFloat(String(l.quantity) || '0');
      const unit = parseFloat(String(l.unitPrice) || '0');
      const disc = parseFloat(String(l.discountAmount) || '0');
      const rate = parseFloat(String(l.taxRate) || '0');
      const base = Math.max(0, qty * unit - disc);
      const tax = base * (rate / 100);
      const lineTot = base + tax;

      subtotalNum += qty * unit;
      discNum += disc;
      taxNum += tax;

      return {
        id: `qt-line-${Date.now()}-${idx + 1}`,
        lineNumber: idx + 1,
        itemDescription: l.itemDescription.trim(),
        quantity: qty.toFixed(4),
        unitPrice: unit.toFixed(4),
        discountAmount: disc.toFixed(4),
        taxRate: rate.toFixed(4),
        taxAmount: tax.toFixed(4),
        lineTotal: lineTot.toFixed(4),
      };
    });

    const totalNum = subtotalNum - discNum + taxNum;
    const linkedCust = input.customerId
      ? this.customers.find((c) => c.id === input.customerId)
      : undefined;

    const newQuotation: QuotationItem = {
      id: `preview-qt-${Date.now()}`,
      companyId: 'preview-company-id',
      quotationNumber: voucherNumber,
      customerId: input.customerId || null,
      customerName: input.customerName.trim(),
      customerEmail: input.customerEmail || null,
      customerPhone: input.customerPhone || null,
      customerAddress: input.customerAddress || null,
      customerTaxId: input.customerTaxId?.trim() || linkedCust?.taxId || null,
      quotationDate: input.quotationDate,
      validUntilDate: input.validUntilDate,
      status: 'DRAFT',
      currency: (input.currency || 'INR').trim().toUpperCase(),
      subtotal: subtotalNum.toFixed(4),
      discountTotal: discNum.toFixed(4),
      taxTotal: taxNum.toFixed(4),
      total: totalNum.toFixed(4),
      notes: input.notes || null,
      terms: input.terms || null,
      documentTitle: input.documentTitle || 'Quotation',
      convertedToInvoiceId: null,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: new Date().toISOString(),
      lines,
    };

    this.quotations = [newQuotation, ...this.quotations];
    return newQuotation;
  }

  updateQuotation(id: string, input: UpdateQuotationRequest): QuotationItem {
    if (this.deletedQuotationIds.has(id)) {
      throw new Error('Quotation not found.');
    }
    const idx = this.quotations.findIndex((q) => q.id === id);
    if (idx === -1) {
      throw new Error(`Quotation with id "${id}" not found.`);
    }
    const current = this.quotations[idx];
    if (current.convertedToInvoiceId) {
      throw new Error('Converted quotations are permanently immutable and cannot be modified.');
    }
    if (current.status !== 'DRAFT') {
      throw new Error('Only DRAFT quotations can be edited.');
    }

    let lines = current.lines;
    let subtotalStr = current.subtotal;
    let discStr = current.discountTotal;
    let taxStr = current.taxTotal;
    let totalStr = current.total;

    if (input.lines && input.lines.length > 0) {
      let subtotalNum = 0;
      let discNum = 0;
      let taxNum = 0;
      lines = input.lines.map((l, i) => {
        const qty = parseFloat(String(l.quantity) || '0');
        const unit = parseFloat(String(l.unitPrice) || '0');
        const disc = parseFloat(String(l.discountAmount) || '0');
        const rate = parseFloat(String(l.taxRate) || '0');
        const base = Math.max(0, qty * unit - disc);
        const tax = base * (rate / 100);
        const lineTot = base + tax;

        subtotalNum += qty * unit;
        discNum += disc;
        taxNum += tax;

        return {
          id: `qt-line-${Date.now()}-${i + 1}`,
          lineNumber: i + 1,
          itemDescription: l.itemDescription.trim(),
          quantity: qty.toFixed(4),
          unitPrice: unit.toFixed(4),
          discountAmount: disc.toFixed(4),
          taxRate: rate.toFixed(4),
          taxAmount: tax.toFixed(4),
          lineTotal: lineTot.toFixed(4),
        };
      });
      const totalNum = subtotalNum - discNum + taxNum;
      subtotalStr = subtotalNum.toFixed(4);
      discStr = discNum.toFixed(4);
      taxStr = taxNum.toFixed(4);
      totalStr = totalNum.toFixed(4);
    }

    const nextCustId = input.customerId !== undefined ? input.customerId : current.customerId;
    const linkedCust = nextCustId
      ? this.customers.find((c) => c.id === nextCustId)
      : undefined;

    const updated: QuotationItem = {
      ...current,
      customerId: nextCustId,
      customerName:
        input.customerName !== undefined ? input.customerName.trim() : current.customerName,
      customerEmail:
        input.customerEmail !== undefined ? input.customerEmail : current.customerEmail,
      customerPhone:
        input.customerPhone !== undefined ? input.customerPhone : current.customerPhone,
      customerAddress:
        input.customerAddress !== undefined ? input.customerAddress : current.customerAddress,
      customerTaxId:
        input.customerTaxId !== undefined
          ? input.customerTaxId?.trim() || linkedCust?.taxId || null
          : linkedCust?.taxId || current.customerTaxId || null,
      quotationDate: input.quotationDate || current.quotationDate,
      validUntilDate: input.validUntilDate || current.validUntilDate,
      notes: input.notes !== undefined ? input.notes : current.notes,
      terms: input.terms !== undefined ? input.terms : current.terms,
      documentTitle:
        input.documentTitle !== undefined ? input.documentTitle : current.documentTitle,
      subtotal: subtotalStr,
      discountTotal: discStr,
      taxTotal: taxStr,
      total: totalStr,
      lines,
    };
    this.quotations[idx] = updated;
    return updated;
  }

  updateQuotationStatus(id: string, status: QuotationStatus): QuotationItem {
    if (this.deletedQuotationIds.has(id)) {
      throw new Error('Quotation not found.');
    }
    const idx = this.quotations.findIndex((q) => q.id === id);
    if (idx === -1) {
      throw new Error(`Quotation with id "${id}" not found.`);
    }
    const current = this.quotations[idx];
    if (current.convertedToInvoiceId) {
      throw new Error('Converted quotations are permanently immutable and cannot change status.');
    }
    const allowedMap: Record<QuotationStatus, QuotationStatus[]> = {
      DRAFT: ['SENT', 'CANCELLED'],
      SENT: ['DRAFT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED'],
      ACCEPTED: ['EXPIRED', 'CANCELLED'],
      REJECTED: [],
      EXPIRED: [],
      CANCELLED: [],
    };
    if (!allowedMap[current.status]?.includes(status)) {
      throw new Error(`Cannot transition quotation from ${current.status} to ${status}.`);
    }
    const updated = { ...current, status };
    this.quotations[idx] = updated;
    return updated;
  }

  deleteQuotation(id: string): { deleted: boolean; id: string; quotationNumber: string; deletedAt: string } {
    if (this.deletedQuotationIds.has(id)) {
      throw new Error('Quotation not found.');
    }
    const idx = this.quotations.findIndex((q) => q.id === id);
    if (idx === -1) {
      throw new Error(`Quotation with id "${id}" not found.`);
    }
    const current = this.quotations[idx];
    if (current.convertedToInvoiceId) {
      throw new Error('Converted quotations cannot be deleted.');
    }
    if (current.status !== 'DRAFT') {
      throw new Error(`Only unconverted DRAFT quotations can be deleted. Current status: ${current.status}.`);
    }
    this.deletedQuotationIds.add(id);
    return {
      deleted: true,
      id: current.id,
      quotationNumber: current.quotationNumber,
      deletedAt: new Date().toISOString(),
    };
  }

  convertQuotationToInvoice(id: string, user?: AuthUser | null): InvoiceItem {
    if (this.deletedQuotationIds.has(id)) {
      throw new Error('Quotation not found.');
    }
    const qIdx = this.quotations.findIndex((q) => q.id === id);
    if (qIdx === -1) {
      throw new Error(`Quotation with id "${id}" not found.`);
    }
    const q = this.quotations[qIdx];
    if (q.convertedToInvoiceId) {
      throw new Error('Quotation has already been converted to an invoice and cannot be converted again.');
    }
    if (q.status !== 'ACCEPTED') {
      throw new Error(`Only ACCEPTED quotations can be converted to an invoice. Current status: ${q.status}.`);
    }
    const seq = (this.invoices.length + 1).toString().padStart(4, '0');
    const invoiceNumber = `INV-${new Date().getFullYear()}-${seq}`;
    const now = new Date().toISOString();
    const today = now.split('T')[0];
    const linkedCust = q.customerId
      ? this.customers.find((c) => c.id === q.customerId)
      : undefined;
    const paymentTermsDays =
      typeof linkedCust?.paymentTermsDays === 'number' && linkedCust.paymentTermsDays >= 0
        ? linkedCust.paymentTermsDays
        : 30;
    const dueDate = new Date(Date.now() + paymentTermsDays * 24 * 60 * 60 * 1000)
      .toISOString()
      .split('T')[0];

    const lines = q.lines.map((l, idx) => ({
      id: `line-inv-${Date.now()}-${idx + 1}`,
      lineNumber: idx + 1,
      itemDescription: l.itemDescription,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discountAmount: l.discountAmount,
      taxRate: l.taxRate,
      taxAmount: l.taxAmount,
      lineTotal: l.lineTotal,
      revenueLedgerId: 'preview-ldr-4010',
      revenueLedgerName: 'Enterprise Software & Service Revenue',
    }));

    const newInvoice: InvoiceItem = {
      id: `preview-inv-${Date.now()}`,
      companyId: 'preview-company-id',
      invoiceNumber,
      quotationId: q.id,
      customerId: q.customerId,
      customerName: q.customerName,
      customerEmail: q.customerEmail,
      customerPhone: q.customerPhone,
      customerAddress: q.customerAddress,
      customerTaxId: q.customerTaxId || linkedCust?.taxId || null,
      invoiceDate: today,
      dueDate,
      status: 'DRAFT',
      currency: q.currency || 'INR',
      subtotal: q.subtotal,
      discountTotal: q.discountTotal,
      taxTotal: q.taxTotal,
      total: q.total,
      amountPaid: '0.0000',
      balanceDue: q.total,
      notes: q.notes,
      terms: q.terms,
      documentTitle: null,
      journalEntryId: null,
      journalVoucherNumber: null,
      issuedAt: null,
      issuedByUserName: null,
      voidedAt: null,
      voidedByUserName: null,
      voidReason: null,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: now,
      lines,
    };

    this.invoices = [newInvoice, ...this.invoices];
    this.quotations[qIdx] = {
      ...q,
      status: 'ACCEPTED',
      convertedToInvoiceId: newInvoice.id,
    };
    return newInvoice;
  }

  // ==========================================
  // In-Memory Invoices (Preview Exploration)
  // ==========================================

  getInvoices(filters?: {
    status?: string;
    search?: string;
    fromDate?: string;
    toDate?: string;
    customerId?: string;
  }): InvoiceItem[] {
    let result = [...this.invoices];
    if (filters?.customerId) {
      result = result.filter((i) => i.customerId === filters.customerId);
    }
    if (filters?.status && filters.status !== 'ALL') {
      result = result.filter((i) => i.status === filters.status);
    }
    if (filters?.fromDate) {
      result = result.filter((i) => i.invoiceDate >= filters.fromDate!);
    }
    if (filters?.toDate) {
      result = result.filter((i) => i.invoiceDate <= filters.toDate!);
    }
    if (filters?.search) {
      const q = filters.search.toLowerCase().trim();
      result = result.filter(
        (item) =>
          item.invoiceNumber.toLowerCase().includes(q) ||
          item.customerName.toLowerCase().includes(q) ||
          (item.documentTitle && item.documentTitle.toLowerCase().includes(q))
      );
    }
    return result;
  }

  createInvoice(input: CreateInvoiceRequest, user?: AuthUser | null): InvoiceItem {
    const seq = (this.invoices.length + 1).toString().padStart(4, '0');
    const invoiceNumber = `INV-${new Date().getFullYear()}-${seq}`;
    let subtotalNum = 0;
    let discNum = 0;
    let taxNum = 0;

    const lines = input.lines.map((l, idx) => {
      const qty = parseFloat(String(l.quantity) || '0');
      const unit = parseFloat(String(l.unitPrice) || '0');
      const disc = parseFloat(String(l.discountAmount) || '0');
      const rate = parseFloat(String(l.taxRate) || '0');
      const base = Math.max(0, qty * unit - disc);
      const tax = base * (rate / 100);
      const lineTot = base + tax;

      subtotalNum += qty * unit;
      discNum += disc;
      taxNum += tax;

      const revLedger = l.revenueLedgerId
        ? this.accountLedgers.find((al) => al.id === l.revenueLedgerId)
        : this.accountLedgers.find((al) => al.rootType === 'INCOME');

      return {
        id: `line-inv-${Date.now()}-${idx + 1}`,
        lineNumber: idx + 1,
        itemDescription: l.itemDescription.trim(),
        quantity: qty.toFixed(4),
        unitPrice: unit.toFixed(4),
        discountAmount: disc.toFixed(4),
        taxRate: rate.toFixed(4),
        taxAmount: tax.toFixed(4),
        lineTotal: lineTot.toFixed(4),
        revenueLedgerId: revLedger ? revLedger.id : null,
        revenueLedgerName: revLedger ? revLedger.name : null,
      };
    });

    const totalNum = subtotalNum - discNum + taxNum;
    const now = new Date().toISOString();

    const newInvoice: InvoiceItem = {
      id: `preview-inv-${Date.now()}`,
      companyId: 'preview-company-id',
      invoiceNumber,
      quotationId: input.quotationId || null,
      customerId: input.customerId || null,
      customerName: input.customerName.trim(),
      customerEmail: input.customerEmail || null,
      customerPhone: input.customerPhone || null,
      customerAddress: input.customerAddress || null,
      customerTaxId: input.customerTaxId || null,
      invoiceDate: input.invoiceDate,
      dueDate: input.dueDate,
      status: 'DRAFT',
      currency: (input.currency || 'INR').trim().toUpperCase(),
      subtotal: subtotalNum.toFixed(4),
      discountTotal: discNum.toFixed(4),
      taxTotal: taxNum.toFixed(4),
      total: totalNum.toFixed(4),
      amountPaid: '0.0000',
      balanceDue: totalNum.toFixed(4),
      notes: input.notes || null,
      terms: input.terms || null,
      documentTitle: input.documentTitle || 'Commercial Sales Invoice',
      journalEntryId: null,
      journalVoucherNumber: null,
      issuedAt: null,
      issuedByUserName: null,
      voidedAt: null,
      voidedByUserName: null,
      voidReason: null,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: now,
      lines,
    };

    this.invoices = [newInvoice, ...this.invoices];
    return newInvoice;
  }

  updateInvoice(id: string, input: UpdateInvoiceRequest): InvoiceItem {
    const idx = this.invoices.findIndex((inv) => inv.id === id);
    if (idx === -1) {
      throw new Error(`Invoice with id "${id}" not found.`);
    }
    const current = this.invoices[idx];
    if (current.status !== 'DRAFT') {
      throw new Error('Only DRAFT invoices can be edited.');
    }

    let lines = current.lines;
    let subtotalStr = current.subtotal;
    let discStr = current.discountTotal;
    let taxStr = current.taxTotal;
    let totalStr = current.total;

    if (input.lines && input.lines.length > 0) {
      let subtotalNum = 0;
      let discNum = 0;
      let taxNum = 0;

      lines = input.lines.map((l, i) => {
        const qty = parseFloat(String(l.quantity) || '0');
        const unit = parseFloat(String(l.unitPrice) || '0');
        const disc = parseFloat(String(l.discountAmount) || '0');
        const rate = parseFloat(String(l.taxRate) || '0');
        const base = Math.max(0, qty * unit - disc);
        const tax = base * (rate / 100);
        const lineTot = base + tax;

        subtotalNum += qty * unit;
        discNum += disc;
        taxNum += tax;

        const revLedger = l.revenueLedgerId
          ? this.accountLedgers.find((al) => al.id === l.revenueLedgerId)
          : this.accountLedgers.find((al) => al.rootType === 'INCOME');

        return {
          id: `line-inv-${Date.now()}-${i + 1}`,
          lineNumber: i + 1,
          itemDescription: l.itemDescription.trim(),
          quantity: qty.toFixed(4),
          unitPrice: unit.toFixed(4),
          discountAmount: disc.toFixed(4),
          taxRate: rate.toFixed(4),
          taxAmount: tax.toFixed(4),
          lineTotal: lineTot.toFixed(4),
          revenueLedgerId: revLedger ? revLedger.id : null,
          revenueLedgerName: revLedger ? revLedger.name : null,
        };
      });

      const totalNum = subtotalNum - discNum + taxNum;
      subtotalStr = subtotalNum.toFixed(4);
      discStr = discNum.toFixed(4);
      taxStr = taxNum.toFixed(4);
      totalStr = totalNum.toFixed(4);
    }

    const updated: InvoiceItem = {
      ...current,
      customerId: input.customerId !== undefined ? input.customerId : current.customerId,
      customerName:
        input.customerName !== undefined ? input.customerName.trim() : current.customerName,
      customerEmail:
        input.customerEmail !== undefined ? input.customerEmail : current.customerEmail,
      customerPhone:
        input.customerPhone !== undefined ? input.customerPhone : current.customerPhone,
      customerAddress:
        input.customerAddress !== undefined ? input.customerAddress : current.customerAddress,
      customerTaxId:
        input.customerTaxId !== undefined ? input.customerTaxId : current.customerTaxId,
      invoiceDate: input.invoiceDate || current.invoiceDate,
      dueDate: input.dueDate || current.dueDate,
      notes: input.notes !== undefined ? input.notes : current.notes,
      terms: input.terms !== undefined ? input.terms : current.terms,
      documentTitle:
        input.documentTitle !== undefined ? input.documentTitle : current.documentTitle,
      subtotal: subtotalStr,
      discountTotal: discStr,
      taxTotal: taxStr,
      total: totalStr,
      balanceDue: totalStr,
      lines,
    };

    this.invoices[idx] = updated;
    return updated;
  }

  issueInvoice(
    id: string,
    options?: {
      receivablesLedgerId?: string;
      revenueLedgerId?: string;
      taxPayableLedgerId?: string;
    },
    user?: AuthUser | null
  ): InvoiceItem {
    const idx = this.invoices.findIndex((inv) => inv.id === id);
    if (idx === -1) {
      throw new Error(`Invoice with id "${id}" not found.`);
    }
    const invoice = this.invoices[idx];
    const now = new Date().toISOString();

    const arLedger =
      (options?.receivablesLedgerId
        ? this.accountLedgers.find((l) => l.id === options.receivablesLedgerId)
        : this.accountLedgers.find((l) => l.name.toLowerCase().includes('receivable'))) ||
      this.accountLedgers[0] ||
      PREVIEW_ACCOUNT_LEDGERS[4];

    const revLedger =
      (options?.revenueLedgerId
        ? this.accountLedgers.find((l) => l.id === options.revenueLedgerId)
        : this.accountLedgers.find((l) => l.rootType === 'INCOME')) ||
      this.accountLedgers[0] ||
      PREVIEW_ACCOUNT_LEDGERS[9];

    // Create posted journal entry for invoice
    const jVoucher = this.createJournal(
      {
        entryDate: invoice.invoiceDate,
        narration: `Sales Invoice ${invoice.invoiceNumber} to ${invoice.customerName}`,
        reference: invoice.invoiceNumber,
        lines: [
          {
            ledgerId: arLedger.id,
            debit: invoice.total,
            credit: '0.0000',
            description: `Trade receivable for ${invoice.invoiceNumber}`,
          },
          {
            ledgerId: revLedger.id,
            debit: '0.0000',
            credit: invoice.total,
            description: `Revenue from invoice ${invoice.invoiceNumber}`,
          },
        ],
        autoPost: true,
      },
      user
    );

    const updated: InvoiceItem = {
      ...invoice,
      status: 'ISSUED',
      issuedAt: now,
      issuedByUserName: user?.fullName || 'Preview Admin',
      journalEntryId: jVoucher.id,
      journalVoucherNumber: jVoucher.voucherNumber,
    };
    this.invoices[idx] = updated;
    return updated;
  }

  voidInvoice(id: string, reason?: string, user?: AuthUser | null): InvoiceItem {
    const idx = this.invoices.findIndex((inv) => inv.id === id);
    if (idx === -1) {
      throw new Error(`Invoice with id "${id}" not found.`);
    }
    const invoice = this.invoices[idx];
    const now = new Date().toISOString();

    if (invoice.journalEntryId) {
      try {
        this.reverseJournal(
          invoice.journalEntryId,
          reason || 'Invoice voided in preview mode',
          user
        );
      } catch {
        // journal might already be reversed
      }
    }

    const updated: InvoiceItem = {
      ...invoice,
      status: 'VOID',
      voidedAt: now,
      voidedByUserName: user?.fullName || 'Preview Admin',
      voidReason: reason || 'Voided in preview demo',
    };
    this.invoices[idx] = updated;
    return updated;
  }

  // ==========================================
  // In-Memory Customer Receipts (Preview Exploration)
  // ==========================================

  getReceipts(filters?: {
    status?: string;
    search?: string;
    fromDate?: string;
    toDate?: string;
  }): CustomerReceiptItem[] {
    let result = [...this.receipts];
    if (filters?.status && filters.status !== 'ALL') {
      result = result.filter((r) => r.status === filters.status);
    }
    if (filters?.fromDate) {
      result = result.filter((r) => r.receiptDate >= filters.fromDate!);
    }
    if (filters?.toDate) {
      result = result.filter((r) => r.receiptDate <= filters.toDate!);
    }
    if (filters?.search) {
      const q = filters.search.toLowerCase().trim();
      result = result.filter(
        (r) =>
          r.receiptNumber.toLowerCase().includes(q) ||
          r.customerName.toLowerCase().includes(q) ||
          (r.referenceNumber && r.referenceNumber.toLowerCase().includes(q))
      );
    }
    return result;
  }

  getReceiptCreditLedgers(): ReceiptCreditEligibleLedgerItem[] {
    const bankLedgerIds = new Set(
      this.companyBankAccounts.map((b) => b.ledgerId).filter((id): id is string => Boolean(id))
    );
    const activeLedgers = this.accountLedgers.filter(
      (l) =>
        l.isActive &&
        !bankLedgerIds.has(l.id) &&
        !(l.rootType === 'ASSET' && /\b(cash|bank|vault|till)\b/i.test(l.name)) &&
        !(l.rootType === 'EXPENSE' && /\b(salary|salaries|payroll|wages)\b/i.test(l.name))
    );

    return activeLedgers.map((l) => {
      const allowedLineTypes: ReceiptLineType[] = [];
      if (l.rootType === 'ASSET' && /\b(receivable|debtor|customer|ar)\b/i.test(l.name)) {
        allowedLineTypes.push('CUSTOMER_RECEIVABLE');
      } else if (l.rootType === 'INCOME') {
        allowedLineTypes.push('DIRECT_REVENUE');
      } else {
        allowedLineTypes.push('OTHER_LEDGER');
      }
      return {
        id: l.id,
        code: l.code ?? null,
        name: l.name,
        groupId: l.groupId,
        groupName: l.groupName || l.rootType,
        rootType: l.rootType,
        allowedLineTypes,
      };
    });
  }

  createReceipt(
    input: CreateCustomerReceiptRequest,
    user?: AuthUser | null
  ): CustomerReceiptItem {
    const seq = (this.receipts.length + 1).toString().padStart(4, '0');
    const receiptNumber = `CR-${new Date().getFullYear()}-${seq}`;
    const now = new Date().toISOString();
    const receiptId = `preview-rct-${Date.now()}`;

    const customer = this.customers.find((c) => c.id === input.customerId);
    const recLedger = this.accountLedgers.find((l) => l.id === input.receivingLedgerId);
    const defaultArLedger =
      (input.receivableLedgerId
        ? this.accountLedgers.find((l) => l.id === input.receivableLedgerId)
        : customer?.receivableLedgerId
          ? this.accountLedgers.find((l) => l.id === customer.receivableLedgerId)
          : this.accountLedgers.find((l) =>
              l.name.toLowerCase().includes('receivable')
            )) ||
      this.accountLedgers[0] ||
      PREVIEW_ACCOUNT_LEDGERS[4];

    const hasExplicitLines = Array.isArray(input.lines) && input.lines.length > 0;
    const mappedLines: CustomerReceiptLineItem[] = [];
    let totalAmount = new Decimal(0);
    let receivableAmount = new Decimal(0);
    let firstArLedger: AccountLedgerItem | null = null;

    if (hasExplicitLines) {
      input.lines!.forEach((rawLine, idx) => {
        const lineAmt = new Decimal(String(rawLine.amount || '0')).toDecimalPlaces(4);
        if (lineAmt.lte(0)) {
          throw new Error(`Line ${idx + 1}: Receipt line amount must be greater than zero.`);
        }
        if (rawLine.ledgerId === input.receivingLedgerId) {
          throw new Error(`Line ${idx + 1}: Credit ledger cannot match Receiving Cash/Bank ledger.`);
        }
        const targetLedger = this.accountLedgers.find((l) => l.id === rawLine.ledgerId && l.isActive);
        if (!targetLedger) {
          throw new Error(`Line ${idx + 1}: Selected credit ledger is invalid or inactive.`);
        }
        if (
          targetLedger.rootType === 'EXPENSE' &&
          /\b(salary|salaries|payroll|wages)\b/i.test(targetLedger.name)
        ) {
          throw new Error(`Line ${idx + 1}: Payroll Salary Expense ledger cannot be credited in a Receipt.`);
        }
        const lineType: ReceiptLineType = rawLine.lineType || 'DIRECT_REVENUE';
        if (lineType === 'DIRECT_REVENUE' && targetLedger.rootType !== 'INCOME') {
          throw new Error(`Line ${idx + 1}: Direct Revenue line requires an active INCOME ledger.`);
        }
        if (lineType === 'CUSTOMER_RECEIVABLE') {
          receivableAmount = receivableAmount.plus(lineAmt).toDecimalPlaces(4);
          if (!firstArLedger) firstArLedger = targetLedger;
        }
        totalAmount = totalAmount.plus(lineAmt).toDecimalPlaces(4);
        mappedLines.push({
          id: `preview-rline-${Date.now()}-${idx + 1}`,
          receiptId,
          lineNumber: idx + 1,
          lineType,
          ledgerId: targetLedger.id,
          ledgerCode: targetLedger.code ?? null,
          ledgerName: targetLedger.name,
          ledgerRootType: targetLedger.rootType,
          amount: lineAmt.toFixed(4),
          description: rawLine.description?.trim() || null,
          referenceNumber: rawLine.referenceNumber?.trim() || null,
        });
      });

      if (input.amount !== undefined && input.amount !== null && String(input.amount).trim() !== '') {
        const declared = new Decimal(String(input.amount)).toDecimalPlaces(4);
        if (!declared.equals(totalAmount)) {
          throw new Error(
            `Header amount (${declared.toFixed(4)}) does not match sum of receipt lines (${totalAmount.toFixed(4)}).`
          );
        }
      }
    } else {
      const legacyAmt = new Decimal(String(input.amount || '0')).toDecimalPlaces(4);
      if (legacyAmt.lte(0)) {
        throw new Error('Receipt amount must be greater than zero.');
      }
      totalAmount = legacyAmt;
      receivableAmount = legacyAmt;
      firstArLedger = defaultArLedger;
      mappedLines.push({
        id: `preview-rline-legacy-${receiptId}`,
        receiptId,
        lineNumber: 1,
        lineType: 'CUSTOMER_RECEIVABLE',
        ledgerId: defaultArLedger.id,
        ledgerCode: defaultArLedger.code ?? null,
        ledgerName: defaultArLedger.name,
        ledgerRootType: defaultArLedger.rootType,
        amount: legacyAmt.toFixed(4),
        description: input.notes?.trim() || null,
        referenceNumber: input.referenceNumber?.trim() || null,
      });
    }

    let totalAlloc = new Decimal(0);
    for (const a of input.allocations || []) {
      totalAlloc = totalAlloc.plus(new Decimal(String(a.amount || '0')).toDecimalPlaces(4));
    }
    if (totalAlloc.gt(receivableAmount)) {
      throw new Error(
        `Total invoice allocations (${totalAlloc.toFixed(4)}) cannot exceed Customer Receivable line amount (${receivableAmount.toFixed(4)}).`
      );
    }

    const allocations = (input.allocations || []).map((a, idx) => {
      const allocAmt = new Decimal(String(a.amount || '0')).toDecimalPlaces(4);
      const targetInv = this.invoices.find((i) => i.id === a.invoiceId);
      if (targetInv) {
        const curPaid = new Decimal(targetInv.amountPaid || '0').plus(allocAmt).toDecimalPlaces(4);
        const curBal = Decimal.max(
          new Decimal(0),
          new Decimal(targetInv.balanceDue || '0').minus(allocAmt).toDecimalPlaces(4)
        );
        targetInv.amountPaid = curPaid.toFixed(4);
        targetInv.balanceDue = curBal.toFixed(4);
        targetInv.status = curBal.lte(new Decimal('0.0001')) ? 'PAID' : 'PARTIALLY_PAID';
      }
      return {
        id: `alloc-${Date.now()}-${idx + 1}`,
        receiptId,
        invoiceId: a.invoiceId,
        invoiceNumber: targetInv?.invoiceNumber || '',
        invoiceTotal: targetInv?.total || '0.0000',
        allocatedAmount: allocAmt.toFixed(4),
      };
    });

    const unallocAmt = Decimal.max(
      new Decimal(0),
      receivableAmount.minus(totalAlloc).toDecimalPlaces(4)
    );

    // Auto-create and post balanced multi-line journal voucher for receipt
    const journalLines = [
      {
        ledgerId: recLedger?.id || this.accountLedgers[0].id,
        debit: totalAmount.toFixed(4),
        credit: '0.0000',
        description: `Payment received in ${recLedger?.name || 'Bank/Cash'}`,
      },
      ...mappedLines.map((line) => ({
        ledgerId: line.ledgerId,
        debit: '0.0000',
        credit: line.amount,
        description:
          line.description ||
          (line.lineType === 'CUSTOMER_RECEIVABLE'
            ? `Accounts receivable settlement for ${customer?.name || 'Customer'}`
            : `Receipt allocation — ${line.ledgerName}`),
      })),
    ];

    const jVoucher = this.createJournal(
      {
        entryDate: input.receiptDate,
        narration: `Customer payment received from ${customer?.name || 'Customer'}. Ref: ${input.referenceNumber || receiptNumber}`,
        reference: input.referenceNumber || receiptNumber,
        lines: journalLines,
        autoPost: true,
      },
      user
    );

    const resolvedArLedger = receivableAmount.gt(0) ? firstArLedger || defaultArLedger : null;
    const newReceipt: CustomerReceiptItem = {
      id: receiptId,
      companyId: 'preview-company-id',
      receiptNumber,
      receiptDate: input.receiptDate,
      customerId: input.customerId,
      customerName: customer?.name || 'Customer',
      amount: totalAmount.toFixed(4),
      receivableAmount: receivableAmount.toFixed(4),
      allocatedTotal: totalAlloc.toFixed(4),
      unallocatedAmount: unallocAmt.toFixed(4),
      paymentMethod: input.paymentMethod,
      referenceNumber: input.referenceNumber || null,
      receivingLedgerId: input.receivingLedgerId,
      receivingLedgerName: recLedger?.name || 'Cash/Bank',
      receivableLedgerId: resolvedArLedger?.id ?? null,
      receivableLedgerName:
        resolvedArLedger?.name ||
        (mappedLines.length > 1
          ? `${mappedLines[0].ledgerName} (+${mappedLines.length - 1} more)`
          : mappedLines[0]?.ledgerName || ''),
      journalEntryId: jVoucher.id,
      journalVoucherNumber: jVoucher.voucherNumber,
      status: 'POSTED',
      notes: input.notes || null,
      voidedAt: null,
      voidedByUserName: null,
      voidReason: null,
      createdByUserName: user?.fullName || 'Preview Admin',
      createdAt: now,
      allocations,
      lines: mappedLines,
      lineCount: mappedLines.length,
    };

    this.receipts = [newReceipt, ...this.receipts];
    return newReceipt;
  }

  voidReceipt(
    id: string,
    reason?: string,
    user?: AuthUser | null
  ): CustomerReceiptItem {
    const idx = this.receipts.findIndex((r) => r.id === id);
    if (idx === -1) {
      throw new Error(`Receipt with id "${id}" not found.`);
    }
    const receipt = this.receipts[idx];
    const now = new Date().toISOString();

    // Restore invoice balances
    for (const alloc of receipt.allocations) {
      const inv = this.invoices.find((i) => i.id === alloc.invoiceId);
      if (inv) {
        const allocNum = parseFloat(alloc.allocatedAmount || '0');
        const curPaid = Math.max(0, parseFloat(inv.amountPaid || '0') - allocNum);
        const curBal = parseFloat(inv.balanceDue || '0') + allocNum;
        inv.amountPaid = curPaid.toFixed(4);
        inv.balanceDue = curBal.toFixed(4);
        inv.status = 'ISSUED';
      }
    }

    // Reverse journal voucher if present
    if (receipt.journalEntryId) {
      try {
        this.reverseJournal(
          receipt.journalEntryId,
          reason || 'Receipt voided in preview mode',
          user
        );
      } catch {
        // journal might already be reversed
      }
    }

    const updated: CustomerReceiptItem = {
      ...receipt,
      status: 'VOID',
      voidedAt: now,
      voidedByUserName: user?.fullName || 'Preview Admin',
      voidReason: reason || 'Voided in preview demo',
    };
    this.receipts[idx] = updated;
    return updated;
  }

  // ==========================================
  // In-Memory Financial Reports (Deterministic Preview)
  // ==========================================

  private classifyPreviewAccount(name: string, groupName?: string): 'CASH' | 'BANK' | 'OTHER' {
    const text = `${name} ${groupName || ''}`.toLowerCase();
    if (
      /\b(receivable|debtor|inventory|stock|equipment|machinery|building|furniture|vehicle|asset\s*clearing|fixed\s*asset|payable|creditor)\b/i.test(
        text
      )
    ) {
      return 'OTHER';
    }
    if (/\b(cash|vault|till|drawer|petty)\b/i.test(text)) {
      return 'CASH';
    }
    if (
      /\b(bank|checking|savings|deposit|current account|treasury|wire|jpmorgan|chase|bofa|citi|wells|barclays|hsbc|svb)\b/i.test(
        text
      )
    ) {
      return 'BANK';
    }
    return 'OTHER';
  }

  private getAllPostedEntries(): Array<{
    id: string;
    voucherNumber: string;
    entryDate: string;
    narration: string;
    reference?: string | null;
    lines: Array<{
      id?: string;
      ledgerId: string;
      ledgerName?: string;
      ledgerCode?: string | null;
      lineNumber: number;
      debit: string;
      credit: string;
      description?: string | null;
    }>;
  }> {
    const jList = this.journals.filter((j) => j.status === 'POSTED' || j.status === 'REVERSED');
    const cList = this.contraEntries
      .filter((c) => c.status === 'POSTED' || c.status === 'REVERSED')
      .map((c) => ({
        id: c.id,
        voucherNumber: c.voucherNumber,
        entryDate: c.entryDate,
        narration: c.narration,
        reference: c.reference,
        lines: c.lines,
      }));
    return [...jList, ...cList];
  }

  getCashOrBankBook(
    bookType: CashBankBookType,
    options?: { ledgerId?: string; fromDate?: string; toDate?: string }
  ): CashBankBookReport {
    const fromDate = options?.fromDate || '1970-01-01';
    const toDate = options?.toDate || '2099-12-31';

    const eligible: CashBankBookEligibleLedger[] = [];
    for (const l of this.accountLedgers) {
      if (l.rootType === 'ASSET') {
        const cat = this.classifyPreviewAccount(l.name, l.groupName);
        if (cat !== 'OTHER') {
          eligible.push({
            id: l.id,
            name: l.name,
            code: l.code ?? null,
            currency: l.currency,
            category: cat,
            currentBalance: l.currentBalance || l.openingBalance,
            currentBalanceType: l.currentBalanceType || l.openingBalanceType,
          });
        }
      }
    }

    let targetLedger: AccountLedgerItem | undefined;
    if (options?.ledgerId) {
      targetLedger = this.accountLedgers.find((l) => l.id === options.ledgerId);
    } else {
      const matchEligible = eligible.find((e) => e.category === bookType);
      if (matchEligible) {
        targetLedger = this.accountLedgers.find((l) => l.id === matchEligible.id);
      } else {
        targetLedger = this.accountLedgers.find((l) => l.rootType === 'ASSET');
      }
    }

    if (!targetLedger) {
      return {
        companyId: 'preview-company-id',
        bookType,
        ledger: null,
        eligibleLedgers: eligible,
        fromDate,
        toDate,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        lines: [],
        totalDebit: '0.0000',
        totalCredit: '0.0000',
        closingBalance: '0.0000',
        closingBalanceType: 'DEBIT',
      };
    }

    const allPosted = this.getAllPostedEntries();

    // Opening balance calculation: configured opening balance + transactions before fromDate
    let initialDebit =
      targetLedger.openingBalanceType === 'DEBIT' ? parseFloat(targetLedger.openingBalance) : 0;
    let initialCredit =
      targetLedger.openingBalanceType === 'CREDIT' ? parseFloat(targetLedger.openingBalance) : 0;

    const periodPostings: Array<{
      journalId: string;
      voucherNumber: string;
      entryDate: string;
      reference?: string | null;
      narration: string;
      counterpartyAccount: string;
      counterpartyLedgerId?: string | null;
      debit: number;
      credit: number;
      lineNumber: number;
    }> = [];

    for (const entry of allPosted) {
      const targetLines = entry.lines.filter((l) => l.ledgerId === targetLedger!.id);
      for (const line of targetLines) {
        const d = parseFloat(line.debit || '0');
        const c = parseFloat(line.credit || '0');

        if (entry.entryDate < fromDate) {
          initialDebit += d;
          initialCredit += c;
        } else if (entry.entryDate <= toDate) {
          const opposing = entry.lines.filter((l) => l.ledgerId !== targetLedger!.id);
          let counterpartyAccount = '';
          let counterpartyLedgerId: string | null = null;
          if (opposing.length === 1) {
            counterpartyAccount = opposing[0].ledgerName || 'Opposing Account';
            counterpartyLedgerId = opposing[0].ledgerId;
          } else if (opposing.length > 1) {
            counterpartyAccount = opposing.map((o) => o.ledgerName || 'Account').join(', ');
          } else {
            counterpartyAccount = line.description || entry.narration || targetLedger.name;
          }

          periodPostings.push({
            journalId: entry.id,
            voucherNumber: entry.voucherNumber,
            entryDate: entry.entryDate,
            reference: entry.reference,
            narration: line.description || entry.narration,
            counterpartyAccount,
            counterpartyLedgerId,
            debit: d,
            credit: c,
            lineNumber: line.lineNumber,
          });
        }
      }
    }

    // Sort chronologically
    periodPostings.sort((a, b) => {
      if (a.entryDate !== b.entryDate) return a.entryDate.localeCompare(b.entryDate);
      if (a.voucherNumber !== b.voucherNumber) return a.voucherNumber.localeCompare(b.voucherNumber);
      return a.lineNumber - b.lineNumber;
    });

    const netStart = initialDebit - initialCredit;
    const startingBalance = Math.abs(netStart).toFixed(4);
    const startingBalanceType: BalanceType = netStart >= 0 ? 'DEBIT' : 'CREDIT';

    let currentNetDebit = initialDebit;
    let currentNetCredit = initialCredit;
    let periodTotalDebit = 0;
    let periodTotalCredit = 0;

    const reportLines: CashBankBookLine[] = [];

    for (const post of periodPostings) {
      periodTotalDebit += post.debit;
      periodTotalCredit += post.credit;

      currentNetDebit += post.debit;
      currentNetCredit += post.credit;

      const net = currentNetDebit - currentNetCredit;
      const runningBalance = Math.abs(net).toFixed(4);
      const runningBalanceType: BalanceType = net >= 0 ? 'DEBIT' : 'CREDIT';

      reportLines.push({
        journalId: post.journalId,
        voucherNumber: post.voucherNumber,
        entryDate: post.entryDate,
        reference: post.reference,
        narration: post.narration,
        counterpartyAccount: post.counterpartyAccount,
        counterpartyLedgerId: post.counterpartyLedgerId,
        debit: post.debit.toFixed(4),
        credit: post.credit.toFixed(4),
        runningBalance,
        runningBalanceType,
      });
    }

    const finalNet = currentNetDebit - currentNetCredit;
    const closingBalance = Math.abs(finalNet).toFixed(4);
    const closingBalanceType: BalanceType = finalNet >= 0 ? 'DEBIT' : 'CREDIT';

    return {
      companyId: 'preview-company-id',
      bookType,
      ledger: targetLedger,
      eligibleLedgers: eligible,
      fromDate,
      toDate,
      openingBalance: startingBalance,
      openingBalanceType: startingBalanceType,
      lines: reportLines,
      totalDebit: periodTotalDebit.toFixed(4),
      totalCredit: periodTotalCredit.toFixed(4),
      closingBalance,
      closingBalanceType,
    };
  }

  getCashBook(options?: { ledgerId?: string; fromDate?: string; toDate?: string }): CashBankBookReport {
    return this.getCashOrBankBook('CASH', options);
  }

  getBankBook(options?: { ledgerId?: string; fromDate?: string; toDate?: string }): CashBankBookReport {
    return this.getCashOrBankBook('BANK', options);
  }

  getLedgerStatement(
    ledgerId: string,
    options?: { fromDate?: string; toDate?: string }
  ): LedgerStatementReport {
    const fromDate = options?.fromDate || '1970-01-01';
    const toDate = options?.toDate || '2099-12-31';
    const ledger = this.accountLedgers.find((l) => l.id === ledgerId) || this.accountLedgers[0];
    const isAssetOrExpense = ledger.rootType === 'ASSET' || ledger.rootType === 'EXPENSE';

    const ob = new Decimal(ledger.openingBalance || '0');
    let initialDebit = ledger.openingBalanceType === 'DEBIT' ? ob : new Decimal(0);
    let initialCredit = ledger.openingBalanceType === 'CREDIT' ? ob : new Decimal(0);

    const allPosted = this.getAllPostedEntries();
    const periodLines: Array<{
      lineId: string;
      journalId: string;
      voucherNumber: string;
      entryDate: string;
      reference?: string | null;
      narration: string;
      debit: Decimal;
      credit: Decimal;
      lineNumber: number;
    }> = [];

    for (const entry of allPosted) {
      const matchLines = entry.lines.filter((l) => l.ledgerId === ledger.id);
      for (const line of matchLines) {
        const d = new Decimal(line.debit || '0');
        const c = new Decimal(line.credit || '0');
        if (entry.entryDate < fromDate) {
          initialDebit = initialDebit.plus(d);
          initialCredit = initialCredit.plus(c);
        } else if (entry.entryDate <= toDate) {
          periodLines.push({
            lineId: line.id || `${entry.id}-${line.lineNumber}`,
            journalId: entry.id,
            voucherNumber: entry.voucherNumber,
            entryDate: entry.entryDate,
            reference: entry.reference,
            narration: line.description || entry.narration,
            debit: d,
            credit: c,
            lineNumber: line.lineNumber,
          });
        }
      }
    }

    periodLines.sort((a, b) => {
      if (a.entryDate !== b.entryDate) return a.entryDate.localeCompare(b.entryDate);
      if (a.voucherNumber !== b.voucherNumber) return a.voucherNumber.localeCompare(b.voucherNumber);
      return a.lineNumber - b.lineNumber;
    });

    const netStart = isAssetOrExpense
      ? initialDebit.minus(initialCredit)
      : initialCredit.minus(initialDebit);
    const startBalType: BalanceType = netStart.gte(0)
      ? isAssetOrExpense
        ? 'DEBIT'
        : 'CREDIT'
      : isAssetOrExpense
        ? 'CREDIT'
        : 'DEBIT';

    let curDebit = initialDebit;
    let curCredit = initialCredit;
    let periodD = new Decimal(0);
    let periodC = new Decimal(0);

    const statementLines: LedgerStatementLine[] = [];
    for (const p of periodLines) {
      periodD = periodD.plus(p.debit);
      periodC = periodC.plus(p.credit);
      curDebit = curDebit.plus(p.debit);
      curCredit = curCredit.plus(p.credit);

      const net = isAssetOrExpense ? curDebit.minus(curCredit) : curCredit.minus(curDebit);
      const runningBalanceType: BalanceType = net.gte(0)
        ? isAssetOrExpense
          ? 'DEBIT'
          : 'CREDIT'
        : isAssetOrExpense
          ? 'CREDIT'
          : 'DEBIT';

      statementLines.push({
        lineId: p.lineId,
        journalId: p.journalId,
        voucherNumber: p.voucherNumber,
        entryDate: p.entryDate,
        narration: p.narration,
        reference: p.reference,
        debit: p.debit.toFixed(4),
        credit: p.credit.toFixed(4),
        runningBalance: net.abs().toFixed(4),
        runningBalanceType,
      });
    }

    const finalNet = isAssetOrExpense ? curDebit.minus(curCredit) : curCredit.minus(curDebit);
    const closeType: BalanceType = finalNet.gte(0)
      ? isAssetOrExpense
        ? 'DEBIT'
        : 'CREDIT'
      : isAssetOrExpense
        ? 'CREDIT'
        : 'DEBIT';

    return {
      ledger,
      fromDate,
      toDate,
      openingBalance: netStart.abs().toFixed(4),
      openingBalanceType: startBalType,
      lines: statementLines,
      totalDebit: periodD.toFixed(4),
      totalCredit: periodC.toFixed(4),
      closingBalance: finalNet.abs().toFixed(4),
      closingBalanceType: closeType,
    };
  }

  getTrialBalance(options?: { fromDate?: string; toDate?: string }): TrialBalanceReport {
    const fromDate = options?.fromDate || '1970-01-01';
    const toDate = options?.toDate || '2099-12-31';
    const allPosted = this.getAllPostedEntries();

    // BR-5 Multi-currency guardrail for preview consolidated reports
    const currencies = new Set<string>();
    for (const ledger of this.accountLedgers) {
      const ob = new Decimal(ledger.openingBalance || '0');
      const hasActivity =
        ledger.isActive ||
        !ob.isZero() ||
        allPosted.some(
          (entry) =>
            entry.entryDate <= toDate && entry.lines.some((line) => line.ledgerId === ledger.id)
        );
      if (hasActivity) {
        currencies.add((ledger.currency || 'USD').trim().toUpperCase());
      }
    }
    if (currencies.size > 1) {
      const err = new Error(
        `Consolidated financial reports do not support mixed ledger currencies (${Array.from(currencies).sort().join(', ')}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 422;
      (err as { statusCode?: number; code?: string }).code =
        'MIXED_CURRENCY_CONSOLIDATION_UNSUPPORTED';
      throw err;
    }
    const consolidatedCurrency = currencies.size === 1 ? Array.from(currencies)[0] : 'USD';

    let grandOpenD = new Decimal(0);
    let grandOpenC = new Decimal(0);
    let grandPeriodD = new Decimal(0);
    let grandPeriodC = new Decimal(0);
    let grandCloseD = new Decimal(0);
    let grandCloseC = new Decimal(0);

    const rows: TrialBalanceRow[] = [];

    for (const ledger of this.accountLedgers) {
      const initialOb = new Decimal(ledger.openingBalance || '0');
      let grossOpD = ledger.openingBalanceType === 'DEBIT' ? initialOb : new Decimal(0);
      let grossOpC = ledger.openingBalanceType === 'CREDIT' ? initialOb : new Decimal(0);
      let pD = new Decimal(0);
      let pC = new Decimal(0);

      for (const entry of allPosted) {
        if (entry.entryDate > toDate) continue;
        const matchingLines = entry.lines.filter((l) => l.ledgerId === ledger.id);
        for (const line of matchingLines) {
          const d = new Decimal(line.debit || '0');
          const c = new Decimal(line.credit || '0');
          if (entry.entryDate < fromDate) {
            grossOpD = grossOpD.plus(d);
            grossOpC = grossOpC.plus(c);
          } else {
            pD = pD.plus(d);
            pC = pC.plus(c);
          }
        }
      }

      // BR-2: Net Opening Balance (single side per ledger)
      let opD = new Decimal(0);
      let opC = new Decimal(0);
      const openNet = grossOpD.minus(grossOpC);
      if (openNet.gt(0)) opD = openNet;
      else if (openNet.lt(0)) opC = openNet.abs();

      // BR-2: Net Closing Balance (single side per ledger)
      const totalD = opD.plus(pD);
      const totalC = opC.plus(pC);
      let closeD = new Decimal(0);
      let closeC = new Decimal(0);
      const closeNet = totalD.minus(totalC);
      if (closeNet.gt(0)) closeD = closeNet;
      else if (closeNet.lt(0)) closeC = closeNet.abs();

      if (
        opD.isZero() &&
        opC.isZero() &&
        pD.isZero() &&
        pC.isZero() &&
        closeD.isZero() &&
        closeC.isZero()
      ) {
        continue;
      }

      grandOpenD = grandOpenD.plus(opD);
      grandOpenC = grandOpenC.plus(opC);
      grandPeriodD = grandPeriodD.plus(pD);
      grandPeriodC = grandPeriodC.plus(pC);
      grandCloseD = grandCloseD.plus(closeD);
      grandCloseC = grandCloseC.plus(closeC);

      rows.push({
        ledgerId: ledger.id,
        code: ledger.code || '',
        name: ledger.name,
        rootType: ledger.rootType || 'ASSET',
        groupName: ledger.groupName || 'Assets',
        currency: ledger.currency || consolidatedCurrency,
        openingDebit: opD.toFixed(4),
        openingCredit: opC.toFixed(4),
        periodDebit: pD.toFixed(4),
        periodCredit: pC.toFixed(4),
        closingDebit: closeD.toFixed(4),
        closingCredit: closeC.toFixed(4),
      });
    }

    const openingImbalance = grandOpenD.minus(grandOpenC).abs();
    const periodImbalance = grandPeriodD.minus(grandPeriodC).abs();
    const closingImbalance = grandCloseD.minus(grandCloseC).abs();
    const isOpeningBalanced = openingImbalance.isZero();
    const isPeriodBalanced = periodImbalance.isZero();
    const isClosingBalanced = closingImbalance.isZero();
    const isBalanced = isOpeningBalanced && isPeriodBalanced && isClosingBalanced;
    const imbalanceAmount = !isClosingBalanced
      ? closingImbalance
      : !isOpeningBalanced
        ? openingImbalance
        : !isPeriodBalanced
          ? periodImbalance
          : new Decimal(0);

    return {
      companyId: 'preview-company-id',
      currency: consolidatedCurrency,
      fromDate,
      toDate,
      rows,
      totalOpeningDebit: grandOpenD.toFixed(4),
      totalOpeningCredit: grandOpenC.toFixed(4),
      totalPeriodDebit: grandPeriodD.toFixed(4),
      totalPeriodCredit: grandPeriodC.toFixed(4),
      totalClosingDebit: grandCloseD.toFixed(4),
      totalClosingCredit: grandCloseC.toFixed(4),
      isOpeningBalanced,
      isPeriodBalanced,
      isClosingBalanced,
      openingImbalanceAmount: openingImbalance.toFixed(4),
      periodImbalanceAmount: periodImbalance.toFixed(4),
      closingImbalanceAmount: closingImbalance.toFixed(4),
      isBalanced,
      reconciliationStatus: isBalanced ? 'BALANCED' : 'DISCREPANCY',
      imbalanceAmount: imbalanceAmount.toFixed(4),
    };
  }

  getProfitAndLoss(options?: { fromDate?: string; toDate?: string }): ProfitAndLossReport {
    const tb = this.getTrialBalance(options);

    const incomeMap = new Map<
      string,
      { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
    >();
    const expenseMap = new Map<
      string,
      { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
    >();

    let totalIncome = new Decimal(0);
    let totalExpense = new Decimal(0);

    for (const r of tb.rows) {
      if (r.rootType === 'INCOME') {
        // BR-1: Period-only Income activity
        const amt = new Decimal(r.periodCredit).minus(new Decimal(r.periodDebit));
        if (amt.isZero()) continue;
        const g = incomeMap.get(r.groupName) || { ledgers: [], subtotal: new Decimal(0) };
        g.ledgers.push({ name: r.name, code: r.code, amount: amt.toFixed(4) });
        g.subtotal = g.subtotal.plus(amt);
        incomeMap.set(r.groupName, g);
        totalIncome = totalIncome.plus(amt);
      } else if (r.rootType === 'EXPENSE') {
        // BR-1: Period-only Expense activity
        const amt = new Decimal(r.periodDebit).minus(new Decimal(r.periodCredit));
        if (amt.isZero()) continue;
        const g = expenseMap.get(r.groupName) || { ledgers: [], subtotal: new Decimal(0) };
        g.ledgers.push({ name: r.name, code: r.code, amount: amt.toFixed(4) });
        g.subtotal = g.subtotal.plus(amt);
        expenseMap.set(r.groupName, g);
        totalExpense = totalExpense.plus(amt);
      }
    }

    const netProfit = totalIncome.minus(totalExpense);

    return {
      companyId: 'preview-company-id',
      currency: tb.currency,
      fromDate: tb.fromDate,
      toDate: tb.toDate,
      incomeGroups: Array.from(incomeMap.entries()).map(([groupName, data]) => ({
        groupName,
        ledgers: data.ledgers,
        subtotal: data.subtotal.toFixed(4),
      })),
      totalIncome: totalIncome.toFixed(4),
      expenseGroups: Array.from(expenseMap.entries()).map(([groupName, data]) => ({
        groupName,
        ledgers: data.ledgers,
        subtotal: data.subtotal.toFixed(4),
      })),
      totalExpense: totalExpense.toFixed(4),
      netProfit: netProfit.toFixed(4),
      isProfitable: netProfit.gte(0),
    };
  }

  getBalanceSheet(options?: { asOfDate?: string }): BalanceSheetReport {
    const asOfDate = options?.asOfDate || new Date().toISOString().split('T')[0];
    // BR-1: Single TB scan through asOfDate for Assets, Liabilities, Equity, and Cumulative Unclosed Net Profit
    const tb = this.getTrialBalance({ toDate: asOfDate });

    const assetMap = new Map<
      string,
      { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
    >();
    const liabilityMap = new Map<
      string,
      { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
    >();
    const equityMap = new Map<
      string,
      { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
    >();

    let totalAssets = new Decimal(0);
    let totalLiabilities = new Decimal(0);
    let baseEquity = new Decimal(0);
    let cumulativeIncome = new Decimal(0);
    let cumulativeExpense = new Decimal(0);

    for (const r of tb.rows) {
      if (r.rootType === 'ASSET') {
        const amt = new Decimal(r.closingDebit).minus(new Decimal(r.closingCredit));
        if (amt.isZero()) continue;
        const g = assetMap.get(r.groupName) || { ledgers: [], subtotal: new Decimal(0) };
        g.ledgers.push({ name: r.name, code: r.code, amount: amt.toFixed(4) });
        g.subtotal = g.subtotal.plus(amt);
        assetMap.set(r.groupName, g);
        totalAssets = totalAssets.plus(amt);
      } else if (r.rootType === 'LIABILITY') {
        const amt = new Decimal(r.closingCredit).minus(new Decimal(r.closingDebit));
        if (amt.isZero()) continue;
        const g = liabilityMap.get(r.groupName) || { ledgers: [], subtotal: new Decimal(0) };
        g.ledgers.push({ name: r.name, code: r.code, amount: amt.toFixed(4) });
        g.subtotal = g.subtotal.plus(amt);
        liabilityMap.set(r.groupName, g);
        totalLiabilities = totalLiabilities.plus(amt);
      } else if (r.rootType === 'EQUITY') {
        const amt = new Decimal(r.closingCredit).minus(new Decimal(r.closingDebit));
        if (amt.isZero()) continue;
        const g = equityMap.get(r.groupName) || { ledgers: [], subtotal: new Decimal(0) };
        g.ledgers.push({ name: r.name, code: r.code, amount: amt.toFixed(4) });
        g.subtotal = g.subtotal.plus(amt);
        equityMap.set(r.groupName, g);
        baseEquity = baseEquity.plus(amt);
      } else if (r.rootType === 'INCOME') {
        cumulativeIncome = cumulativeIncome.plus(
          new Decimal(r.closingCredit).minus(new Decimal(r.closingDebit))
        );
      } else if (r.rootType === 'EXPENSE') {
        cumulativeExpense = cumulativeExpense.plus(
          new Decimal(r.closingDebit).minus(new Decimal(r.closingCredit))
        );
      }
    }

    const currentPeriodProfit = cumulativeIncome.minus(cumulativeExpense);
    const totalEquity = baseEquity.plus(currentPeriodProfit);
    const totalLiabilitiesAndEquity = totalLiabilities.plus(totalEquity);
    const discrepancy = totalAssets.minus(totalLiabilitiesAndEquity).abs();
    const isBalanced = discrepancy.isZero();

    return {
      companyId: 'preview-company-id',
      currency: tb.currency,
      asOfDate,
      assetGroups: Array.from(assetMap.entries()).map(([groupName, data]) => ({
        groupName,
        ledgers: data.ledgers,
        subtotal: data.subtotal.toFixed(4),
      })),
      totalAssets: totalAssets.toFixed(4),
      liabilityGroups: Array.from(liabilityMap.entries()).map(([groupName, data]) => ({
        groupName,
        ledgers: data.ledgers,
        subtotal: data.subtotal.toFixed(4),
      })),
      totalLiabilities: totalLiabilities.toFixed(4),
      equityGroups: Array.from(equityMap.entries()).map(([groupName, data]) => ({
        groupName,
        ledgers: data.ledgers,
        subtotal: data.subtotal.toFixed(4),
      })),
      currentPeriodProfit: currentPeriodProfit.toFixed(4),
      totalEquity: totalEquity.toFixed(4),
      totalLiabilitiesAndEquity: totalLiabilitiesAndEquity.toFixed(4),
      isBalanced,
      discrepancy: discrepancy.toFixed(4),
    };
  }

  validateOpeningBalances(): OpeningBalanceValidationResult {
    let sumD = new Decimal(0);
    let sumC = new Decimal(0);
    let count = 0;
    for (const l of this.accountLedgers) {
      const val = new Decimal(l.openingBalance || '0');
      if (!val.isZero()) {
        count++;
        if (l.openingBalanceType === 'DEBIT') sumD = sumD.plus(val);
        else sumC = sumC.plus(val);
      }
    }
    const diff = sumD.minus(sumC).abs();
    const isBalanced = diff.isZero();
    return {
      isBalanced,
      totalOpeningDebit: sumD.toFixed(4),
      totalOpeningCredit: sumC.toFixed(4),
      discrepancy: diff.toFixed(4),
      unbalancedLedgersCount: isBalanced ? 0 : count,
      nonZeroOpeningLedgersCount: count,
    };
  }

  /**
   * Reset store to initial state (useful for test isolation)
   */
  reset(): void {
    this.users = [{ ...INITIAL_PREVIEW_ADMIN }];
    this.companySettings = { salesInvoiceEnabled: true };
    this.companyBankDetails = null;
    this.companyBankAccounts = [
      {
        id: 'preview-bank-1',
        companyId: 'preview-company-id',
        bankName: 'Primary Operating Bank',
        accountHolderName: 'CoreERP Preview Sandbox',
        accountNumber: '•••• •••• 4821',
        routingCode: '•••••0042',
        branchName: 'Main Commercial Branch',
        swiftBic: 'COREUS33',
        iban: null,
        upiId: null,
        accountType: 'CURRENT',
        currency: 'USD',
        isDefault: true,
        isActive: true,
        showOnInvoices: true,
        showOnQuotations: false,
        ledgerId: 'preview-ldr-1020',
        ledgerCode: '1020',
        ledgerName: 'Bank Operating Account',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    this.contraEntries = [...INITIAL_PREVIEW_CONTRA_ENTRIES];
    this.journals = [...PREVIEW_JOURNALS];
    this.customers = [...PREVIEW_CUSTOMERS];
    this.invoices = [...PREVIEW_INVOICES];
    this.receipts = [...PREVIEW_RECEIPTS];
    this.quotations = [...PREVIEW_QUOTATIONS];
    this.accountGroups = [...PREVIEW_ACCOUNT_GROUPS];
    this.accountLedgers = [...PREVIEW_ACCOUNT_LEDGERS];
    this.paymentVouchers = [
      {
        id: 'preview-pv-1',
        companyId: 'preview-company-id',
        voucherNumber: 'PV-2026-00001',
        voucherDate: '2026-02-10',
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: 'preview-ldr-2010',
        paidToLedgerCode: '2010',
        paidToLedgerName: 'Accounts Payable (Trade Creditors)',
        bankAccountId: 'preview-bank-1',
        bankAccountName: 'Primary Operating Bank',
        bankAccountMaskedNumber: '•••• •••• 4821',
        paymentFromLedgerId: 'preview-ldr-1020',
        paymentFromLedgerCode: '1020',
        paymentFromLedgerName: 'Operating Bank Account (JPMorgan)',
        currency: 'USD',
        amount: '1500.0000',
        supportsOutstandingBalance: true,
        outstandingBalanceSnapshot: '26400.0000',
        currentOutstandingBalance: '26400.0000',
        settlementAmount: '1500.0000',
        excessAdvanceAmount: '0.0000',
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'PREVIEW-UTR-001',
        narration: 'Preview supplier payable settlement (draft created by demo maker for four-eyes verification)',
        status: 'DRAFT',
        createdByUserId: 'preview-demo-maker',
        createdByUserName: 'Preview Maker Clerk',
        createdAt: '2026-02-10T09:00:00.000Z',
        updatedAt: '2026-02-10T09:00:00.000Z',
      },
    ];
  }

  getPaymentVouchers(filters?: {
    status?: PaymentVoucherStatus;
    category?: PaymentVoucherCategory;
    fromDate?: string;
    toDate?: string;
    search?: string;
  }): PaymentVoucherItem[] {
    let list = [...this.paymentVouchers];
    if (filters?.status) {
      list = list.filter((v) => v.status === filters.status);
    }
    if (filters?.category) {
      list = list.filter((v) => v.category === filters.category);
    }
    if (filters?.fromDate) {
      list = list.filter((v) => v.voucherDate >= filters.fromDate!);
    }
    if (filters?.toDate) {
      list = list.filter((v) => v.voucherDate <= filters.toDate!);
    }
    if (filters?.search) {
      const q = filters.search.trim().toLowerCase();
      list = list.filter(
        (v) =>
          v.voucherNumber.toLowerCase().includes(q) ||
          v.paidToLedgerName.toLowerCase().includes(q) ||
          (v.bankAccountName || '').toLowerCase().includes(q) ||
          (v.paymentFromLedgerName || '').toLowerCase().includes(q) ||
          v.narration.toLowerCase().includes(q) ||
          (v.referenceNumber && v.referenceNumber.toLowerCase().includes(q))
      );
    }
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getPaymentVoucher(id: string): PaymentVoucherItem {
    const found = this.paymentVouchers.find((v) => v.id === id);
    if (!found) {
      throw new Error('Payment Voucher not found in preview session.');
    }
    return { ...found };
  }

  getDefaultCashLedgerId(): string | null {
    const activeDefault = this.accountLedgers.find(
      (l) => l.id === PREVIEW_DEFAULT_CASH_LEDGER_ID && l.isActive
    );
    if (activeDefault) return activeDefault.id;
    const namedCash = this.accountLedgers.find(
      (l) => l.isActive && l.rootType === 'ASSET' && l.name.trim().toLowerCase() === 'cash'
    );
    return namedCash?.id ?? null;
  }

  getEligibleCashBankLedgers(): {
    ledgers: import('../../shared/types').ContraEligibleLedgerItem[];
    cashLedgers: import('../../shared/types').ContraEligibleLedgerItem[];
    bankLedgers: import('../../shared/types').ContraEligibleLedgerItem[];
    defaultCashLedgerId: string | null;
  } {
    const defaultCashId = this.getDefaultCashLedgerId();
    const activeBankByLedger = new Map(
      this.companyBankAccounts
        .filter((b) => b.isActive && b.ledgerId)
        .map((b) => [b.ledgerId as string, b])
    );
    const seenIds = new Set<string>();
    const ledgers: import('../../shared/types').ContraEligibleLedgerItem[] = [];
    const cashLedgers: import('../../shared/types').ContraEligibleLedgerItem[] = [];
    const bankLedgers: import('../../shared/types').ContraEligibleLedgerItem[] = [];

    for (const l of this.accountLedgers) {
      if (!l.isActive || l.rootType !== 'ASSET' || l.paymentClassification != null || seenIds.has(l.id)) {
        continue;
      }
      const bankMeta = activeBankByLedger.get(l.id);
      const text = `${l.name} ${l.groupName || ''}`.toLowerCase();
      if (
        !bankMeta &&
        /\b(receivables?|debtors?|inventories|inventory|stocks?|prepaids?|advances?|security\s*deposits?|deposits?|equipment|machinery|buildings?|furniture|vehicles?|asset\s*clearing|fixed\s*assets?|clearing|suspense|intangibles?|investments?|loans?|tax(?:es)?|tds|gst|vat)\b/i.test(
          text
        )
      ) {
        continue;
      }
      const isCash = !bankMeta && /\b(cash|vault|till|drawer|petty)\b/i.test(text);
      if (!bankMeta && !isCash) continue;

      seenIds.add(l.id);
      const isDefaultCash = isCash && defaultCashId === l.id;
      const item: import('../../shared/types').ContraEligibleLedgerItem = {
        id: l.id,
        code: l.code ?? null,
        name: l.name,
        groupId: l.groupId,
        groupName: l.groupName || 'Assets',
        rootType: l.rootType,
        category: bankMeta ? 'BANK' : 'CASH',
        bankAccountId: bankMeta?.id ?? null,
        bankName: bankMeta?.bankName ?? null,
        accountHolderName: bankMeta?.accountHolderName ?? null,
        accountType: bankMeta?.accountType ?? null,
        ...(isDefaultCash ? { isDefaultCash: true } : {}),
      };
      ledgers.push(item);
      if (item.category === 'CASH') {
        cashLedgers.push(item);
      } else {
        bankLedgers.push(item);
      }
    }

    cashLedgers.sort((a, b) => (a.isDefaultCash ? -1 : b.isDefaultCash ? 1 : 0));
    ledgers.sort((a, b) => (a.isDefaultCash ? -1 : b.isDefaultCash ? 1 : 0));

    return {
      ledgers,
      cashLedgers,
      bankLedgers,
      defaultCashLedgerId: cashLedgers.find((c) => c.isDefaultCash)?.id ?? cashLedgers[0]?.id ?? null,
    };
  }

  getPaymentVoucherEligibleLedgers(
    category: PaymentVoucherCategory
  ): PaymentVoucherEligibleLedgersResponse {
    const activeLedgers = this.accountLedgers.filter((l) => l.isActive);
    const toEligibleItem = (
      l: AccountLedgerItem,
      supportsOutstanding: boolean
    ): PaymentVoucherEligibleLedgerItem => ({
      id: l.id,
      code: l.code ?? null,
      name: l.name,
      groupId: l.groupId,
      groupName: l.groupName || 'General',
      rootType: l.rootType,
      currency: l.currency || 'USD',
      paymentClassification: l.paymentClassification ?? null,
      supportsOutstandingBalance: supportsOutstanding,
      outstandingBalance: supportsOutstanding ? l.currentBalance || l.openingBalance || '0.0000' : null,
      outstandingBalanceLabel: supportsOutstanding
        ? l.currentBalance || l.openingBalance || '0.0000'
        : 'Not Applicable',
    });

    let ledgers: PaymentVoucherEligibleLedgerItem[] = [];
    if (category === 'SALARY_EMPLOYEE') {
      ledgers = activeLedgers
        .filter(
          (l) =>
            l.rootType === 'LIABILITY' &&
            /\b(payroll|salary|salaries|employee)\b/i.test(l.name)
        )
        .map((l) => toEligibleItem(l, true));
    } else if (category === 'SUPPLIER_VENDOR') {
      ledgers = activeLedgers
        .filter(
          (l) =>
            l.rootType === 'LIABILITY' &&
            /\b(payable|creditor|vendor|supplier)\b/i.test(l.name)
        )
        .map((l) => toEligibleItem(l, true));
    } else if (category === 'EXPENSE_PAYMENT' || category === 'PURCHASE_ITEM') {
      ledgers = activeLedgers
        .filter(
          (l) =>
            l.rootType === 'EXPENSE' &&
            !/\b(salary|salaries|payroll|wages)\b/i.test(l.name)
        )
        .map((l) => toEligibleItem(l, false));
    } else if (category === 'EMPLOYEE_ADVANCE') {
      ledgers = activeLedgers
        .filter((l) => l.rootType === 'ASSET' && !/\b(cash|bank|vault|till|petty)\b/i.test(l.name))
        .map((l) => toEligibleItem(l, false));
    } else {
      ledgers = activeLedgers
        .filter(
          (l) =>
            l.rootType === 'LIABILITY' ||
            (l.rootType === 'EXPENSE' && !/\b(salary|salaries|payroll|wages)\b/i.test(l.name))
        )
        .map((l) => toEligibleItem(l, l.rootType === 'LIABILITY'));
    }

    const advanceLedgers = activeLedgers
      .filter((l) => l.rootType === 'ASSET' && !/\b(cash|bank|vault|till|petty)\b/i.test(l.name))
      .map((l) => ({
        id: l.id,
        code: l.code ?? null,
        name: l.name,
        groupName: l.groupName || 'Assets',
        paymentClassification: l.paymentClassification ?? null,
      }));

    const cashBank = this.getEligibleCashBankLedgers();
    const activeBanks = this.companyBankAccounts.filter((b) => b.isActive);
    const paymentSources: import('../../shared/types').PaymentVoucherSourceAccountItem[] = [
      ...cashBank.cashLedgers.map((c) => ({
        id: c.id,
        sourceType: 'CASH' as const,
        bankAccountId: null,
        ledgerId: c.id,
        ledgerCode: c.code ?? null,
        ledgerName: c.name,
        groupName: c.groupName,
        bankName: null,
        accountHolderName: null,
        accountNumber: null,
        accountType: 'CASH',
        currency: 'USD',
        isDefault: Boolean(c.isDefaultCash),
        isDefaultCash: Boolean(c.isDefaultCash),
        isMapped: true,
      })),
      ...activeBanks.map((b) => ({
        id: b.id,
        sourceType: 'BANK' as const,
        bankAccountId: b.id,
        ledgerId: b.ledgerId ?? null,
        ledgerCode: b.ledgerCode ?? null,
        ledgerName: b.ledgerName || b.bankName,
        groupName: null,
        bankName: b.bankName,
        accountHolderName: b.accountHolderName,
        accountNumber: b.accountNumber,
        accountType: b.accountType ?? null,
        currency: b.currency ?? null,
        isDefault: Boolean(b.isDefault),
        isDefaultCash: false,
        isMapped: Boolean(b.ledgerId),
      })),
    ];

    return {
      category,
      ledgers,
      advanceLedgers,
      paymentSources,
      cashLedgers: cashBank.cashLedgers,
      bankAccounts: activeBanks,
      defaultCashLedgerId: cashBank.defaultCashLedgerId,
    };
  }

  private buildPreviewPaymentLines(
    paymentVoucherId: string,
    category: PaymentVoucherCategory,
    bankLedgerId: string,
    rawLines: Array<{
      ledgerId: string;
      amount: string | number;
      description?: string | null;
      referenceNumber?: string | null;
      advanceLedgerId?: string | null;
    }>
  ): {
    lines: PaymentVoucherLineItem[];
    totalAmount: Decimal;
    totalSettlement: Decimal;
    totalExcess: Decimal;
    anySupportsOutstanding: boolean;
    headerOutstanding: Decimal | null;
  } {
    if (!rawLines.length) {
      throw new Error('At least one payment allocation line is required.');
    }
    const eligible = this.getPaymentVoucherEligibleLedgers(category);
    const remainingByLedger = new Map<string, Decimal>();
    const lines: PaymentVoucherLineItem[] = [];
    let totalAmount = new Decimal(0);
    let totalSettlement = new Decimal(0);
    let totalExcess = new Decimal(0);
    let anySupportsOutstanding = false;
    let firstOutstanding: Decimal | null = null;

    rawLines.forEach((raw, idx) => {
      const lineNum = idx + 1;
      const targetLedger = this.accountLedgers.find((l) => l.id === raw.ledgerId && l.isActive);
      if (!targetLedger) {
        throw new Error(`Line ${lineNum}: Selected Paid To Ledger is invalid or inactive.`);
      }
      if (targetLedger.id === bankLedgerId) {
        throw new Error(`Line ${lineNum}: Payment From Bank/Cash GL ledger cannot match Paid To Ledger.`);
      }
      if (
        targetLedger.rootType === 'EXPENSE' &&
        /\b(salary|salaries|payroll|wages)\b/i.test(targetLedger.name)
      ) {
        throw new Error(`Line ${lineNum}: Payroll Salary Expense ledger cannot be debited directly in a Payment Voucher.`);
      }
      const amt = new Decimal(String(raw.amount || '0')).toDecimalPlaces(4);
      if (amt.lte(0)) {
        throw new Error(`Line ${lineNum}: Payment line amount must be greater than zero.`);
      }

      const eligibleMatch = eligible.ledgers.find((l) => l.id === targetLedger.id);
      const supportsOutstanding = Boolean(eligibleMatch?.supportsOutstandingBalance);
      let snapshot: Decimal | null = null;
      let settlement = amt;
      let excess = new Decimal(0);
      let advanceLedger: AccountLedgerItem | null = null;

      if (supportsOutstanding) {
        anySupportsOutstanding = true;
        if (category === 'SALARY_EMPLOYEE') {
          if (raw.advanceLedgerId) {
            throw new Error(
              `Line ${lineNum}: Salary / Employee payments post directly to the Employee Main Ledger without an Employee Advance split ledger.`
            );
          }
          const avail = remainingByLedger.has(targetLedger.id)
            ? remainingByLedger.get(targetLedger.id)!
            : new Decimal(eligibleMatch?.outstandingBalance || '0').toDecimalPlaces(4);
          snapshot = avail;
          if (firstOutstanding === null) firstOutstanding = avail;
          remainingByLedger.set(targetLedger.id, avail.minus(amt).toDecimalPlaces(4));
        } else {
          const avail = remainingByLedger.has(targetLedger.id)
            ? remainingByLedger.get(targetLedger.id)!
            : new Decimal(eligibleMatch?.outstandingBalance || '0').toDecimalPlaces(4);
          snapshot = avail;
          if (firstOutstanding === null) firstOutstanding = avail;
          if (amt.gt(avail)) {
            settlement = avail;
            excess = amt.minus(avail).toDecimalPlaces(4);
          }
          remainingByLedger.set(targetLedger.id, avail.minus(settlement).toDecimalPlaces(4));
          if (raw.advanceLedgerId) {
            advanceLedger = this.accountLedgers.find((l) => l.id === raw.advanceLedgerId && l.isActive) || null;
          }
          if (excess.gt(0) && !advanceLedger) {
            throw new Error(
              `Line ${lineNum}: Payment amount (${amt.toFixed(4)}) exceeds remaining outstanding balance (${avail.toFixed(4)}). Select an Advance / On Account Asset ledger.`
            );
          }
        }
      }

      totalAmount = totalAmount.plus(amt).toDecimalPlaces(4);
      totalSettlement = totalSettlement.plus(settlement).toDecimalPlaces(4);
      totalExcess = totalExcess.plus(excess).toDecimalPlaces(4);

      lines.push({
        id: `preview-pvline-${Date.now()}-${lineNum}`,
        paymentVoucherId,
        lineNumber: lineNum,
        ledgerId: targetLedger.id,
        ledgerCode: targetLedger.code ?? null,
        ledgerName: targetLedger.name,
        ledgerRootType: targetLedger.rootType,
        ledgerClassification: targetLedger.paymentClassification ?? null,
        amount: amt.toFixed(4),
        description: raw.description?.trim() || null,
        referenceNumber: raw.referenceNumber?.trim() || null,
        advanceLedgerId: advanceLedger?.id ?? null,
        advanceLedgerCode: advanceLedger?.code ?? null,
        advanceLedgerName: advanceLedger?.name ?? null,
        outstandingBalanceSnapshot: snapshot !== null ? snapshot.toFixed(4) : null,
        settlementAmount: settlement.toFixed(4),
        excessAdvanceAmount: excess.toFixed(4),
      });
    });

    return {
      lines,
      totalAmount,
      totalSettlement,
      totalExcess,
      anySupportsOutstanding,
      headerOutstanding: anySupportsOutstanding ? firstOutstanding : null,
    };
  }

  private resolvePreviewPaymentSource(
    paymentMethod: PaymentMethod,
    bankAccountId: string | null | undefined,
    paymentFromLedgerId: string | null | undefined
  ): {
    bankAccountId: string | null;
    bankAccountName: string;
    bankAccountMaskedNumber: string | null;
    paymentFromLedgerId: string;
    paymentFromLedgerCode: string | null;
    paymentFromLedgerName: string;
    currency: string;
  } {
    const isBankOnly =
      paymentMethod === 'BANK_TRANSFER' ||
      paymentMethod === 'CHEQUE' ||
      paymentMethod === 'CREDIT_CARD';
    const cashBank = this.getEligibleCashBankLedgers();

    if (paymentMethod === 'CASH') {
      if (bankAccountId) {
        throw new Error(
          'Bank accounts cannot be used for Cash payments. Select an eligible active Cash ledger (such as Cash).'
        );
      }
      const targetCashId = paymentFromLedgerId || cashBank.defaultCashLedgerId;
      const cashLedger = cashBank.cashLedgers.find((c) => c.id === targetCashId);
      if (!cashLedger) {
        throw new Error('Selected Payment From Cash Ledger is not active or eligible.');
      }
      const fullLedger = this.accountLedgers.find((l) => l.id === cashLedger.id);
      return {
        bankAccountId: null,
        bankAccountName: '',
        bankAccountMaskedNumber: null,
        paymentFromLedgerId: cashLedger.id,
        paymentFromLedgerCode: cashLedger.code ?? null,
        paymentFromLedgerName: cashLedger.name,
        currency: fullLedger?.currency || 'USD',
      };
    }

    if (isBankOnly) {
      if (!bankAccountId) {
        throw new Error(
          `A mapped active Company Bank Account is required for ${paymentMethod} payments.`
        );
      }
      const bank = this.companyBankAccounts.find((b) => b.id === bankAccountId && b.isActive);
      if (!bank || !bank.ledgerId) {
        throw new Error(
          'Selected bank account is not active or not mapped to a General Ledger account.'
        );
      }
      return {
        bankAccountId: bank.id,
        bankAccountName: bank.bankName,
        bankAccountMaskedNumber: bank.accountNumber,
        paymentFromLedgerId: bank.ledgerId,
        paymentFromLedgerCode: bank.ledgerCode ?? null,
        paymentFromLedgerName: bank.ledgerName || bank.bankName,
        currency: bank.currency || 'USD',
      };
    }

    // OTHER: Bank Account or Cash Ledger
    if (bankAccountId) {
      const bank = this.companyBankAccounts.find((b) => b.id === bankAccountId && b.isActive);
      if (!bank || !bank.ledgerId) {
        throw new Error(
          'Selected bank account is not active or not mapped to a General Ledger account.'
        );
      }
      return {
        bankAccountId: bank.id,
        bankAccountName: bank.bankName,
        bankAccountMaskedNumber: bank.accountNumber,
        paymentFromLedgerId: bank.ledgerId,
        paymentFromLedgerCode: bank.ledgerCode ?? null,
        paymentFromLedgerName: bank.ledgerName || bank.bankName,
        currency: bank.currency || 'USD',
      };
    }
    if (paymentFromLedgerId) {
      const cashLedger = cashBank.cashLedgers.find((c) => c.id === paymentFromLedgerId);
      if (!cashLedger) {
        throw new Error('Selected Payment From Cash Ledger is not active or eligible.');
      }
      const fullLedger = this.accountLedgers.find((l) => l.id === cashLedger.id);
      return {
        bankAccountId: null,
        bankAccountName: '',
        bankAccountMaskedNumber: null,
        paymentFromLedgerId: cashLedger.id,
        paymentFromLedgerCode: cashLedger.code ?? null,
        paymentFromLedgerName: cashLedger.name,
        currency: fullLedger?.currency || 'USD',
      };
    }
    throw new Error('Select an active Bank Account or an active eligible Cash Ledger.');
  }

  createPaymentVoucher(
    payload: CreatePaymentVoucherRequest,
    actor: AuthUser
  ): PaymentVoucherItem {
    const resolvedSource = this.resolvePreviewPaymentSource(
      payload.paymentMethod,
      payload.bankAccountId,
      payload.paymentFromLedgerId
    );

    const rawLines =
      Array.isArray(payload.lines) && payload.lines.length > 0
        ? payload.lines
        : payload.paidToLedgerId
          ? [
              {
                ledgerId: payload.paidToLedgerId,
                amount: payload.amount || '0',
                description: payload.narration,
                referenceNumber: payload.referenceNumber ?? null,
                advanceLedgerId: payload.advanceLedgerId ?? null,
              },
            ]
          : [];

    const seq = this.paymentVouchers.length + 1;
    const voucherId = `preview-pv-${Date.now()}-${seq}`;
    const built = this.buildPreviewPaymentLines(
      voucherId,
      payload.category,
      resolvedSource.paymentFromLedgerId,
      rawLines
    );
    const singleLine = built.lines.length === 1 ? built.lines[0] : null;
    const payeeName = payload.payeeName?.trim() || null;

    const year = (payload.voucherDate || new Date().toISOString().split('T')[0]).slice(0, 4);
    const now = new Date().toISOString();
    const created: PaymentVoucherItem = {
      id: voucherId,
      companyId: 'preview-company-id',
      voucherNumber: `PV-${year}-${String(seq).padStart(5, '0')}`,
      voucherDate: payload.voucherDate,
      category: payload.category,
      payeeName,
      paidToLedgerId: singleLine ? singleLine.ledgerId : null,
      paidToLedgerCode: singleLine ? singleLine.ledgerCode ?? null : null,
      paidToLedgerName: singleLine
        ? singleLine.ledgerName
        : payeeName
          ? `${payeeName} (${built.lines.length} ledgers)`
          : `${built.lines[0].ledgerName} (+${built.lines.length - 1} more)`,
      advanceLedgerId: singleLine ? singleLine.advanceLedgerId ?? null : null,
      advanceLedgerCode: singleLine ? singleLine.advanceLedgerCode ?? null : null,
      advanceLedgerName: singleLine ? singleLine.advanceLedgerName ?? null : null,
      bankAccountId: resolvedSource.bankAccountId,
      bankAccountName: resolvedSource.bankAccountName,
      bankAccountMaskedNumber: resolvedSource.bankAccountMaskedNumber,
      paymentFromLedgerId: resolvedSource.paymentFromLedgerId,
      paymentFromLedgerCode: resolvedSource.paymentFromLedgerCode,
      paymentFromLedgerName: resolvedSource.paymentFromLedgerName,
      currency: resolvedSource.currency,
      amount: built.totalAmount.toFixed(4),
      supportsOutstandingBalance: built.anySupportsOutstanding,
      outstandingBalanceSnapshot:
        built.headerOutstanding !== null ? built.headerOutstanding.toFixed(4) : null,
      currentOutstandingBalance:
        built.headerOutstanding !== null ? built.headerOutstanding.toFixed(4) : null,
      settlementAmount: built.totalSettlement.toFixed(4),
      excessAdvanceAmount: built.totalExcess.toFixed(4),
      paymentMethod: payload.paymentMethod,
      referenceNumber: payload.referenceNumber ?? null,
      narration: payload.narration.trim(),
      lines: built.lines,
      lineCount: built.lines.length,
      status: 'DRAFT',
      createdByUserId: actor.userId || actor.id,
      createdByUserName: actor.fullName,
      createdAt: now,
      updatedAt: now,
    };
    this.paymentVouchers.unshift(created);
    return { ...created };
  }

  updatePaymentVoucher(id: string, payload: UpdatePaymentVoucherRequest): PaymentVoucherItem {
    const idx = this.paymentVouchers.findIndex((v) => v.id === id);
    if (idx === -1) throw new Error('Payment Voucher not found.');
    const existing = this.paymentVouchers[idx];
    if (existing.status !== 'DRAFT') {
      throw new Error('Only DRAFT Payment Vouchers can be edited.');
    }
    const nextPaymentMethod = payload.paymentMethod || existing.paymentMethod;
    const nextBankAccountId =
      payload.bankAccountId !== undefined
        ? payload.bankAccountId
        : nextPaymentMethod === 'CASH'
          ? null
          : existing.bankAccountId;
    const nextPaymentFromLedgerId =
      payload.paymentFromLedgerId !== undefined
        ? payload.paymentFromLedgerId
        : existing.paymentFromLedgerId;

    const resolvedSource = this.resolvePreviewPaymentSource(
      nextPaymentMethod,
      nextBankAccountId,
      nextPaymentFromLedgerId
    );

    const nextCategory = payload.category || existing.category;
    const nextPayeeName =
      payload.payeeName !== undefined ? payload.payeeName?.trim() || null : existing.payeeName ?? null;
    const rawLines =
      Array.isArray(payload.lines) && payload.lines.length > 0
        ? payload.lines
        : payload.paidToLedgerId
          ? [
              {
                ledgerId: payload.paidToLedgerId,
                amount: payload.amount || existing.amount,
                description: payload.narration || existing.narration,
                referenceNumber:
                  payload.referenceNumber !== undefined
                    ? payload.referenceNumber
                    : existing.referenceNumber,
                advanceLedgerId:
                  payload.advanceLedgerId !== undefined
                    ? payload.advanceLedgerId
                    : existing.advanceLedgerId,
              },
            ]
          : existing.lines && existing.lines.length > 0
            ? existing.lines.map((l) => ({
                ledgerId: l.ledgerId,
                amount: existing.lines!.length === 1 && payload.amount ? payload.amount : l.amount,
                description: l.description,
                referenceNumber: l.referenceNumber,
                advanceLedgerId: l.advanceLedgerId,
              }))
            : existing.paidToLedgerId
              ? [
                  {
                    ledgerId: existing.paidToLedgerId,
                    amount: payload.amount || existing.amount,
                    description: payload.narration || existing.narration,
                    referenceNumber: existing.referenceNumber,
                    advanceLedgerId: existing.advanceLedgerId,
                  },
                ]
              : [];

    const built = this.buildPreviewPaymentLines(
      existing.id,
      nextCategory,
      resolvedSource.paymentFromLedgerId,
      rawLines
    );
    const singleLine = built.lines.length === 1 ? built.lines[0] : null;

    const updated: PaymentVoucherItem = {
      ...existing,
      voucherDate: payload.voucherDate || existing.voucherDate,
      category: nextCategory,
      payeeName: nextPayeeName,
      paidToLedgerId: singleLine ? singleLine.ledgerId : null,
      paidToLedgerCode: singleLine ? singleLine.ledgerCode ?? null : null,
      paidToLedgerName: singleLine
        ? singleLine.ledgerName
        : nextPayeeName
          ? `${nextPayeeName} (${built.lines.length} ledgers)`
          : `${built.lines[0].ledgerName} (+${built.lines.length - 1} more)`,
      advanceLedgerId: singleLine ? singleLine.advanceLedgerId ?? null : null,
      advanceLedgerCode: singleLine ? singleLine.advanceLedgerCode ?? null : null,
      advanceLedgerName: singleLine ? singleLine.advanceLedgerName ?? null : null,
      bankAccountId: resolvedSource.bankAccountId,
      bankAccountName: resolvedSource.bankAccountName,
      bankAccountMaskedNumber: resolvedSource.bankAccountMaskedNumber,
      paymentFromLedgerId: resolvedSource.paymentFromLedgerId,
      paymentFromLedgerCode: resolvedSource.paymentFromLedgerCode,
      paymentFromLedgerName: resolvedSource.paymentFromLedgerName,
      amount: built.totalAmount.toFixed(4),
      supportsOutstandingBalance: built.anySupportsOutstanding,
      outstandingBalanceSnapshot:
        built.headerOutstanding !== null ? built.headerOutstanding.toFixed(4) : null,
      settlementAmount: built.totalSettlement.toFixed(4),
      excessAdvanceAmount: built.totalExcess.toFixed(4),
      paymentMethod: nextPaymentMethod,
      referenceNumber:
        payload.referenceNumber !== undefined ? payload.referenceNumber : existing.referenceNumber,
      narration: payload.narration ? payload.narration.trim() : existing.narration,
      lines: built.lines,
      lineCount: built.lines.length,
      updatedAt: new Date().toISOString(),
    };
    this.paymentVouchers[idx] = updated;
    return { ...updated };
  }

  approvePaymentVoucher(id: string, actor: AuthUser): PaymentVoucherItem {
    const idx = this.paymentVouchers.findIndex((v) => v.id === id);
    if (idx === -1) throw new Error('Payment Voucher not found.');
    const existing = this.paymentVouchers[idx];
    if (existing.status !== 'DRAFT') {
      throw new Error('Only DRAFT Payment Vouchers can be approved.');
    }
    const actorId = actor.userId || actor.id;
    if (existing.createdByUserId === actorId) {
      throw new Error(
        'Four-eyes control violation: the creator of a Payment Voucher cannot approve their own voucher.'
      );
    }
    const now = new Date().toISOString();
    const updated: PaymentVoucherItem = {
      ...existing,
      status: 'APPROVED',
      approvedByUserId: actorId,
      approvedByUserName: actor.fullName,
      approvedAt: now,
      updatedAt: now,
    };
    this.paymentVouchers[idx] = updated;
    return { ...updated };
  }

  returnPaymentVoucherToDraft(id: string, reason: string): PaymentVoucherItem {
    const idx = this.paymentVouchers.findIndex((v) => v.id === id);
    if (idx === -1) throw new Error('Payment Voucher not found.');
    const existing = this.paymentVouchers[idx];
    if (existing.status !== 'APPROVED') {
      throw new Error('Only APPROVED Payment Vouchers can be returned to DRAFT.');
    }
    const updated: PaymentVoucherItem = {
      ...existing,
      status: 'DRAFT',
      approvedByUserId: null,
      approvedByUserName: null,
      approvedAt: null,
      reversalReason: reason.trim(),
      updatedAt: new Date().toISOString(),
    };
    this.paymentVouchers[idx] = updated;
    return { ...updated };
  }

  cancelPaymentVoucher(id: string, reason: string): PaymentVoucherItem {
    const idx = this.paymentVouchers.findIndex((v) => v.id === id);
    if (idx === -1) throw new Error('Payment Voucher not found.');
    const existing = this.paymentVouchers[idx];
    if (existing.status !== 'DRAFT' && existing.status !== 'APPROVED') {
      throw new Error('Only DRAFT or APPROVED Payment Vouchers can be cancelled.');
    }
    const updated: PaymentVoucherItem = {
      ...existing,
      status: 'CANCELLED',
      reversalReason: reason.trim(),
      updatedAt: new Date().toISOString(),
    };
    this.paymentVouchers[idx] = updated;
    return { ...updated };
  }

  postPaymentVoucher(id: string, actor: AuthUser): PaymentVoucherItem {
    const idx = this.paymentVouchers.findIndex((v) => v.id === id);
    if (idx === -1) throw new Error('Payment Voucher not found.');
    const existing = this.paymentVouchers[idx];
    if (existing.status !== 'APPROVED') {
      throw new Error('Payment Voucher must be APPROVED before posting.');
    }
    if (!existing.approvedByUserId || existing.approvedByUserId === existing.createdByUserId) {
      throw new Error('Payment Voucher lacks valid independent four-eyes approval.');
    }

    const effectiveLines: PaymentVoucherLineItem[] =
      existing.lines && existing.lines.length > 0
        ? existing.lines
        : existing.paidToLedgerId
          ? [
              {
                id: `preview-pvline-legacy-${existing.id}`,
                paymentVoucherId: existing.id,
                lineNumber: 1,
                ledgerId: existing.paidToLedgerId,
                ledgerName: existing.paidToLedgerName,
                amount: existing.amount,
                description: existing.narration,
                referenceNumber: existing.referenceNumber,
                advanceLedgerId: existing.advanceLedgerId,
                settlementAmount: existing.settlementAmount || existing.amount,
                excessAdvanceAmount: existing.excessAdvanceAmount || '0.0000',
              },
            ]
          : [];

    const journalLines: Array<{
      ledgerId: string;
      debit: string;
      credit: string;
      description: string;
    }> = [];

    for (const line of effectiveLines) {
      const settlement = new Decimal(line.settlementAmount ?? line.amount);
      const excess = new Decimal(line.excessAdvanceAmount ?? '0');
      if (settlement.gt(0)) {
        journalLines.push({
          ledgerId: line.ledgerId,
          debit: settlement.toFixed(4),
          credit: '0.0000',
          description: line.description || `Payment to ${line.ledgerName}`,
        });
      }
      if (excess.gt(0) && line.advanceLedgerId) {
        journalLines.push({
          ledgerId: line.advanceLedgerId,
          debit: excess.toFixed(4),
          credit: '0.0000',
          description: `Excess advance — ${line.ledgerName}`,
        });
      }
    }

    journalLines.push({
      ledgerId: existing.paymentFromLedgerId,
      debit: '0.0000',
      credit: existing.amount,
      description: `Payment from ${existing.bankAccountName || existing.paymentFromLedgerName}`,
    });

    const journal = this.createJournal(
      {
        entryDate: existing.voucherDate,
        narration: `Payment Voucher ${existing.voucherNumber}: ${existing.narration}`,
        reference: existing.referenceNumber || existing.voucherNumber,
        autoPost: true,
        lines: journalLines,
      },
      actor
    );
    const postedJournal = this.postJournal(journal.id, actor);
    const now = new Date().toISOString();
    const updated: PaymentVoucherItem = {
      ...existing,
      status: 'POSTED',
      postedByUserId: actor.userId || actor.id,
      postedByUserName: actor.fullName,
      postedAt: now,
      journalEntryId: postedJournal.id,
      journalVoucherNumber: postedJournal.voucherNumber,
      updatedAt: now,
    };
    this.paymentVouchers[idx] = updated;
    return { ...updated };
  }

  reversePaymentVoucher(id: string, reason: string, actor: AuthUser): PaymentVoucherItem {
    const idx = this.paymentVouchers.findIndex((v) => v.id === id);
    if (idx === -1) throw new Error('Payment Voucher not found.');
    const existing = this.paymentVouchers[idx];
    if (existing.status !== 'POSTED') {
      throw new Error('Only POSTED Payment Vouchers can be reversed.');
    }
    const revJournal = existing.journalEntryId
      ? this.reverseJournal(existing.journalEntryId, reason.trim(), actor)
      : null;
    const now = new Date().toISOString();
    const updated: PaymentVoucherItem = {
      ...existing,
      status: 'REVERSED',
      reversedByUserId: actor.userId || actor.id,
      reversedByUserName: actor.fullName,
      reversedAt: now,
      reversalReason: reason.trim(),
      reversalJournalEntryId: revJournal?.reversal.id ?? null,
      reversalJournalVoucherNumber: revJournal?.reversal.voucherNumber ?? null,
      updatedAt: now,
    };
    this.paymentVouchers[idx] = updated;
    return { ...updated };
  }
}

export const previewStore = new PreviewUserStore();
