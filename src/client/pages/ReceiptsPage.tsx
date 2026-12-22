import React, { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import {
  DollarSign,
  Plus,
  Search,
  CheckCircle2,
  AlertCircle,
  Printer,
  X,
  Eye,
  Ban,
  Building,
  CreditCard,
  BookOpen,
  ArrowRight,
  ShieldAlert,
  Trash2,
  Wallet,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import { previewStore } from '../services/previewStore.ts';
import {
  CustomerReceiptItem,
  ReceiptCreditEligibleLedgerItem,
  ReceiptLineType,
  ReceiptStatus,
  PaymentMethod,
  CustomerItem,
  InvoiceItem,
  AccountLedgerItem,
  ContraEligibleLedgerItem,
  AuthUser,
  CompanyProfile,
  CompanyBankAccountItem,
  CreateCustomerReceiptRequest,
} from '../../shared/types.ts';
import { formatMoney, getCurrencySymbol } from '../../shared/currency.ts';
import { formatPaymentMethodLabel } from '../../shared/export/document-branding.ts';
import { LoadingSpinner } from '../components/common/LoadingSpinner.tsx';
import { InlineCustomerModal } from '../components/customers/InlineCustomerModal.tsx';
import {
  TallyVoucherEntryModal,
  TallyVoucherAccountingPreview,
} from '../components/vouchers/TallyVoucherEntryModal.tsx';
import {
  VoucherComboboxOption,
  VoucherLedgerCombobox,
} from '../components/vouchers/VoucherLedgerCombobox.tsx';

const PrintableDocumentView = lazy(() =>
  import('../components/print/PrintableDocumentView.tsx').then((m) => ({
    default: m.PrintableDocumentView,
  }))
);

interface ReceiptsPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  onViewJournal?: (voucherNumber: string) => void;
  preselectedInvoice?: InvoiceItem | null;
}

interface InvoiceAllocationRow {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  total: string;
  balanceDue: string;
  amountToAllocate: string;
}

interface ReceiptDraftLine {
  id: string;
  lineType: ReceiptLineType;
  ledgerId: string;
  amount: string;
  description: string;
  referenceNumber: string;
}

const RECEIPT_LINE_TYPE_LABELS: Record<ReceiptLineType, string> = {
  CUSTOMER_RECEIVABLE: 'Customer Receivable (AR)',
  DIRECT_REVENUE: 'Direct Revenue (Income)',
  OTHER_LEDGER: 'Other Ledger',
};

function createEmptyReceiptLine(
  lineType: ReceiptLineType = 'DIRECT_REVENUE',
  ledgerId = ''
): ReceiptDraftLine {
  return {
    id: `rline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    lineType,
    ledgerId,
    amount: '',
    description: '',
    referenceNumber: '',
  };
}

const VALID_RECEIPT_PAYMENT_METHODS: ReadonlySet<string> = new Set<PaymentMethod>([
  'CASH',
  'BANK_TRANSFER',
  'CHEQUE',
  'CREDIT_CARD',
  'OTHER',
]);

const VALID_RECEIPT_STATUSES: ReadonlySet<string> = new Set<ReceiptStatus>(['POSTED', 'VOID']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumericString(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  const cleaned = value.replace(/,/g, '').trim();
  const parsed = Number(cleaned);
  return Number.isFinite(parsed);
}

export function isCompleteReceiptDetail(
  receipt: CustomerReceiptItem | null | undefined
): receipt is CustomerReceiptItem {
  if (!receipt || typeof receipt !== 'object') {
    return false;
  }

  if (
    !isNonEmptyString(receipt.id) ||
    !isNonEmptyString(receipt.receiptNumber) ||
    !isNonEmptyString(receipt.receiptDate) ||
    !isNonEmptyString(receipt.customerName) ||
    !isFiniteNumericString(receipt.amount) ||
    !isFiniteNumericString(receipt.allocatedTotal) ||
    !isFiniteNumericString(receipt.unallocatedAmount) ||
    typeof receipt.paymentMethod !== 'string' ||
    !VALID_RECEIPT_PAYMENT_METHODS.has(receipt.paymentMethod) ||
    typeof receipt.status !== 'string' ||
    !VALID_RECEIPT_STATUSES.has(receipt.status) ||
    !Array.isArray(receipt.allocations)
  ) {
    return false;
  }

  return receipt.allocations.every(
    (alloc) =>
      Boolean(alloc) &&
      typeof alloc === 'object' &&
      isNonEmptyString(alloc.invoiceId) &&
      isNonEmptyString(alloc.invoiceNumber) &&
      isFiniteNumericString(alloc.invoiceTotal) &&
      isFiniteNumericString(alloc.allocatedAmount)
  );
}

export const ReceiptsPage: React.FC<ReceiptsPageProps> = ({
  currentUser,
  companyProfile,
  onViewJournal,
  preselectedInvoice,
}) => {
  const [receipts, setReceipts] = useState<CustomerReceiptItem[]>([]);
  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [eligibleReceivingLedgers, setEligibleReceivingLedgers] = useState<ContraEligibleLedgerItem[]>([]);
  const [eligibleCreditLedgers, setEligibleCreditLedgers] = useState<ReceiptCreditEligibleLedgerItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const isPreview = Boolean(currentUser?.isPreview);
  const canCreateReceipt = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.RECEIPT?.CREATE === true ||
      (currentUser?.effectivePermissions === undefined && currentUser?.role !== 'EMPLOYEE')
  );
  const canApproveReceipt = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.RECEIPT?.APPROVE === true ||
      (currentUser?.effectivePermissions === undefined && currentUser?.role === 'ADMIN')
  );

  // Filters
  const [customerFilter, setCustomerFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<ReceiptStatus | 'ALL'>('ALL');
  const [search, setSearch] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // Selected for View / Print Modal
  const [selectedReceipt, setSelectedReceipt] = useState<CustomerReceiptItem | null>(null);
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false);
  const [loadingPrintReceiptId, setLoadingPrintReceiptId] = useState<string | null>(null);
  const [defaultBankAccount, setDefaultBankAccount] = useState<CompanyBankAccountItem | null>(null);

  // Void confirmation modal
  const [voidModalReceipt, setVoidModalReceipt] = useState<CustomerReceiptItem | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [isVoiding, setIsVoiding] = useState(false);

  // Create Receipt Modal
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isNewCustomerModalOpen, setIsNewCustomerModalOpen] = useState(false);
  const [modalFeedback, setModalFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Create Form State
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [receiptDate, setReceiptDate] = useState<string>(
    new Date().toISOString().split('T')[0]
  );
  const [amount, setAmount] = useState<string>('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('BANK_TRANSFER');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [receivingLedgerId, setReceivingLedgerId] = useState('');
  const [receivableLedgerId, setReceivableLedgerId] = useState('');
  const [notes, setNotes] = useState('');
  const [defaultCashLedgerId, setDefaultCashLedgerId] = useState<string | null>(null);
  const [isMultiLedgerMode, setIsMultiLedgerMode] = useState(false);
  const [receiptLines, setReceiptLines] = useState<ReceiptDraftLine[]>([
    createEmptyReceiptLine('DIRECT_REVENUE'),
  ]);

  const resolvedDefaultCashLedgerId = useMemo<string>(() => {
    const cashLedgers = eligibleReceivingLedgers.filter((l) => l.category === 'CASH');
    if (defaultCashLedgerId && cashLedgers.some((c) => c.id === defaultCashLedgerId)) {
      return defaultCashLedgerId;
    }
    return (
      cashLedgers.find((c) => c.isDefaultCash)?.id ||
      cashLedgers.find((c) => c.name.trim().toLowerCase() === 'cash')?.id ||
      cashLedgers[0]?.id ||
      ''
    );
  }, [eligibleReceivingLedgers, defaultCashLedgerId]);

  const filteredReceivingLedgers = useMemo<ContraEligibleLedgerItem[]>(() => {
    const seen = new Set<string>();
    const deduped = eligibleReceivingLedgers.filter((l) => {
      if (!l?.id || seen.has(l.id)) return false;
      seen.add(l.id);
      return true;
    });

    if (paymentMethod === 'CASH') {
      return deduped
        .filter((l) => l.category === 'CASH')
        .sort((a, b) =>
          a.id === resolvedDefaultCashLedgerId
            ? -1
            : b.id === resolvedDefaultCashLedgerId
              ? 1
              : 0
        );
    }
    if (
      paymentMethod === 'BANK_TRANSFER' ||
      paymentMethod === 'CHEQUE' ||
      paymentMethod === 'CREDIT_CARD'
    ) {
      return deduped.filter((l) => l.category === 'BANK');
    }
    // OTHER: permit both eligible Cash and Bank ledgers
    return deduped;
  }, [eligibleReceivingLedgers, paymentMethod, resolvedDefaultCashLedgerId]);

  const receivingLedgerComboboxOptions = useMemo<VoucherComboboxOption[]>(
    () =>
      filteredReceivingLedgers.map((l) => ({
        id: l.id,
        label: l.name,
        code: l.code || null,
        group: l.groupName || (l.category === 'BANK' ? 'Bank Accounts' : 'Cash-in-Hand'),
        sublabel:
          l.category === 'CASH' && l.id === resolvedDefaultCashLedgerId
            ? 'Default Company Cash Ledger'
            : l.bankName
              ? `Bank: ${l.bankName}`
              : null,
        badge:
          l.category === 'BANK'
            ? l.bankName || 'BANK'
            : l.id === resolvedDefaultCashLedgerId
              ? 'DEFAULT CASH'
              : 'CASH',
        badgeTone: l.category === 'CASH' ? 'positive' : 'info',
        keywords: `${l.category} ${l.bankName || ''} ${l.groupName || ''} ${l.rootType} ${
          l.id === resolvedDefaultCashLedgerId ? 'default cash' : ''
        }`,
      })),
    [filteredReceivingLedgers, resolvedDefaultCashLedgerId]
  );

  const handlePaymentMethodChange = useCallback(
    (nextMethod: PaymentMethod) => {
      setPaymentMethod(nextMethod);
      setModalFeedback(null);
      const cashList = eligibleReceivingLedgers.filter((l) => l.category === 'CASH');
      const bankList = eligibleReceivingLedgers.filter((l) => l.category === 'BANK');

      if (nextMethod === 'CASH') {
        if (!cashList.some((c) => c.id === receivingLedgerId)) {
          setReceivingLedgerId(resolvedDefaultCashLedgerId || cashList[0]?.id || '');
        }
      } else if (
        nextMethod === 'BANK_TRANSFER' ||
        nextMethod === 'CHEQUE' ||
        nextMethod === 'CREDIT_CARD'
      ) {
        if (!bankList.some((b) => b.id === receivingLedgerId)) {
          const preferredBank =
            (defaultBankAccount?.ledgerId &&
              bankList.find((b) => b.id === defaultBankAccount.ledgerId)) ||
            bankList[0];
          setReceivingLedgerId(preferredBank?.id || '');
        }
      } else {
        if (!eligibleReceivingLedgers.some((l) => l.id === receivingLedgerId)) {
          setReceivingLedgerId(eligibleReceivingLedgers[0]?.id || '');
        }
      }
    },
    [eligibleReceivingLedgers, receivingLedgerId, resolvedDefaultCashLedgerId, defaultBankAccount]
  );

  const customerComboboxOptions = useMemo<VoucherComboboxOption[]>(
    () =>
      customers.map((c) => ({
        id: c.id,
        label: c.name,
        code: c.code || null,
        group: c.taxId ? `Tax ID: ${c.taxId}` : 'Customer',
        sublabel: [c.email, c.phone].filter(Boolean).join(' · ') || null,
        keywords: [c.name, c.code, c.taxId, c.email, c.phone].filter(Boolean).join(' '),
      })),
    [customers]
  );

  // Stable per-submission client idempotency key (retained on transient retries, cleared on success/reset)
  const submissionIdempotencyKeyRef = useRef<string | null>(null);

  // Unpaid invoices for selected customer
  const [customerInvoices, setCustomerInvoices] = useState<InvoiceAllocationRow[]>([]);
  const [isLoadingInvoices, setIsLoadingInvoices] = useState(false);
  const [invoicesError, setInvoicesError] = useState<string | null>(null);
  const invoiceFetchSeqRef = useRef<number>(0);
  const receiptDetailFetchSeqRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      invoiceFetchSeqRef.current += 1;
      receiptDetailFetchSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!voidModalReceipt) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isVoiding) {
        setVoidModalReceipt(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [voidModalReceipt, isVoiding]);

  const handleOpenReceiptPrint = useCallback(
    async (receiptId: string) => {
      const reqSeq = ++receiptDetailFetchSeqRef.current;
      setErrorMessage(null);
      setSelectedReceipt(null);
      setIsPrintModalOpen(false);
      setLoadingPrintReceiptId(receiptId);

      try {
        let freshReceipt: CustomerReceiptItem | undefined;
        if (currentUser?.isPreview) {
          freshReceipt = previewStore.getReceipts().find((r) => r.id === receiptId);
        } else {
          freshReceipt = await api.getReceipt(receiptId);
        }

        if (!isMountedRef.current || reqSeq !== receiptDetailFetchSeqRef.current) {
          return;
        }

        if (!isCompleteReceiptDetail(freshReceipt)) {
          setErrorMessage(
            'Unable to open receipt voucher: server returned incomplete receipt details.'
          );
          return;
        }

        setSelectedReceipt(freshReceipt);
        setIsPrintModalOpen(true);
      } catch (err: unknown) {
        if (!isMountedRef.current || reqSeq !== receiptDetailFetchSeqRef.current) {
          return;
        }
        setSelectedReceipt(null);
        setIsPrintModalOpen(false);
        if (err instanceof ApiError) {
          setErrorMessage(err.message);
        } else {
          setErrorMessage('Failed to load latest receipt details. Please try again.');
        }
      } finally {
        if (isMountedRef.current && reqSeq === receiptDetailFetchSeqRef.current) {
          setLoadingPrintReceiptId(null);
        }
      }
    },
    [currentUser?.isPreview]
  );

  const generateSubmissionIdempotencyKey = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `rct-${crypto.randomUUID()}`;
    }
    return `rct-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  };

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);

    if (currentUser?.isPreview) {
      let rctList = previewStore.getReceipts({
        status: statusFilter === 'ALL' ? undefined : statusFilter,
        search: search.trim() || undefined,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
      });
      if (customerFilter) {
        rctList = rctList.filter((r) => r.customerId === customerFilter);
      }
      const custList = previewStore.getCustomers({ isActive: true });
      const previewCashBank = previewStore.getEligibleCashBankLedgers();

      setReceipts(rctList);
      setCustomers(custList);
      setEligibleReceivingLedgers(previewCashBank.ledgers);
      setDefaultCashLedgerId(previewCashBank.defaultCashLedgerId);
      setEligibleCreditLedgers(previewStore.getReceiptCreditLedgers());
      setIsLoading(false);
      return;
    }

    try {
      const canFetchBank = currentUser?.role !== 'EMPLOYEE';
      const [rctList, custList, eligibleRes, bankList] = await Promise.all([
        api.getReceipts({
          customerId: customerFilter || undefined,
          status: statusFilter === 'ALL' ? undefined : statusFilter,
          search: search.trim() || undefined,
          fromDate: fromDate || undefined,
          toDate: toDate || undefined,
        }),
        api.getCustomers({ isActive: true }),
        api.getReceiptEligibleLedgers(),
        canFetchBank
          ? api.getCompanyBankAccounts(true).catch(() => [] as CompanyBankAccountItem[])
          : Promise.resolve([] as CompanyBankAccountItem[]),
      ]);

      setReceipts(rctList);
      setCustomers(custList);
      setEligibleReceivingLedgers(eligibleRes.ledgers || []);
      setDefaultCashLedgerId(
        eligibleRes.defaultCashLedgerId ??
          (eligibleRes.cashLedgers || []).find((c) => c.isDefaultCash)?.id ??
          null
      );
      setEligibleCreditLedgers(eligibleRes.creditLedgers || []);
      setDefaultBankAccount(bankList.find((b) => b.isDefault) || bankList[0] || null);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to load receipt records.');
      }
    } finally {
      setIsLoading(false);
    }
  }, [currentUser?.isPreview, currentUser?.role, customerFilter, statusFilter, search, fromDate, toDate]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Pre-load receipt modal if navigated from Invoice page
  useEffect(() => {
    if (preselectedInvoice && preselectedInvoice.customerId) {
      setSelectedCustomerId(preselectedInvoice.customerId);
      setAmount(parseFloat(preselectedInvoice.balanceDue).toFixed(2));
      setIsCreateModalOpen(true);
      fetchCustomerInvoices(preselectedInvoice.customerId, preselectedInvoice.id);
    }
  }, [preselectedInvoice]);

  // Fetch unpaid invoices for a customer (sequence-guarded against stale/out-of-order responses)
  const fetchCustomerInvoices = async (customerId: string, targetInvoiceId?: string) => {
    const requestSeq = ++invoiceFetchSeqRef.current;

    // Immediately clear previous customer's invoices and any prior invoice-loading error
    setCustomerInvoices([]);
    setInvoicesError(null);

    if (!customerId) {
      setIsLoadingInvoices(false);
      return;
    }
    setIsLoadingInvoices(true);

    if (currentUser?.isPreview) {
      const invoices = previewStore.getInvoices({ customerId });
      const unpaid = invoices.filter(
        (inv) =>
          (inv.status === 'ISSUED' || inv.status === 'PARTIALLY_PAID') &&
          parseFloat(inv.balanceDue) > 0
      );

      const rows: InvoiceAllocationRow[] = unpaid.map((inv) => ({
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        invoiceDate: inv.invoiceDate,
        total: inv.total,
        balanceDue: inv.balanceDue,
        amountToAllocate:
          targetInvoiceId && inv.id === targetInvoiceId
            ? parseFloat(inv.balanceDue).toFixed(2)
            : '0.00',
      }));

      if (!isMountedRef.current || requestSeq !== invoiceFetchSeqRef.current) {
        return;
      }

      setCustomerInvoices(rows);
      setInvoicesError(null);
      setIsLoadingInvoices(false);
      return;
    }

    try {
      const invoices = await api.getInvoices({ customerId });
      if (!isMountedRef.current || requestSeq !== invoiceFetchSeqRef.current) {
        return;
      }

      const unpaid = invoices.filter(
        (inv) =>
          (inv.status === 'ISSUED' || inv.status === 'PARTIALLY_PAID') &&
          parseFloat(inv.balanceDue) > 0
      );

      const rows: InvoiceAllocationRow[] = unpaid.map((inv) => ({
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        invoiceDate: inv.invoiceDate,
        total: inv.total,
        balanceDue: inv.balanceDue,
        amountToAllocate:
          targetInvoiceId && inv.id === targetInvoiceId
            ? parseFloat(inv.balanceDue).toFixed(2)
            : '0.00',
      }));

      setCustomerInvoices(rows);
      setInvoicesError(null);
    } catch (err: unknown) {
      if (!isMountedRef.current || requestSeq !== invoiceFetchSeqRef.current) {
        return;
      }
      setCustomerInvoices([]);
      setInvoicesError(
        err instanceof ApiError
          ? err.message
          : 'Failed to load outstanding invoices for the selected customer.'
      );
    } finally {
      if (isMountedRef.current && requestSeq === invoiceFetchSeqRef.current) {
        setIsLoadingInvoices(false);
      }
    }
  };

  const handleCustomerChange = (cId: string, customerOverride?: CustomerItem) => {
    setModalFeedback(null);
    setSelectedCustomerId(cId);
    void fetchCustomerInvoices(cId);

    // Auto-select receivable ledger if customer has configured one; clear stale ledger otherwise
    const cust = customerOverride || customers.find((c) => c.id === cId);
    setReceivableLedgerId(cust?.receivableLedgerId || '');
  };

  const handleCustomerCreated = async (newCustomer: CustomerItem) => {
    // 1. Immediately add/update the newly created customer in the dropdown options
    setCustomers((prev) => {
      const exists = prev.some((c) => c.id === newCustomer.id);
      return exists
        ? prev.map((c) => (c.id === newCustomer.id ? newCustomer : c))
        : [newCustomer, ...prev];
    });

    // 2. Automatically select the newly created customer & update derived ledger/feedback
    setSelectedCustomerId(newCustomer.id);
    setReceivableLedgerId(newCustomer.receivableLedgerId || '');
    setModalFeedback({
      type: 'success',
      message: `Customer "${newCustomer.name}"${newCustomer.code ? ` (${newCustomer.code})` : ''} created and selected.`,
    });

    // 3. Refresh Outstanding Invoices to Settle & refresh active customer list
    const invoicesPromise = fetchCustomerInvoices(newCustomer.id);
    const customersPromise = currentUser?.isPreview
      ? Promise.resolve(previewStore.getCustomers({ isActive: true }))
      : api.getCustomers({ isActive: true }).catch(() => null);

    const [, refreshedCustomers] = await Promise.all([invoicesPromise, customersPromise]);
    if (isMountedRef.current && refreshedCustomers) {
      setCustomers(() => {
        const exists = refreshedCustomers.some((c) => c.id === newCustomer.id);
        return exists ? refreshedCustomers : [newCustomer, ...refreshedCustomers];
      });
    }
  };

  const handleSelectExistingCustomer = (existingCustomer: CustomerItem) => {
    handleCustomerChange(existingCustomer.id, existingCustomer);
    setModalFeedback({
      type: 'success',
      message: `Selected existing customer "${existingCustomer.name}"${existingCustomer.code ? ` (${existingCustomer.code})` : ''}.`,
    });
  };

  const handleAllocateAmountChange = (index: number, val: string) => {
    setCustomerInvoices((prev) =>
      prev.map((row, idx) => (idx === index ? { ...row, amountToAllocate: val } : row))
    );
  };

  const allocateInFull = (index: number) => {
    setCustomerInvoices((prev) =>
      prev.map((row, idx) =>
        idx === index
          ? { ...row, amountToAllocate: parseFloat(row.balanceDue).toFixed(2) }
          : row
      )
    );
  };

  const getCreditComboboxOptionsForLineType = useCallback(
    (lineType: ReceiptLineType): VoucherComboboxOption[] =>
      eligibleCreditLedgers
        .filter((l) => l.allowedLineTypes.includes(lineType))
        .map((l) => ({
          id: l.id,
          label: l.name,
          code: l.code || null,
          group: l.groupName || l.rootType,
          sublabel: l.rootType,
          badge:
            lineType === 'CUSTOMER_RECEIVABLE'
              ? 'AR'
              : lineType === 'DIRECT_REVENUE'
                ? 'INCOME'
                : l.rootType,
          badgeTone:
            lineType === 'DIRECT_REVENUE'
              ? 'positive'
              : lineType === 'CUSTOMER_RECEIVABLE'
                ? 'info'
                : 'default',
          keywords: `${l.name} ${l.code || ''} ${l.groupName || ''} ${l.rootType}`,
        })),
    [eligibleCreditLedgers]
  );

  const handleReceiptLineChange = (
    idx: number,
    patch: Partial<Omit<ReceiptDraftLine, 'id'>>
  ) => {
    setReceiptLines((prev) =>
      prev.map((row, i) => {
        if (i !== idx) return row;
        const next = { ...row, ...patch };
        if (patch.lineType && patch.lineType !== row.lineType) {
          // Clear ledger when switching line type if current ledger is ineligible for new type
          const eligibleForNext = eligibleCreditLedgers.some(
            (l) => l.id === next.ledgerId && l.allowedLineTypes.includes(patch.lineType!)
          );
          if (!eligibleForNext) {
            next.ledgerId =
              patch.lineType === 'CUSTOMER_RECEIVABLE' && receivableLedgerId
                ? receivableLedgerId
                : '';
          }
        }
        return next;
      })
    );
  };

  const handleAddReceiptLine = () => {
    setReceiptLines((prev) => [...prev, createEmptyReceiptLine('DIRECT_REVENUE')]);
  };

  const handleRemoveReceiptLine = (idx: number) => {
    setReceiptLines((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== idx)));
  };

  const handleSwitchToMultiLedger = () => {
    setModalFeedback(null);
    if (!isMultiLedgerMode) {
      const existingAmt = parseFloat(amount) || 0;
      const defaultIncomeLedger = eligibleCreditLedgers.find((l) =>
        l.allowedLineTypes.includes('DIRECT_REVENUE')
      );
      if (receivableLedgerId && existingAmt > 0) {
        setReceiptLines([
          {
            ...createEmptyReceiptLine('CUSTOMER_RECEIVABLE', receivableLedgerId),
            amount: existingAmt.toFixed(2),
          },
          createEmptyReceiptLine('DIRECT_REVENUE', defaultIncomeLedger?.id || ''),
        ]);
      } else {
        setReceiptLines([
          createEmptyReceiptLine('DIRECT_REVENUE', defaultIncomeLedger?.id || ''),
          createEmptyReceiptLine('DIRECT_REVENUE', ''),
        ]);
      }
      setIsMultiLedgerMode(true);
    }
  };

  const handleSwitchToSingleLedger = () => {
    setModalFeedback(null);
    setIsMultiLedgerMode(false);
  };

  // Calculation of allocations & multi-line totals
  const totalAllocated = customerInvoices.reduce((sum, row) => {
    const val = parseFloat(row.amountToAllocate) || 0;
    return sum + val;
  }, 0);

  const multiLineTotalAmount = useMemo(
    () =>
      receiptLines.reduce((sum, row) => {
        const val = parseFloat(row.amount) || 0;
        return sum + (val > 0 ? val : 0);
      }, 0),
    [receiptLines]
  );

  const multiLineArPortion = useMemo(
    () =>
      receiptLines.reduce((sum, row) => {
        if (row.lineType !== 'CUSTOMER_RECEIVABLE') return sum;
        const val = parseFloat(row.amount) || 0;
        return sum + (val > 0 ? val : 0);
      }, 0),
    [receiptLines]
  );

  const receiptAmountNum = isMultiLedgerMode ? multiLineTotalAmount : parseFloat(amount) || 0;
  const arPortionNum = isMultiLedgerMode ? multiLineArPortion : receiptAmountNum;
  const directRevenueOrOtherNum = Math.max(0, receiptAmountNum - arPortionNum);
  const unallocatedAmount = Math.max(0, arPortionNum - totalAllocated);
  const baseCurrency = companyProfile?.currency || 'INR';
  const roundingPrecision = companyProfile?.roundingPrecision ?? 2;
  const currencySymbol = getCurrencySymbol(baseCurrency);

  // Create Receipt Submit
  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!selectedCustomerId) {
      setModalFeedback({ type: 'error', message: 'Please select a customer.' });
      return;
    }

    if (!receivingLedgerId) {
      setModalFeedback({
        type: 'error',
        message: 'Please select a Receiving Account (Cash or Bank).',
      });
      return;
    }

    if (isMultiLedgerMode) {
      if (receiptLines.length === 0) {
        setModalFeedback({ type: 'error', message: 'Add at least one receipt allocation line.' });
        return;
      }
      for (let i = 0; i < receiptLines.length; i++) {
        const row = receiptLines[i];
        const lineAmt = parseFloat(row.amount) || 0;
        if (!row.ledgerId) {
          setModalFeedback({
            type: 'error',
            message: `Line ${i + 1}: Please select an eligible credit ledger.`,
          });
          return;
        }
        if (lineAmt <= 0) {
          setModalFeedback({
            type: 'error',
            message: `Line ${i + 1}: Line amount must be greater than zero.`,
          });
          return;
        }
        if (row.ledgerId === receivingLedgerId) {
          setModalFeedback({
            type: 'error',
            message: `Line ${i + 1}: Credit ledger cannot be the same as the Receiving Cash/Bank ledger.`,
          });
          return;
        }
      }
      if (totalAllocated > arPortionNum + 0.0001) {
        setModalFeedback({
          type: 'error',
          message: `Total invoice allocations (${formatMoney(totalAllocated, baseCurrency, { decimals: roundingPrecision })}) cannot exceed the Customer Receivable line total (${formatMoney(arPortionNum, baseCurrency, { decimals: roundingPrecision })}).`,
        });
        return;
      }
    } else {
      if (!amount || receiptAmountNum <= 0) {
        setModalFeedback({ type: 'error', message: 'Receipt amount must be greater than zero.' });
        return;
      }

      if (totalAllocated > receiptAmountNum + 0.0001) {
        setModalFeedback({
          type: 'error',
          message: 'Total allocated amount cannot exceed the receipt amount.',
        });
        return;
      }
    }

    // Check individual line over-allocations
    for (const inv of customerInvoices) {
      const alloc = parseFloat(inv.amountToAllocate) || 0;
      const bal = parseFloat(inv.balanceDue) || 0;
      if (alloc > bal + 0.0001) {
        setModalFeedback({
          type: 'error',
          message: `Allocation for Invoice ${inv.invoiceNumber} (${formatMoney(alloc, baseCurrency, { decimals: roundingPrecision })}) exceeds balance due (${formatMoney(bal, baseCurrency, { decimals: roundingPrecision })}).`,
        });
        return;
      }
    }

    setIsSubmitting(true);
    setErrorMessage(null);
    setModalFeedback(null);

    try {
      const activeAllocations = customerInvoices
        .filter((inv) => (parseFloat(inv.amountToAllocate) || 0) > 0)
        .map((inv) => ({
          invoiceId: inv.invoiceId,
          amount: parseFloat(inv.amountToAllocate).toFixed(4),
        }));

      if (!submissionIdempotencyKeyRef.current) {
        submissionIdempotencyKeyRef.current = generateSubmissionIdempotencyKey();
      }

      const payload: CreateCustomerReceiptRequest = isMultiLedgerMode
        ? {
            receiptDate,
            customerId: selectedCustomerId,
            amount: receiptAmountNum.toFixed(4),
            paymentMethod,
            referenceNumber: referenceNumber.trim() || null,
            receivingLedgerId,
            notes: notes.trim() || null,
            idempotencyKey: submissionIdempotencyKeyRef.current,
            allocations: activeAllocations,
            lines: receiptLines.map((row) => ({
              lineType: row.lineType,
              ledgerId: row.ledgerId,
              amount: (parseFloat(row.amount) || 0).toFixed(4),
              description: row.description.trim() || null,
              referenceNumber: row.referenceNumber.trim() || null,
            })),
          }
        : {
            receiptDate,
            customerId: selectedCustomerId,
            amount: receiptAmountNum.toFixed(4),
            paymentMethod,
            referenceNumber: referenceNumber.trim() || null,
            receivingLedgerId,
            receivableLedgerId: receivableLedgerId || undefined,
            notes: notes.trim() || null,
            idempotencyKey: submissionIdempotencyKeyRef.current,
            allocations: activeAllocations,
          };

      if (currentUser?.isPreview) {
        const created = previewStore.createReceipt(payload, currentUser);
        setSuccessMessage(
          `[Preview Demo] Receipt ${created.receiptNumber} recorded in-memory (GL Voucher ${created.journalVoucherNumber || ''}). Not saved to database.`
        );
        setIsCreateModalOpen(false);
        resetCreateForm();
        loadData();
        return;
      }

      const created = await api.createReceipt(payload);
      setSuccessMessage(
        `Receipt ${created.receiptNumber} recorded and posted to GL Voucher ${created.journalVoucherNumber || ''}!`
      );
      setIsCreateModalOpen(false);
      resetCreateForm();
      loadData();
    } catch (err: unknown) {
      if (err instanceof ApiError || err instanceof Error) {
        setModalFeedback({ type: 'error', message: err.message });
      } else {
        setModalFeedback({ type: 'error', message: 'Failed to record receipt voucher.' });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const closeCreateModal = () => {
    invoiceFetchSeqRef.current += 1;
    submissionIdempotencyKeyRef.current = null;
    setIsLoadingInvoices(false);
    setInvoicesError(null);
    setModalFeedback(null);
    setIsNewCustomerModalOpen(false);
    setIsCreateModalOpen(false);
  };

  const resetCreateForm = () => {
    invoiceFetchSeqRef.current += 1;
    submissionIdempotencyKeyRef.current = null;
    setSelectedCustomerId('');
    setReceiptDate(new Date().toISOString().split('T')[0]);
    setAmount('');
    setPaymentMethod('BANK_TRANSFER');
    setReferenceNumber('');
    setReceivingLedgerId('');
    setReceivableLedgerId('');
    setNotes('');
    setIsMultiLedgerMode(false);
    setReceiptLines([createEmptyReceiptLine('DIRECT_REVENUE')]);
    setCustomerInvoices([]);
    setIsLoadingInvoices(false);
    setInvoicesError(null);
    setModalFeedback(null);
    setIsNewCustomerModalOpen(false);
  };

  // Void receipt
  const handleVoidConfirm = async () => {
    if (!voidModalReceipt) return;
    if (!voidReason.trim()) {
      setErrorMessage('A reason for voiding this receipt is required.');
      return;
    }

    setIsVoiding(true);
    setErrorMessage(null);

    try {
      if (currentUser?.isPreview) {
        previewStore.voidReceipt(voidModalReceipt.id, voidReason.trim(), currentUser);
        setSuccessMessage(
          `[Preview Demo] Receipt ${voidModalReceipt.receiptNumber} voided in-memory, invoice balances restored, and accounting reversed. Not saved to database.`
        );
        setVoidModalReceipt(null);
        loadData();
        return;
      }

      await api.voidReceipt(voidModalReceipt.id, voidReason.trim());
      setSuccessMessage(
        `Receipt ${voidModalReceipt.receiptNumber} voided, invoice balances restored, and accounting reversed.`
      );
      setVoidModalReceipt(null);
      loadData();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to void receipt.');
      }
    } finally {
      setIsVoiding(false);
    }
  };

  const getStatusBadge = (status: ReceiptStatus) => {
    switch (status) {
      case 'POSTED':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-950/60 text-emerald-300 border border-emerald-800">
            <CheckCircle2 className="w-3 h-3" /> Posted
          </span>
        );
      case 'VOID':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-950/60 text-rose-300 border border-rose-800">
            <Ban className="w-3 h-3" /> Void
          </span>
        );
      default:
        return null;
    }
  };

  const selectedCustomer = customers.find((c) => c.id === selectedCustomerId) || null;
  const selectedReceivingLedger =
    eligibleReceivingLedgers.find((l) => l.id === receivingLedgerId) || null;

  const formattedReceiptAmount = formatMoney(receiptAmountNum, baseCurrency, {
    decimals: roundingPrecision,
  });
  const formattedAllocatedTotal = formatMoney(totalAllocated, baseCurrency, {
    decimals: roundingPrecision,
  });
  const formattedUnallocatedAmount = formatMoney(unallocatedAmount, baseCurrency, {
    decimals: roundingPrecision,
  });
  const formattedArPortion = formatMoney(arPortionNum, baseCurrency, {
    decimals: roundingPrecision,
  });
  const formattedDirectRevenueOrOther = formatMoney(directRevenueOrOtherNum, baseCurrency, {
    decimals: roundingPrecision,
  });

  const receiptCreditPreviewLines = isMultiLedgerMode
    ? receiptLines.map((row, idx) => {
        const ledgerMatch = eligibleCreditLedgers.find((l) => l.id === row.ledgerId);
        const lineAmt = parseFloat(row.amount) || 0;
        return {
          id: `receipt-credit-${row.id}`,
          side: 'CR' as const,
          accountLabel: ledgerMatch
            ? `${ledgerMatch.code ? `[${ledgerMatch.code}] ` : ''}${ledgerMatch.name}`
            : `Line ${idx + 1} (${RECEIPT_LINE_TYPE_LABELS[row.lineType]} — select ledger)`,
          detail: row.description.trim() || RECEIPT_LINE_TYPE_LABELS[row.lineType],
          formattedAmount: formatMoney(lineAmt, baseCurrency, { decimals: roundingPrecision }),
          tone: 'credit' as const,
        };
      })
    : [
        {
          id: 'receipt-credit',
          side: 'CR' as const,
          accountLabel: selectedCustomer?.receivableLedgerName
            ? `${selectedCustomer.receivableLedgerName} (${selectedCustomer.name})`
            : selectedCustomer
              ? `Accounts Receivable (${selectedCustomer.name})`
              : 'Customer Receivable Ledger (select customer)',
          detail:
            totalAllocated > 0 && unallocatedAmount > 0
              ? `${formattedAllocatedTotal} invoice allocation + ${formattedUnallocatedAmount} on account`
              : totalAllocated > 0
                ? `${formattedAllocatedTotal} allocated against open invoices`
                : receiptAmountNum > 0
                  ? `${formattedUnallocatedAmount} recorded on account`
                  : 'Customer accounts receivable credit',
          formattedAmount: formattedReceiptAmount,
          tone: 'credit' as const,
        },
      ];

  const receiptAccountingPreview: TallyVoucherAccountingPreview = {
    heading: 'Live Double-Entry Preview (Informational)',
    postingNote: 'Posts immediately on save',
    lines: [
      {
        id: 'receipt-debit',
        side: 'DR',
        accountLabel: selectedReceivingLedger
          ? `${selectedReceivingLedger.code ? `[${selectedReceivingLedger.code}] ` : ''}${selectedReceivingLedger.name}`
          : 'Receiving Cash / Bank Ledger (select above)',
        detail: selectedReceivingLedger
          ? selectedReceivingLedger.category === 'BANK'
            ? `Bank Account${selectedReceivingLedger.bankName ? ` · ${selectedReceivingLedger.bankName}` : ''}`
            : 'Cash Ledger'
          : 'Inward payment debit account',
        formattedAmount: formattedReceiptAmount,
      },
      ...receiptCreditPreviewLines,
    ],
    totalDebitFormatted: formattedReceiptAmount,
    totalCreditFormatted: formattedReceiptAmount,
    metrics: isMultiLedgerMode
      ? [
          {
            label: 'Customer AR Portion',
            value: formattedArPortion,
            tone: arPortionNum > 0 ? 'positive' : 'default',
          },
          {
            label: 'Direct Revenue / Other',
            value: formattedDirectRevenueOrOther,
            tone: directRevenueOrOtherNum > 0 ? 'positive' : 'default',
          },
          {
            label: 'Allocated to Invoices',
            value: formattedAllocatedTotal,
            tone: totalAllocated > 0 ? 'positive' : 'default',
          },
          {
            label: 'AR On Account',
            value: formattedUnallocatedAmount,
            tone: unallocatedAmount > 0 ? 'warning' : 'default',
          },
        ]
      : [
          {
            label: 'Allocated to Invoices',
            value: formattedAllocatedTotal,
            tone: totalAllocated > 0 ? 'positive' : 'default',
          },
          {
            label: 'On Account (Unallocated)',
            value: formattedUnallocatedAmount,
            tone: unallocatedAmount > 0 ? 'warning' : 'default',
          },
        ],
    disclaimer:
      'Informational preview only. Saving this voucher atomically posts a balanced General Ledger entry and settles any allocated invoices.',
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <DollarSign className="w-6 h-6 text-emerald-400" />
            Receipt Vouchers
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Record customer inward payments, allocate against outstanding invoices, and post automatic double-entry journal vouchers.
          </p>
        </div>

        {canCreateReceipt && (
          <button
            onClick={() => {
              resetCreateForm();
              const defaultBankLedger =
                (defaultBankAccount?.ledgerId &&
                  eligibleReceivingLedgers.find(
                    (l) => l.category === 'BANK' && l.id === defaultBankAccount.ledgerId
                  )) ||
                eligibleReceivingLedgers.find((l) => l.category === 'BANK');
              if (defaultBankLedger) {
                setReceivingLedgerId(defaultBankLedger.id);
              } else if (resolvedDefaultCashLedgerId) {
                setPaymentMethod('CASH');
                setReceivingLedgerId(resolvedDefaultCashLedgerId);
              } else if (eligibleReceivingLedgers.length > 0) {
                setReceivingLedgerId(eligibleReceivingLedgers[0].id);
              }
              setIsCreateModalOpen(true);
            }}
            className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg shadow-sm transition cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Record Receipt
          </button>
        )}
      </div>

      {currentUser?.isPreview && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0 text-amber-400" />
            <span>
              <strong>Preview Mode Active:</strong> Receipt vouchers, invoice allocations, and double-entry accounting records are simulated in-memory and will not be persisted to the PostgreSQL database.
            </span>
          </div>
        </div>
      )}

      {/* Alerts */}
      {errorMessage && (
        <div className="p-4 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button onClick={() => setErrorMessage(null)} className="cursor-pointer text-rose-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMessage && (
        <div className="p-4 rounded-xl bg-emerald-950/50 border border-emerald-800 text-emerald-200 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button onClick={() => setSuccessMessage(null)} className="cursor-pointer text-emerald-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filters Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[220px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search receipt #, customer, ref..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full bg-slate-800 border border-slate-700 rounded-lg pl-9 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-400">
              Customer:
            </span>
            <select
              id="receipt-customer-filter"
              aria-label="Filter by customer"
              value={customerFilter}
              onChange={(e) => setCustomerFilter(e.target.value)}
              className="bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 max-w-[200px]"
            >
              <option value="">All Customers</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-400">Status:</label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as ReceiptStatus | 'ALL')}
              className="bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            >
              <option value="ALL">All Statuses</option>
              <option value="POSTED">Posted</option>
              <option value="VOID">Void</option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            />
            <span className="text-xs text-slate-500">to</span>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        <button
          onClick={loadData}
          className="text-xs text-emerald-400 hover:text-emerald-300 font-medium cursor-pointer"
        >
          Refresh
        </button>
      </div>

      {/* Receipts Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-sm">
        {isLoading ? (
          <div className="p-12 text-center text-xs text-slate-400">Loading receipt vouchers...</div>
        ) : receipts.length === 0 ? (
          <div className="p-12 text-center space-y-3">
            <DollarSign className="w-10 h-10 text-slate-600 mx-auto" />
            <div className="text-sm font-semibold text-slate-300">No Receipts Found</div>
            <p className="text-xs text-slate-500 max-w-sm mx-auto">
              Record customer inward payments to settle issued invoices and update general ledger balances.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-300">
              <thead className="bg-slate-800/60 text-slate-400 uppercase text-[10px] font-semibold border-b border-slate-800">
                <tr>
                  <th className="py-3 px-4">Receipt #</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Method / Ref</th>
                  <th className="py-3 px-4 text-right">Amount</th>
                  <th className="py-3 px-4 text-right">Allocated</th>
                  <th className="py-3 px-4 text-right">Unallocated</th>
                  <th className="py-3 px-4 text-center">Status</th>
                  <th className="py-3 px-4 text-center">Journal</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {receipts.map((rct) => {
                  const unallocNum = parseFloat(rct.unallocatedAmount) || 0;
                  return (
                    <tr key={rct.id} className="hover:bg-slate-800/40 transition">
                      <td className="py-3 px-4 font-mono font-semibold text-emerald-300">
                        {rct.receiptNumber}
                      </td>
                      <td className="py-3 px-4 text-slate-400">{rct.receiptDate}</td>
                      <td className="py-3 px-4 font-medium text-slate-200">
                        <div>{rct.customerName}</div>
                        {(rct.lineCount ?? rct.lines?.length ?? 0) > 1 && (
                          <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-emerald-950/60 border border-emerald-800/70 text-[10px] font-mono text-emerald-300">
                            {rct.lineCount ?? rct.lines?.length} ledger lines
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="text-slate-300 capitalize">
                          {formatPaymentMethodLabel(rct.paymentMethod).toLowerCase()}
                        </div>
                        {rct.referenceNumber && (
                          <div className="text-[10px] text-slate-500 font-mono">
                            Ref: {rct.referenceNumber}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-semibold text-emerald-400 tabular-nums">
                        {formatMoney(rct.amount, rct.currency || baseCurrency, { decimals: roundingPrecision })}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-slate-300 tabular-nums">
                        {formatMoney(rct.allocatedTotal, rct.currency || baseCurrency, { decimals: roundingPrecision })}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums">
                        <span
                          className={
                            unallocNum > 0
                              ? 'text-amber-300 font-semibold'
                              : 'text-slate-500'
                          }
                        >
                          {formatMoney(rct.unallocatedAmount, rct.currency || baseCurrency, { decimals: roundingPrecision })}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-center">{getStatusBadge(rct.status)}</td>
                      <td className="py-3 px-4 text-center">
                        {rct.journalVoucherNumber ? (
                          <button
                            onClick={() => onViewJournal && onViewJournal(rct.journalVoucherNumber!)}
                            className="font-mono text-[11px] text-indigo-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                          >
                            <BookOpen className="w-3 h-3" />
                            {rct.journalVoucherNumber}
                          </button>
                        ) : (
                          <span className="text-slate-600 text-[10px]">—</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right space-x-1.5 whitespace-nowrap">
                        <button
                          onClick={() => {
                            void handleOpenReceiptPrint(rct.id);
                          }}
                          disabled={loadingPrintReceiptId !== null}
                          aria-busy={loadingPrintReceiptId === rct.id ? true : undefined}
                          className="p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-white transition cursor-pointer disabled:opacity-50 disabled:cursor-wait"
                          title="View / Print Voucher"
                        >
                          <Eye className="w-4 h-4" />
                        </button>

                        {rct.status === 'POSTED' && canApproveReceipt && (
                          <button
                            onClick={() => {
                              setVoidModalReceipt(rct);
                              setVoidReason('');
                            }}
                            className="p-1 hover:bg-slate-800 rounded text-rose-400 hover:text-rose-300 transition cursor-pointer"
                            title="Void Receipt & Reverse Accounting"
                          >
                            <Ban className="w-4 h-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create Receipt Modal (Shared Tally-Style Voucher Shell) */}
      <TallyVoucherEntryModal
        isOpen={isCreateModalOpen}
        mode="RECEIPT"
        title="New Receipt Voucher"
        subtitle="Select the receiving Cash/Bank ledger, choose a customer, optionally settle open invoices, and post immediately to the General Ledger."
        voucherTypeLabel="Receipt Voucher"
        voucherNumberDisplay="Auto-generated"
        statusBadge="Immediate Posting"
        closeAriaLabel="Close New Receipt Voucher Modal"
        disableEscapeClose={isNewCustomerModalOpen}
        onClose={closeCreateModal}
        onSubmit={handleCreateSubmit}
        dateControl={
          <div>
            <label htmlFor="receipt-date-input" className="block text-xs font-medium text-slate-300 mb-1">
              Receipt Date <span className="text-rose-400">*</span>
            </label>
            <input
              id="receipt-date-input"
              type="date"
              required
              value={receiptDate}
              onChange={(e) => setReceiptDate(e.target.value)}
              className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            />
          </div>
        }
        feedbackRegion={
          modalFeedback ? (
            <div
              role={modalFeedback.type === 'error' ? 'alert' : 'status'}
              className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                modalFeedback.type === 'success'
                  ? 'bg-emerald-950/50 border-emerald-800 text-emerald-200'
                  : 'bg-rose-950/50 border-rose-800 text-rose-200'
              }`}
            >
              <div className="flex items-center gap-2">
                {modalFeedback.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                )}
                <span>{modalFeedback.message}</span>
              </div>
              <button
                type="button"
                onClick={() => setModalFeedback(null)}
                className="cursor-pointer text-slate-400 hover:text-white shrink-0"
                aria-label="Dismiss notification"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : undefined
        }
        accountHeader={
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label
                htmlFor="receipt-receiving-ledger"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Deposited To (Cash/Bank Ledger) <span className="text-rose-400">*</span>
              </label>
              <VoucherLedgerCombobox
                id="receipt-receiving-ledger"
                required
                value={receivingLedgerId}
                options={receivingLedgerComboboxOptions}
                onChange={(nextId) => setReceivingLedgerId(nextId)}
                ariaLabel="Deposited To (Cash/Bank Ledger)"
                placeholder="Search Cash/Bank ledger by name, code, or group..."
                noResultsText="No matching Cash/Bank ledgers found."
                accentColor="emerald"
              />
            </div>

            <div>
              <label
                htmlFor="receipt-payment-method"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Payment Method
              </label>
              <select
                id="receipt-payment-method"
                value={paymentMethod}
                onChange={(e) => handlePaymentMethodChange(e.target.value as PaymentMethod)}
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
              >
                <option value="BANK_TRANSFER">Bank Wire / Transfer</option>
                <option value="CASH">Cash</option>
                <option value="CHEQUE">Cheque / Check</option>
                <option value="CREDIT_CARD">Credit / Debit Card</option>
                <option value="OTHER">Other</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="receipt-reference-input"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Reference / Transaction #
              </label>
              <input
                id="receipt-reference-input"
                type="text"
                placeholder="e.g. Wire Ref #, Chq #1024"
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>
        }
        particularsHeading="Particulars — Customer, Ledger Allocations & Invoice Settlement"
        particularsMeta={
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-[11px]">
              <button
                type="button"
                data-testid="receipt-mode-single-btn"
                onClick={handleSwitchToSingleLedger}
                className={`px-2 py-0.5 rounded-md font-medium transition cursor-pointer ${
                  !isMultiLedgerMode
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Standard AR
              </button>
              <button
                type="button"
                data-testid="receipt-mode-multi-btn"
                onClick={handleSwitchToMultiLedger}
                className={`px-2 py-0.5 rounded-md font-medium transition cursor-pointer ${
                  isMultiLedgerMode
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Multi-Ledger Lines
              </button>
            </div>
            <span className="font-mono tabular-nums text-slate-300">
              Total: <span className="text-emerald-400 font-bold">{formattedReceiptAmount}</span>
              {totalAllocated > 0 && (
                <span className="text-slate-400 ml-2">
                  (Allocated {formattedAllocatedTotal})
                </span>
              )}
            </span>
          </div>
        }
        particularsBody={
          <>
            {/* Customer & Amount Received */}
            <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
              <div className={isMultiLedgerMode ? 'md:col-span-8' : 'md:col-span-8'}>
                <label
                  htmlFor="receipt-customer-select"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Customer <span className="text-rose-400">*</span>
                </label>
                <div className="flex flex-col sm:flex-row items-stretch gap-2">
                  <VoucherLedgerCombobox
                    id="receipt-customer-select"
                    required
                    value={selectedCustomerId}
                    options={customerComboboxOptions}
                    onChange={(nextId) => handleCustomerChange(nextId)}
                    ariaLabel="Customer"
                    placeholder="Search customer by name, code, GSTIN, email..."
                    noResultsText="No matching customers found."
                    allowClear
                    accentColor="emerald"
                    className="flex-1 min-w-0"
                  />
                  <button
                    type="button"
                    onClick={() => setIsNewCustomerModalOpen(true)}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>New Customer</span>
                  </button>
                </div>
                {selectedCustomer &&
                  (selectedCustomer.email || selectedCustomer.phone || selectedCustomer.taxId) && (
                    <p className="text-[11px] text-slate-400 mt-1 truncate">
                      {[
                        selectedCustomer.code,
                        selectedCustomer.taxId,
                        selectedCustomer.email,
                        selectedCustomer.phone,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
              </div>

              <div className="md:col-span-4">
                <label htmlFor="receipt-amount-input" className="block text-xs font-medium text-slate-300 mb-1">
                  {isMultiLedgerMode
                    ? `Total Receipt (${currencySymbol})`
                    : `Amount Received (${currencySymbol})`}{' '}
                  <span className="text-rose-400">*</span>
                </label>
                {isMultiLedgerMode ? (
                  <div
                    id="receipt-amount-input"
                    data-testid="receipt-multiline-total"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-emerald-300 font-mono font-bold tabular-nums"
                  >
                    {formattedReceiptAmount}
                  </div>
                ) : (
                  <input
                    id="receipt-amount-input"
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    placeholder="0.00"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 font-mono font-semibold focus:outline-none focus:border-emerald-500"
                  />
                )}
              </div>
            </div>

            {/* Multi-Ledger Credit Allocation Rows */}
            {isMultiLedgerMode && (
              <div
                data-testid="receipt-multiline-section"
                className="space-y-3 pt-3 border-t border-slate-800"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h5 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                      Credit Ledger Allocations (Service / Revenue / Customer AR)
                    </h5>
                    <p className="text-[11px] text-slate-400">
                      Split one customer receipt across multiple independent ledgers. Use Add Row to append lines.
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="receipt-add-line-btn"
                    onClick={handleAddReceiptLine}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-700/60 text-emerald-300 rounded-lg text-xs font-semibold cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Row
                  </button>
                </div>

                <div className="space-y-2.5">
                  {receiptLines.map((row, idx) => (
                    <div
                      key={row.id}
                      data-testid={`receipt-line-row-${idx}`}
                      className="p-3 bg-slate-900/70 border border-slate-800 rounded-xl space-y-2.5"
                    >
                      <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                        <div className="md:col-span-3">
                          <label
                            htmlFor={`receipt-line-type-${idx}`}
                            className="block text-[11px] font-medium text-slate-400 mb-1"
                          >
                            Line {idx + 1} Type
                          </label>
                          <select
                            id={`receipt-line-type-${idx}`}
                            data-testid={`receipt-line-type-${idx}`}
                            value={row.lineType}
                            onChange={(e) =>
                              handleReceiptLineChange(idx, {
                                lineType: e.target.value as ReceiptLineType,
                              })
                            }
                            className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                          >
                            <option value="DIRECT_REVENUE">Direct Revenue (Income)</option>
                            <option value="CUSTOMER_RECEIVABLE">Customer Receivable (AR)</option>
                            <option value="OTHER_LEDGER">Other Ledger</option>
                          </select>
                        </div>

                        <div className="md:col-span-5">
                          <label
                            htmlFor={`receipt-line-ledger-${idx}`}
                            className="block text-[11px] font-medium text-slate-400 mb-1"
                          >
                            Credit Ledger <span className="text-rose-400">*</span>
                          </label>
                          <VoucherLedgerCombobox
                            id={`receipt-line-ledger-${idx}`}
                            required
                            value={row.ledgerId}
                            options={getCreditComboboxOptionsForLineType(row.lineType)}
                            onChange={(nextId) =>
                              handleReceiptLineChange(idx, { ledgerId: nextId })
                            }
                            ariaLabel={`Line ${idx + 1} Credit Ledger`}
                            placeholder="Search ledger by name, code, or group..."
                            noResultsText="No eligible ledgers for this line type."
                            accentColor="emerald"
                          />
                        </div>

                        <div className="md:col-span-3">
                          <label
                            htmlFor={`receipt-line-amount-${idx}`}
                            className="block text-[11px] font-medium text-slate-400 mb-1"
                          >
                            Amount ({currencySymbol}) <span className="text-rose-400">*</span>
                          </label>
                          <input
                            id={`receipt-line-amount-${idx}`}
                            data-testid={`receipt-line-amount-${idx}`}
                            type="number"
                            step="0.01"
                            min="0.01"
                            required
                            placeholder="0.00"
                            value={row.amount}
                            onChange={(e) =>
                              handleReceiptLineChange(idx, { amount: e.target.value })
                            }
                            className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-slate-200 font-mono font-semibold text-right focus:outline-none focus:border-emerald-500"
                          />
                        </div>

                        <div className="md:col-span-1 flex justify-end">
                          <button
                            type="button"
                            data-testid={`receipt-remove-line-${idx}`}
                            onClick={() => handleRemoveReceiptLine(idx)}
                            disabled={receiptLines.length <= 1}
                            title="Remove allocation row"
                            aria-label={`Remove line ${idx + 1}`}
                            className="p-2 rounded-lg bg-slate-800 hover:bg-rose-950/60 text-slate-400 hover:text-rose-300 border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
                        <div className="md:col-span-8">
                          <input
                            id={`receipt-line-desc-${idx}`}
                            data-testid={`receipt-line-desc-${idx}`}
                            type="text"
                            maxLength={512}
                            placeholder="Line narration / service details (optional)"
                            value={row.description}
                            onChange={(e) =>
                              handleReceiptLineChange(idx, { description: e.target.value })
                            }
                            className="w-full bg-slate-800/80 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                        <div className="md:col-span-4">
                          <input
                            id={`receipt-line-ref-${idx}`}
                            data-testid={`receipt-line-ref-${idx}`}
                            type="text"
                            maxLength={128}
                            placeholder="Line reference (optional)"
                            value={row.referenceNumber}
                            onChange={(e) =>
                              handleReceiptLineChange(idx, { referenceNumber: e.target.value })
                            }
                            className="w-full bg-slate-800/80 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Invoice Allocations Section */}
            <div className="space-y-3 pt-3 border-t border-slate-800">
              <div className="flex items-center justify-between">
                <h5 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  Outstanding Invoices to Settle
                </h5>
              </div>

              {invoicesError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                    <span>{invoicesError}</span>
                  </div>
                  {selectedCustomerId && (
                    <button
                      type="button"
                      onClick={() => void fetchCustomerInvoices(selectedCustomerId)}
                      className="px-2.5 py-1 bg-rose-900/70 hover:bg-rose-800 text-rose-100 rounded-md text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Retry
                    </button>
                  )}
                </div>
              )}

              {isLoadingInvoices ? (
                <div className="p-4 text-center text-xs text-slate-400">Loading customer invoices...</div>
              ) : invoicesError ? null : customerInvoices.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-800/40 border border-slate-800 text-center text-xs text-slate-400">
                  {selectedCustomerId
                    ? 'No outstanding open invoices for this customer. Payment can still be recorded on account.'
                    : 'Please select a customer above to view unpaid invoices.'}
                </div>
              ) : (
                <div className="border border-slate-800 rounded-xl overflow-hidden">
                  <table className="w-full text-left text-xs text-slate-300">
                    <thead className="bg-slate-800/80 text-slate-400 uppercase text-[10px] font-semibold">
                      <tr>
                        <th className="py-2 px-3">Invoice #</th>
                        <th className="py-2 px-3">Date</th>
                        <th className="py-2 px-3 text-right">Total</th>
                        <th className="py-2 px-3 text-right">Balance Due</th>
                        <th className="py-2 px-3 text-right w-40">Amount to Settle</th>
                        <th className="py-2 px-2 text-center w-24">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800">
                      {customerInvoices.map((inv, idx) => (
                        <tr key={inv.invoiceId} className="hover:bg-slate-800/20">
                          <td className="py-2 px-3 font-mono font-medium text-indigo-300">
                            {inv.invoiceNumber}
                          </td>
                          <td className="py-2 px-3 text-slate-400">{inv.invoiceDate}</td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums">{formatMoney(inv.total, baseCurrency, { decimals: roundingPrecision })}</td>
                          <td className="py-2 px-3 text-right font-mono font-semibold text-amber-400 tabular-nums">
                            {formatMoney(inv.balanceDue, baseCurrency, { decimals: roundingPrecision })}
                          </td>
                          <td className="py-2 px-3 text-right">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max={parseFloat(inv.balanceDue)}
                              data-grid-row={idx}
                              data-grid-col={0}
                              value={inv.amountToAllocate}
                              onChange={(e) => handleAllocateAmountChange(idx, e.target.value)}
                              className="w-full bg-slate-800 border border-slate-700 rounded px-2.5 py-1 text-xs text-slate-200 font-mono text-right focus:outline-none focus:border-emerald-500"
                            />
                          </td>
                          <td className="py-2 px-2 text-center">
                            <button
                              type="button"
                              onClick={() => allocateInFull(idx)}
                              className="text-[10px] text-emerald-400 hover:text-emerald-300 px-2 py-0.5 rounded bg-emerald-950/60 border border-emerald-800 cursor-pointer"
                            >
                              Pay Full
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        }
        accountingPreview={receiptAccountingPreview}
        narrationArea={
          <div>
            <label htmlFor="receipt-notes-input" className="block text-xs font-medium text-slate-300 mb-1">
              Narration / Notes
            </label>
            <textarea
              id="receipt-notes-input"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Optional internal remarks or receipt narration"
              className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            />
          </div>
        }
        submitLabel="Record Payment & Post"
        submittingLabel="Recording & Posting..."
        isSubmitting={isSubmitting}
        canSubmit={canCreateReceipt}
      />

      {/* Reusable New Customer Modal (layered above New Receipt Voucher without form nesting) */}
      <InlineCustomerModal
        isOpen={isCreateModalOpen && isNewCustomerModalOpen}
        onClose={() => setIsNewCustomerModalOpen(false)}
        onCreated={(created) => {
          void handleCustomerCreated(created);
        }}
        onSelectExisting={handleSelectExistingCustomer}
        currentUser={currentUser}
        companyProfile={companyProfile}
        existingCustomers={customers}
      />

      {/* Void Receipt Modal */}
      {voidModalReceipt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2 text-rose-400">
                <Ban className="w-5 h-5" />
                <h3 className="text-base font-bold text-white">Void Receipt #{voidModalReceipt.receiptNumber}</h3>
              </div>
              <button
                onClick={() => setVoidModalReceipt(null)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs text-slate-300">
              Voiding a receipt is permanent. This action will restore outstanding balances on all settled invoices and automatically post a reversing General Journal entry.
            </p>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                Reason for Voiding <span className="text-rose-400">*</span>
              </label>
              <textarea
                rows={3}
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder="e.g. Bounced cheque, payment reversed by bank, or entered under incorrect customer"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-rose-500"
              />
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setVoidModalReceipt(null)}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleVoidConfirm}
                disabled={isVoiding}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold rounded-lg cursor-pointer disabled:opacity-50"
              >
                {isVoiding ? 'Voiding...' : 'Confirm Void'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Loading latest receipt details before opening print view */}
      {loadingPrintReceiptId && (
        <div
          data-testid="receipt-print-loading-overlay"
          className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center"
        >
          <LoadingSpinner message="Loading latest receipt details..." size="md" />
        </div>
      )}

      {/* View / Print Receipt Voucher Modal */}
      {selectedReceipt && isPrintModalOpen && !loadingPrintReceiptId && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center">
              <LoadingSpinner message="Loading receipt preview..." size="md" />
            </div>
          }
        >
          <PrintableDocumentView
            document={{ type: 'RECEIPT', data: selectedReceipt }}
            companyProfile={companyProfile}
            bankAccount={defaultBankAccount}
            currentUser={currentUser}
            onClose={() => {
              setSelectedReceipt(null);
              setIsPrintModalOpen(false);
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
