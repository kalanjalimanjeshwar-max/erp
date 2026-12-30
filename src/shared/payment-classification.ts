import type {
  AccountRootType,
  PaymentLedgerClassification,
  PaymentVoucherCategory,
  PaymentVoucherStatus,
} from './types.js';

export const PAYMENT_LEDGER_CLASSIFICATIONS: ReadonlyArray<{
  value: PaymentLedgerClassification;
  label: string;
  allowedRootTypes: ReadonlyArray<AccountRootType>;
  description: string;
}> = [
  {
    value: 'EMPLOYEE_PAYABLE',
    label: 'Employee Payable',
    allowedRootTypes: ['LIABILITY'],
    description:
      'Continuous Employee Main Ledger for posted salaries, approved company expenses, and salary settlements.',
  },
  {
    value: 'EMPLOYEE_ADVANCE',
    label: 'Employee Advance (Asset)',
    allowedRootTypes: ['ASSET'],
    description:
      'Standalone non-salary employee advance / loan receivable asset ledger (retained for historical and non-salary advances).',
  },
  {
    value: 'SUPPLIER_PAYABLE',
    label: 'Supplier / Vendor Payable',
    allowedRootTypes: ['LIABILITY'],
    description: 'Trade creditor / vendor payable liability ledger settled via Supplier / Vendor Payment.',
  },
  {
    value: 'VENDOR_ADVANCE',
    label: 'Vendor / Supplier Advance (Asset)',
    allowedRootTypes: ['ASSET'],
    description: 'Supplier / purchase advance or on-account prepayment asset ledger.',
  },
  {
    value: 'PURCHASE_PAYABLE',
    label: 'Purchase / Item Payable',
    allowedRootTypes: ['LIABILITY'],
    description: 'Explicit purchase/item payable liability ledger with tracked outstanding payable balance.',
  },
  {
    value: 'PURCHASE_DIRECT',
    label: 'Purchase / Item Direct (Asset/Expense)',
    allowedRootTypes: ['ASSET', 'EXPENSE'],
    description: 'Direct purchase/item asset or cost ledger without a payable balance.',
  },
  {
    value: 'OPERATING_EXPENSE',
    label: 'Operating Expense (Direct Payment)',
    allowedRootTypes: ['EXPENSE'],
    description: 'Direct operating expense ledger eligible under Expense Payment.',
  },
  {
    value: 'OTHER_PAYABLE',
    label: 'Other Payable (Liability)',
    allowedRootTypes: ['LIABILITY'],
    description: 'Other liability payable ledger with tracked outstanding balance.',
  },
  {
    value: 'OTHER_PAYMENT_ELIGIBLE',
    label: 'Other Payment-Eligible Ledger',
    allowedRootTypes: ['ASSET', 'LIABILITY', 'EQUITY', 'EXPENSE'],
    description: 'Other explicitly permitted ledger for miscellaneous outgoing payments (excluding Income).',
  },
  {
    value: 'EMPLOYEE_RECOVERABLE',
    label: 'Employee Recoverable (Asset)',
    allowedRootTypes: ['ASSET'],
    description:
      'Company-level control asset ledger tracking negative Full & Final (F&F) settlement balances owed by exited employees.',
  },
];

export const PAYMENT_LEDGER_CLASSIFICATION_MAP: Readonly<
  Record<PaymentLedgerClassification, (typeof PAYMENT_LEDGER_CLASSIFICATIONS)[number]>
> = PAYMENT_LEDGER_CLASSIFICATIONS.reduce(
  (acc, item) => {
    acc[item.value] = item;
    return acc;
  },
  {} as Record<PaymentLedgerClassification, (typeof PAYMENT_LEDGER_CLASSIFICATIONS)[number]>
);

export function isValidPaymentLedgerClassification(
  value: unknown
): value is PaymentLedgerClassification {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(PAYMENT_LEDGER_CLASSIFICATION_MAP, value)
  );
}

export function isClassificationCompatibleWithRootType(
  classification: PaymentLedgerClassification,
  rootType: AccountRootType
): boolean {
  const meta = PAYMENT_LEDGER_CLASSIFICATION_MAP[classification];
  return Boolean(meta && meta.allowedRootTypes.includes(rootType));
}

export const PAYMENT_VOUCHER_CATEGORIES: ReadonlyArray<{
  value: PaymentVoucherCategory;
  label: string;
  shortLabel: string;
  description: string;
  accountingHint: string;
}> = [
  {
    value: 'SALARY_EMPLOYEE',
    label: 'Salary / Employee Payment',
    shortLabel: 'Salary / Employee',
    description:
      'Pay employees directly against their continuous Employee Main Ledger (salaries & credited company expenses). Excess paid carries forward as a DEBIT balance.',
    accountingHint:
      'Dr Employee Main Ledger / Cr Bank-Cash (direct continuous debit; no Employee Advance split)',
  },
  {
    value: 'SUPPLIER_VENDOR',
    label: 'Supplier / Vendor Payment',
    shortLabel: 'Supplier / Vendor',
    description: 'Settle Supplier / Vendor Payable balances.',
    accountingHint: 'Dr Supplier Payable / Cr Bank-Cash (excess -> Dr Vendor Advance Asset)',
  },
  {
    value: 'PURCHASE_ITEM',
    label: 'Purchase / Item Payment',
    shortLabel: 'Purchase / Item',
    description: 'Pay explicitly classified Purchase Payable or Direct Purchase ledgers.',
    accountingHint: 'Dr Purchase Payable or Purchase Asset/Cost / Cr Bank-Cash',
  },
  {
    value: 'EXPENSE_PAYMENT',
    label: 'Expense Payment',
    shortLabel: 'Expense',
    description: 'Direct operating expense payments (excludes Payroll Salary Expense).',
    accountingHint: 'Dr Operating Expense / Cr Bank-Cash (Outstanding Balance: N/A)',
  },
  {
    value: 'EMPLOYEE_ADVANCE',
    label: 'Employee Advance',
    shortLabel: 'Employee Advance',
    description:
      'Issue a standalone non-salary advance to an Employee Advance asset ledger (retained for historical & non-salary advances).',
    accountingHint: 'Dr Employee Advance Asset / Cr Bank-Cash (Outstanding Balance: N/A)',
  },
  {
    value: 'OTHER_LEDGER',
    label: 'Other Ledger Payment',
    shortLabel: 'Other Ledger',
    description: 'Pay other explicitly permitted ledgers (excluding Income and Bank/Cash).',
    accountingHint: 'Dr Permitted Ledger / Cr Bank-Cash',
  },
];

export const PAYMENT_VOUCHER_CATEGORY_LABELS: Readonly<Record<PaymentVoucherCategory, string>> =
  PAYMENT_VOUCHER_CATEGORIES.reduce(
    (acc, item) => {
      acc[item.value] = item.label;
      return acc;
    },
    {} as Record<PaymentVoucherCategory, string>
  );

export const PAYMENT_VOUCHER_STATUS_LABELS: Readonly<Record<PaymentVoucherStatus, string>> = {
  DRAFT: 'Draft',
  APPROVED: 'Approved',
  POSTED: 'Posted',
  REVERSED: 'Reversed',
  CANCELLED: 'Cancelled',
};
