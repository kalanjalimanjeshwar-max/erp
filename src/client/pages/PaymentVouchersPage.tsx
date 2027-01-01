import React, { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import {
  CreditCard,
  Plus,
  Search,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  X,
  Eye,
  Printer,
  Edit3,
  ShieldCheck,
  Send,
  RotateCcw,
  Landmark,
  BookOpen,
  Info,
  ArrowRight,
  Lock,
  Undo2,
  Ban,
  Trash2,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import { previewStore } from '../services/previewStore.ts';
import { LoadingSpinner } from '../components/common/LoadingSpinner.tsx';
import {
  TallyVoucherEntryModal,
  TallyVoucherAccountingPreview,
  TallyVoucherPreviewLine,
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
import {
  AuthUser,
  CompanyBankAccountItem,
  CompanyProfile,
  ContraEligibleLedgerItem,
  PaymentMethod,
  PaymentVoucherCategory,
  PaymentVoucherEligibleLedgerItem,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
  PaymentVoucherLineInput,
  PaymentVoucherStatus,
} from '../../shared/types.ts';
import {
  PAYMENT_VOUCHER_CATEGORIES,
  PAYMENT_VOUCHER_CATEGORY_LABELS,
  PAYMENT_VOUCHER_STATUS_LABELS,
} from '../../shared/payment-classification.ts';
import { formatMoney as formatCurrencyAmount } from '../../shared/currency.ts';

interface PaymentVouchersPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  onViewJournal?: (voucherNumber: string) => void;
  onNavigateToCoa?: () => void;
  onNavigateToCompanySettings?: () => void;
}

const PAYMENT_METHODS: ReadonlyArray<{ value: PaymentMethod; label: string }> = [
  { value: 'BANK_TRANSFER', label: 'Bank Transfer / NEFT / Wire' },
  { value: 'CASH', label: 'Cash' },
  { value: 'CHEQUE', label: 'Cheque' },
  { value: 'CREDIT_CARD', label: 'Corporate Card' },
  { value: 'OTHER', label: 'Other' },
];

const STATUS_STYLES: Record<PaymentVoucherStatus, string> = {
  DRAFT: 'bg-slate-800 text-slate-200 border-slate-700',
  APPROVED: 'bg-amber-950/60 text-amber-300 border-amber-800/60',
  POSTED: 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60',
  REVERSED: 'bg-red-950/60 text-red-300 border-red-800/60',
  CANCELLED: 'bg-slate-900 text-slate-400 border-slate-700',
};

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `pv-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

interface PaymentDraftLine {
  id: string;
  ledgerId: string;
  amount: string;
  description: string;
  referenceNumber: string;
  advanceLedgerId: string;
}

function createEmptyPaymentDraftLine(seed?: number): PaymentDraftLine {
  return {
    id: `pv-line-${Date.now()}-${seed ?? Math.random().toString(36).slice(2, 8)}`,
    ledgerId: '',
    amount: '',
    description: '',
    referenceNumber: '',
    advanceLedgerId: '',
  };
}

export const PaymentVouchersPage: React.FC<PaymentVouchersPageProps> = ({
  currentUser,
  companyProfile,
  onViewJournal,
  onNavigateToCoa,
  onNavigateToCompanySettings,
}) => {
  const isPreview = Boolean(currentUser.isPreview);
  const baseCurrency = companyProfile?.currency || 'USD';
  const actorUserId = currentUser.userId || currentUser.id;

  const canCreate = useMemo(() => {
    if (currentUser.role === 'SUPER_ADMIN') return true;
    const perm = currentUser.effectivePermissions?.PAYMENT_VOUCHER?.CREATE;
    return perm !== undefined ? Boolean(perm) : currentUser.role === 'ADMIN';
  }, [currentUser]);

  const canEdit = useMemo(() => {
    if (currentUser.role === 'SUPER_ADMIN') return true;
    const perm = currentUser.effectivePermissions?.PAYMENT_VOUCHER?.EDIT;
    return perm !== undefined ? Boolean(perm) : currentUser.role === 'ADMIN';
  }, [currentUser]);

  const canApproveOrPost = useMemo(() => {
    if (currentUser.role === 'SUPER_ADMIN') return true;
    const perm = currentUser.effectivePermissions?.PAYMENT_VOUCHER?.APPROVE;
    return perm !== undefined ? Boolean(perm) : currentUser.role === 'ADMIN';
  }, [currentUser]);

  // List & filter state
  const [vouchers, setVouchers] = useState<PaymentVoucherItem[]>([]);
  const [bankAccounts, setBankAccounts] = useState<CompanyBankAccountItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<PaymentVoucherStatus | ''>('');
  const [categoryFilter, setCategoryFilter] = useState<PaymentVoucherCategory | ''>('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // Create / Edit modal state
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingVoucher, setEditingVoucher] = useState<PaymentVoucherItem | null>(null);
  const [voucherDate, setVoucherDate] = useState(getTodayDateString());
  const [category, setCategory] = useState<PaymentVoucherCategory>('SALARY_EMPLOYEE');
  const [payeeName, setPayeeName] = useState('');
  const [isMultiLineMode, setIsMultiLineMode] = useState(false);
  const [paymentLines, setPaymentLines] = useState<PaymentDraftLine[]>(() => [
    createEmptyPaymentDraftLine(1),
    createEmptyPaymentDraftLine(2),
  ]);
  const [paidToLedgerId, setPaidToLedgerId] = useState('');
  const [advanceLedgerId, setAdvanceLedgerId] = useState('');
  const [bankAccountId, setBankAccountId] = useState('');
  const [paymentFromLedgerId, setPaymentFromLedgerId] = useState('');
  const [amount, setAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('BANK_TRANSFER');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [narration, setNarration] = useState('');
  const [eligibleResponse, setEligibleResponse] =
    useState<PaymentVoucherEligibleLedgersResponse | null>(null);
  const [isLoadingEligible, setIsLoadingEligible] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formIdempotencyKey, setFormIdempotencyKey] = useState<string>('');
  const eligibleFetchSeqRef = useRef(0);

  // Detail, Print, Reverse, Return-to-Draft & Cancel modal state
  const [selectedVoucher, setSelectedVoucher] = useState<PaymentVoucherItem | null>(null);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [printingVoucher, setPrintingVoucher] = useState<PaymentVoucherItem | null>(null);
  const [loadingPrintVoucherId, setLoadingPrintVoucherId] = useState<string | null>(null);
  const printFetchSeqRef = useRef(0);
  useEffect(() => () => {
    printFetchSeqRef.current += 1;
    eligibleFetchSeqRef.current += 1;
  }, []);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [reverseTarget, setReverseTarget] = useState<PaymentVoucherItem | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseError, setReverseError] = useState<string | null>(null);
  const [lifecycleAction, setLifecycleAction] = useState<{
    type: 'RETURN_TO_DRAFT' | 'CANCEL';
    voucher: PaymentVoucherItem;
  } | null>(null);
  const [lifecycleReason, setLifecycleReason] = useState('');
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);

  const formatMoney = useCallback(
    (val: string | number | null | undefined, currency?: string) => {
      if (val === null || val === undefined || val === '') return '—';
      const num = typeof val === 'number' ? val : parseFloat(val);
      if (!Number.isFinite(num)) return '—';
      return formatCurrencyAmount(num, currency || baseCurrency);
    },
    [baseCurrency]
  );

  const formatSignedBalance = useCallback(
    (
      signedBalance: string | number | null | undefined,
      balanceType: 'DEBIT' | 'CREDIT' | 'ZERO' | null | undefined,
      currency?: string
    ) => {
      if (signedBalance === null || signedBalance === undefined || signedBalance === '') return '—';
      const num = typeof signedBalance === 'number' ? signedBalance : parseFloat(signedBalance);
      if (!Number.isFinite(num)) return '—';
      const absFormatted = formatCurrencyAmount(Math.abs(num), currency || baseCurrency);
      const resolvedType =
        balanceType || (Math.abs(num) < 0.00005 ? 'ZERO' : num > 0 ? 'CREDIT' : 'DEBIT');
      if (resolvedType === 'ZERO') return `${absFormatted} (Settled)`;
      return `${absFormatted} ${resolvedType === 'CREDIT' ? 'CR' : 'DR'}`;
    },
    [baseCurrency]
  );

  const fetchVouchersAndBanks = useCallback(async () => {
    if (isPreview) {
      const voucherList = previewStore.getPaymentVouchers({
        status: statusFilter || undefined,
        category: categoryFilter || undefined,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
        search: search.trim() || undefined,
      });
      const bankList = previewStore.getCompanyBankAccounts(true);
      setVouchers(voucherList);
      setBankAccounts(bankList);
      setErrorMessage(null);
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const [voucherList, bankList] = await Promise.all([
        api.getPaymentVouchers({
          status: statusFilter || undefined,
          category: categoryFilter || undefined,
          fromDate: fromDate || undefined,
          toDate: toDate || undefined,
          search: search.trim() || undefined,
        }),
        api.getCompanyBankAccounts(true).catch(() => [] as CompanyBankAccountItem[]),
      ]);
      setVouchers(voucherList);
      setBankAccounts(bankList);
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError ? err.message : 'Failed to load payment vouchers.'
      );
    } finally {
      setIsLoading(false);
    }
  }, [isPreview, statusFilter, categoryFilter, fromDate, toDate, search]);

  useEffect(() => {
    fetchVouchersAndBanks();
  }, [fetchVouchersAndBanks]);

  // Escape-key dismissal for Detail, Reverse, and Lifecycle modals
  useEffect(() => {
    if (!selectedVoucher && !reverseTarget && !lifecycleAction) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || actionBusyId !== null) return;
      if (lifecycleAction) {
        setLifecycleAction(null);
      } else if (reverseTarget) {
        setReverseTarget(null);
      } else if (selectedVoucher) {
        setSelectedVoucher(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedVoucher, reverseTarget, lifecycleAction, actionBusyId]);

  const loadEligibleLedgers = useCallback(
    async (targetCategory: PaymentVoucherCategory) => {
      const seq = ++eligibleFetchSeqRef.current;
      if (isPreview) {
        const previewData = previewStore.getPaymentVoucherEligibleLedgers(targetCategory);
        if (eligibleFetchSeqRef.current === seq) {
          setEligibleResponse(previewData);
          setIsLoadingEligible(false);
        }
        return previewData;
      }
      setIsLoadingEligible(true);
      setFormError(null);
      try {
        const data = await api.getPaymentVoucherEligibleLedgers(targetCategory);
        if (eligibleFetchSeqRef.current !== seq) return null;
        setEligibleResponse(data);
        return data;
      } catch (err: unknown) {
        if (eligibleFetchSeqRef.current !== seq) return null;
        setEligibleResponse({ category: targetCategory, ledgers: [], advanceLedgers: [] });
        setFormError(
          err instanceof ApiError ? err.message : 'Failed to load eligible ledgers for category.'
        );
        return null;
      } finally {
        if (eligibleFetchSeqRef.current === seq) {
          setIsLoadingEligible(false);
        }
      }
    },
    [isPreview]
  );

  useEffect(() => {
    if (!isFormOpen) return;
    loadEligibleLedgers(category);
  }, [isFormOpen, category, loadEligibleLedgers]);

  const selectedLedger: PaymentVoucherEligibleLedgerItem | null = useMemo(() => {
    if (!eligibleResponse || !paidToLedgerId) return null;
    return eligibleResponse.ledgers.find((l) => l.id === paidToLedgerId) || null;
  }, [eligibleResponse, paidToLedgerId]);

  const isCashPaymentMethod = paymentMethod === 'CASH';
  const isBankOnlyPaymentMethod =
    paymentMethod === 'BANK_TRANSFER' ||
    paymentMethod === 'CHEQUE' ||
    paymentMethod === 'CREDIT_CARD';

  // Merge active company bank accounts from Payment Voucher eligible-ledgers response (PAYMENT_VOUCHER:VIEW)
  // and Company Bank Accounts endpoint (fallback/legacy mocks), deduplicated by ID.
  const mergedBankAccounts = useMemo<CompanyBankAccountItem[]>(() => {
    const byId = new Map<string, CompanyBankAccountItem>();
    for (const acc of eligibleResponse?.bankAccounts || []) {
      if (acc?.id && acc.isActive && !byId.has(acc.id)) {
        byId.set(acc.id, acc);
      }
    }
    for (const acc of bankAccounts) {
      if (acc?.id && acc.isActive && !byId.has(acc.id)) {
        byId.set(acc.id, acc);
      }
    }
    return Array.from(byId.values());
  }, [eligibleResponse?.bankAccounts, bankAccounts]);

  // Deduplicated eligible active Cash ledgers (Default Cash Ledger "Cash" sorted first)
  const eligibleCashLedgers = useMemo<ContraEligibleLedgerItem[]>(() => {
    const byId = new Map<string, ContraEligibleLedgerItem>();
    for (const ledger of eligibleResponse?.cashLedgers || []) {
      if (ledger?.id && !byId.has(ledger.id)) {
        byId.set(ledger.id, ledger);
      }
    }
    if (byId.size === 0 && Array.isArray(eligibleResponse?.paymentSources)) {
      for (const src of eligibleResponse.paymentSources) {
        if (src.sourceType === 'CASH' && src.ledgerId && !byId.has(src.ledgerId)) {
          byId.set(src.ledgerId, {
            id: src.ledgerId,
            code: src.ledgerCode ?? null,
            name: src.ledgerName,
            groupId: '',
            groupName: src.groupName || 'Assets',
            rootType: 'ASSET',
            category: 'CASH',
            isDefaultCash: Boolean(src.isDefaultCash),
          });
        }
      }
    }
    return Array.from(byId.values()).sort((a, b) =>
      a.isDefaultCash && !b.isDefaultCash ? -1 : !a.isDefaultCash && b.isDefaultCash ? 1 : 0
    );
  }, [eligibleResponse?.cashLedgers, eligibleResponse?.paymentSources]);

  const defaultCashLedgerId = useMemo<string>(() => {
    if (
      eligibleResponse?.defaultCashLedgerId &&
      eligibleCashLedgers.some((c) => c.id === eligibleResponse.defaultCashLedgerId)
    ) {
      return eligibleResponse.defaultCashLedgerId;
    }
    return (
      eligibleCashLedgers.find((c) => c.isDefaultCash)?.id ||
      eligibleCashLedgers[0]?.id ||
      ''
    );
  }, [eligibleResponse?.defaultCashLedgerId, eligibleCashLedgers]);

  const selectedBankAccount: CompanyBankAccountItem | null = useMemo(() => {
    if (!bankAccountId) return null;
    return mergedBankAccounts.find((b) => b.id === bankAccountId) || null;
  }, [mergedBankAccounts, bankAccountId]);

  const selectedCashLedger: ContraEligibleLedgerItem | null = useMemo(() => {
    if (bankAccountId || !paymentFromLedgerId) return null;
    return eligibleCashLedgers.find((c) => c.id === paymentFromLedgerId) || null;
  }, [bankAccountId, paymentFromLedgerId, eligibleCashLedgers]);

  // Auto-select company Default Cash Ledger ("Cash") whenever Cash mode is active and no valid Cash ledger is selected yet
  useEffect(() => {
    if (!isFormOpen) return;
    if (isCashPaymentMethod) {
      if (bankAccountId) {
        setBankAccountId('');
      }
      const hasValidCashSelection =
        Boolean(paymentFromLedgerId) &&
        eligibleCashLedgers.some((c) => c.id === paymentFromLedgerId);
      const isPreservingEditingCash =
        Boolean(editingVoucher) &&
        !editingVoucher?.bankAccountId &&
        Boolean(paymentFromLedgerId) &&
        paymentFromLedgerId === editingVoucher?.paymentFromLedgerId;
      if (!hasValidCashSelection && !isPreservingEditingCash && defaultCashLedgerId) {
        setPaymentFromLedgerId(defaultCashLedgerId);
      }
    } else if (isBankOnlyPaymentMethod) {
      if (paymentFromLedgerId && !bankAccountId) {
        setPaymentFromLedgerId('');
      }
      if (!bankAccountId && !editingVoucher && mergedBankAccounts.length > 0) {
        const defaultMapped =
          mergedBankAccounts.find((b) => b.isDefault && b.ledgerId) ||
          mergedBankAccounts.find((b) => Boolean(b.ledgerId));
        if (defaultMapped) {
          setBankAccountId(defaultMapped.id);
        }
      }
    }
  }, [
    isFormOpen,
    isCashPaymentMethod,
    isBankOnlyPaymentMethod,
    bankAccountId,
    paymentFromLedgerId,
    eligibleCashLedgers,
    defaultCashLedgerId,
    mergedBankAccounts,
    editingVoucher,
  ]);

  const paidToComboboxOptions = useMemo<VoucherComboboxOption[]>(() => {
    return (eligibleResponse?.ledgers || []).map((l) => {
      const balanceBadge = l.allowsContinuousDebit
        ? formatSignedBalance(
            l.netPayableBalance ?? l.outstandingBalance,
            l.currentBalanceType,
            l.currency
          )
        : l.supportsOutstandingBalance
        ? formatMoney(l.outstandingBalance, l.currency)
        : 'Direct / N/A';

      return {
        id: l.id,
        label: l.name,
        code: l.code || null,
        group: l.groupName,
        sublabel: l.rootType,
        badge: balanceBadge,
        badgeTone: l.supportsOutstandingBalance || l.allowsContinuousDebit ? 'positive' : 'default',
        keywords: `${l.groupName} ${l.rootType} ${l.code || ''} ${balanceBadge}`,
      };
    });
  }, [eligibleResponse, formatMoney, formatSignedBalance]);

  const advanceComboboxOptions = useMemo<VoucherComboboxOption[]>(() => {
    return (eligibleResponse?.advanceLedgers || []).map((al) => ({
      id: al.id,
      label: al.name,
      code: al.code || null,
      group: al.groupName,
      sublabel: al.paymentClassification || 'Advance / On Account',
      keywords: `${al.groupName} ${al.paymentClassification || ''} ${al.code || ''}`,
    }));
  }, [eligibleResponse]);

  const paymentSourceComboboxOptions = useMemo<VoucherComboboxOption[]>(() => {
    const items: VoucherComboboxOption[] = [];
    const seenIds = new Set<string>();

    const pushCashOptions = () => {
      if (
        editingVoucher &&
        !editingVoucher.bankAccountId &&
        editingVoucher.paymentFromLedgerId &&
        !eligibleCashLedgers.some((c) => c.id === editingVoucher.paymentFromLedgerId) &&
        !seenIds.has(editingVoucher.paymentFromLedgerId)
      ) {
        seenIds.add(editingVoucher.paymentFromLedgerId);
        items.push({
          id: editingVoucher.paymentFromLedgerId,
          label: `${editingVoucher.paymentFromLedgerName} (INACTIVE — Select an active Cash ledger)`,
          code: editingVoucher.paymentFromLedgerCode || null,
          group: 'Inactive Cash Ledger',
          badge: 'INACTIVE',
          badgeTone: 'danger',
          keywords: `inactive cash ${editingVoucher.paymentFromLedgerName}`,
        });
      }
      for (const cash of eligibleCashLedgers) {
        if (seenIds.has(cash.id)) continue;
        seenIds.add(cash.id);
        items.push({
          id: cash.id,
          label: cash.name,
          code: cash.code || null,
          group: cash.groupName || 'Cash in Hand',
          sublabel: cash.isDefaultCash ? 'Default Company Cash Ledger' : 'Cash Asset Ledger',
          badge: cash.isDefaultCash ? 'DEFAULT CASH' : 'CASH',
          badgeTone: 'positive',
          keywords: `cash ${cash.name} ${cash.code || ''} ${cash.groupName || ''} ${
            cash.isDefaultCash ? 'default' : ''
          }`,
        });
      }
    };

    const pushBankOptions = () => {
      if (
        editingVoucher &&
        editingVoucher.bankAccountId &&
        !mergedBankAccounts.some((acc) => acc.id === editingVoucher.bankAccountId) &&
        !seenIds.has(editingVoucher.bankAccountId)
      ) {
        seenIds.add(editingVoucher.bankAccountId);
        items.push({
          id: editingVoucher.bankAccountId,
          label: `${editingVoucher.bankAccountName} (INACTIVE — Select an active bank account)`,
          group: 'Inactive Bank Account',
          badge: 'INACTIVE',
          badgeTone: 'danger',
          keywords: `inactive ${editingVoucher.bankAccountName}`,
        });
      }
      for (const acc of mergedBankAccounts) {
        if (seenIds.has(acc.id)) continue;
        seenIds.add(acc.id);
        items.push({
          id: acc.id,
          label: `${acc.bankName} (${acc.accountNumber})`,
          code: acc.ledgerCode || null,
          group: acc.ledgerId
            ? `GL: ${acc.ledgerCode ? `[${acc.ledgerCode}] ` : ''}${acc.ledgerName}`
            : 'UNMAPPED GL (Blocked)',
          badge: acc.ledgerId ? 'MAPPED' : 'UNMAPPED',
          badgeTone: acc.ledgerId ? 'positive' : 'danger',
          keywords: `bank ${acc.bankName} ${acc.accountNumber} ${acc.ledgerName || ''} ${
            acc.ledgerCode || ''
          } ${acc.ledgerId ? 'mapped' : 'unmapped'}`,
        });
      }
    };

    if (isCashPaymentMethod) {
      pushCashOptions();
    } else if (isBankOnlyPaymentMethod) {
      pushBankOptions();
    } else {
      // OTHER: allow both eligible Cash ledgers and active company Bank accounts
      pushCashOptions();
      pushBankOptions();
    }

    return items;
  }, [
    isCashPaymentMethod,
    isBankOnlyPaymentMethod,
    eligibleCashLedgers,
    mergedBankAccounts,
    editingVoucher,
  ]);

  const parsedAmount = useMemo(() => {
    const num = parseFloat(amount);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }, [amount]);

  const isContinuousEmployeeLedger = Boolean(selectedLedger?.allowsContinuousDebit);
  const isSalaryPooledLedger = Boolean(
    category === 'SALARY_EMPLOYEE' && selectedLedger && !selectedLedger.allowsContinuousDebit
  );

  const excessBreakdown = useMemo(() => {
    if (
      !selectedLedger ||
      !selectedLedger.supportsOutstandingBalance ||
      isContinuousEmployeeLedger ||
      category === 'SALARY_EMPLOYEE'
    ) {
      const outstanding = parseFloat(selectedLedger?.outstandingBalance || '0') || 0;
      return { isExcess: false, outstanding, settlement: parsedAmount, excess: 0 };
    }
    const outstanding = parseFloat(selectedLedger.outstandingBalance || '0') || 0;
    if (parsedAmount > outstanding) {
      const excess = Number((parsedAmount - outstanding).toFixed(4));
      return {
        isExcess: excess > 0,
        outstanding,
        settlement: outstanding,
        excess,
      };
    }
    return { isExcess: false, outstanding, settlement: parsedAmount, excess: 0 };
  }, [selectedLedger, parsedAmount, isContinuousEmployeeLedger, category]);

  const pooledSalaryOverpay = useMemo(() => {
    if (!isSalaryPooledLedger || !selectedLedger) return null;
    const outstanding = parseFloat(selectedLedger.outstandingBalance || '0') || 0;
    if (parsedAmount > outstanding) {
      return {
        outstanding,
        excess: Number((parsedAmount - outstanding).toFixed(4)),
      };
    }
    return null;
  }, [isSalaryPooledLedger, selectedLedger, parsedAmount]);

  const continuousEmployeePreview = useMemo(() => {
    if (!isContinuousEmployeeLedger || !selectedLedger) return null;
    const rawSigned =
      selectedLedger.netPayableBalance !== null && selectedLedger.netPayableBalance !== undefined
        ? parseFloat(selectedLedger.netPayableBalance)
        : parseFloat(selectedLedger.outstandingBalance || '0');
    const currentSigned = Number.isFinite(rawSigned) ? rawSigned : 0;
    const projectedSigned = Number((currentSigned - parsedAmount).toFixed(4));
    const currentType: 'DEBIT' | 'CREDIT' | 'ZERO' =
      selectedLedger.currentBalanceType ||
      (Math.abs(currentSigned) < 0.00005 ? 'ZERO' : currentSigned > 0 ? 'CREDIT' : 'DEBIT');
    const projectedType: 'DEBIT' | 'CREDIT' | 'ZERO' =
      Math.abs(projectedSigned) < 0.00005 ? 'ZERO' : projectedSigned > 0 ? 'CREDIT' : 'DEBIT';
    return {
      currentSigned,
      currentType,
      projectedSigned,
      projectedType,
      createsOrIncreasesDebit: parsedAmount > 0 && projectedSigned < -0.00005,
    };
  }, [isContinuousEmployeeLedger, selectedLedger, parsedAmount]);

  const selectedAdvanceLedger = useMemo(() => {
    if (!eligibleResponse || !advanceLedgerId) return null;
    return eligibleResponse.advanceLedgers.find((al) => al.id === advanceLedgerId) || null;
  }, [eligibleResponse, advanceLedgerId]);

  const multiLineAnalysis = useMemo(() => {
    const ledgerMap = new Map<string, PaymentVoucherEligibleLedgerItem>(
      (eligibleResponse?.ledgers || []).map((l) => [l.id, l])
    );
    const advanceMap = new Map(
      (eligibleResponse?.advanceLedgers || []).map((al) => [al.id, al])
    );
    const remainingPayableByLedger = new Map<string, number>();

    let totalAmount = 0;
    let totalSettlement = 0;
    let totalExcess = 0;
    let hasAnyPooledOverpay = false;
    let hasAnyExcess = false;

    const rows = paymentLines.map((row) => {
      const num = parseFloat(row.amount);
      const rowAmount = Number.isFinite(num) && num > 0 ? Number(num.toFixed(4)) : 0;
      totalAmount = Number((totalAmount + rowAmount).toFixed(4));

      const ledger = row.ledgerId ? ledgerMap.get(row.ledgerId) || null : null;
      const advanceLedger = row.advanceLedgerId ? advanceMap.get(row.advanceLedgerId) || null : null;
      const isContinuousEmployee = Boolean(ledger?.allowsContinuousDebit);
      const isSalaryPooled = Boolean(
        category === 'SALARY_EMPLOYEE' && ledger && !ledger.allowsContinuousDebit
      );

      let remainingBefore = 0;
      let settlement = rowAmount;
      let excess = 0;
      let isExcess = false;
      let pooledOverpay: { outstanding: number; excess: number } | null = null;

      if (ledger && ledger.supportsOutstandingBalance && !isContinuousEmployee) {
        if (!remainingPayableByLedger.has(ledger.id)) {
          const initial = parseFloat(ledger.outstandingBalance || '0');
          remainingPayableByLedger.set(
            ledger.id,
            Number.isFinite(initial) && initial > 0 ? Number(initial.toFixed(4)) : 0
          );
        }
        remainingBefore = remainingPayableByLedger.get(ledger.id) ?? 0;

        if (isSalaryPooled) {
          if (rowAmount > remainingBefore) {
            pooledOverpay = {
              outstanding: remainingBefore,
              excess: Number((rowAmount - remainingBefore).toFixed(4)),
            };
            hasAnyPooledOverpay = true;
          }
          remainingPayableByLedger.set(
            ledger.id,
            Number(Math.max(0, remainingBefore - rowAmount).toFixed(4))
          );
        } else if (category !== 'SALARY_EMPLOYEE') {
          settlement = Number(Math.min(rowAmount, remainingBefore).toFixed(4));
          excess = Number(Math.max(0, rowAmount - settlement).toFixed(4));
          isExcess = excess > 0;
          if (isExcess) hasAnyExcess = true;
          remainingPayableByLedger.set(
            ledger.id,
            Number(Math.max(0, remainingBefore - settlement).toFixed(4))
          );
        }
      }

      totalSettlement = Number((totalSettlement + settlement).toFixed(4));
      totalExcess = Number((totalExcess + excess).toFixed(4));

      return {
        row,
        rowAmount,
        ledger,
        advanceLedger,
        isContinuousEmployee,
        isSalaryPooled,
        remainingBefore,
        settlement,
        excess,
        isExcess,
        pooledOverpay,
      };
    });

    return {
      rows,
      totalAmount,
      totalSettlement,
      totalExcess,
      hasAnyPooledOverpay,
      hasAnyExcess,
    };
  }, [paymentLines, eligibleResponse, category]);

  const paymentAccountingPreview: TallyVoucherAccountingPreview = useMemo(() => {
    const bankCreditLabel = selectedCashLedger
      ? `${selectedCashLedger.code ? `[${selectedCashLedger.code}] ` : ''}${selectedCashLedger.name}`
      : selectedBankAccount?.ledgerId
      ? `${selectedBankAccount.ledgerCode ? `[${selectedBankAccount.ledgerCode}] ` : ''}${selectedBankAccount.ledgerName}`
      : selectedBankAccount
      ? `${selectedBankAccount.bankName} — Unmapped GL`
      : isCashPaymentMethod
      ? 'Payment From Cash Ledger (select cash ledger)'
      : 'Payment From Bank GL (select bank account)';
    const bankCreditDetail = selectedCashLedger
      ? selectedCashLedger.isDefaultCash
        ? 'Default Cash Ledger'
        : `${selectedCashLedger.groupName || 'Cash in Hand'} (Cash Ledger)`
      : selectedBankAccount
      ? `${selectedBankAccount.bankName} (${selectedBankAccount.accountNumber})`
      : isCashPaymentMethod
      ? 'Active Cash Asset Ledger'
      : 'Mapped Bank / Cash Credit GL';

    if (isMultiLineMode) {
      const firstCurrency =
        multiLineAnalysis.rows.find((r) => r.ledger?.currency)?.ledger?.currency || baseCurrency;
      const formattedTotal = formatMoney(multiLineAnalysis.totalAmount, firstCurrency);
      const lines: TallyVoucherPreviewLine[] = [];

      multiLineAnalysis.rows.forEach((r, idx) => {
        const ledgerLabel = r.ledger
          ? `${r.ledger.code ? `[${r.ledger.code}] ` : ''}${r.ledger.name}`
          : `Line ${idx + 1} Ledger (select below)`;
        const lineNote = r.row.description.trim() || PAYMENT_VOUCHER_CATEGORY_LABELS[category];

        if (r.isExcess) {
          if (r.settlement > 0) {
            lines.push({
              id: `pv-multi-dr-settle-${idx}`,
              side: 'DR',
              accountLabel: ledgerLabel,
              detail: `Line ${idx + 1} Payable Settlement`,
              formattedAmount: formatMoney(r.settlement, r.ledger?.currency || firstCurrency),
            });
          }
          const advLabel = r.advanceLedger
            ? `${r.advanceLedger.code ? `[${r.advanceLedger.code}] ` : ''}${r.advanceLedger.name}`
            : `Line ${idx + 1} Advance Ledger (select below)`;
          lines.push({
            id: `pv-multi-dr-adv-${idx}`,
            side: 'DR',
            accountLabel: advLabel,
            detail: `Line ${idx + 1} Excess as Advance / On Account`,
            formattedAmount: formatMoney(r.excess, r.ledger?.currency || firstCurrency),
            tone: 'advance',
          });
        } else {
          lines.push({
            id: `pv-multi-dr-${idx}`,
            side: 'DR',
            accountLabel: ledgerLabel,
            detail: r.isContinuousEmployee
              ? `Line ${idx + 1} Direct Debit to Employee Main Ledger`
              : `Line ${idx + 1}: ${lineNote}`,
            formattedAmount: formatMoney(r.rowAmount, r.ledger?.currency || firstCurrency),
          });
        }
      });

      lines.push({
        id: 'pv-multi-credit-bank',
        side: 'CR',
        accountLabel: bankCreditLabel,
        detail: bankCreditDetail,
        formattedAmount: formattedTotal,
        tone: 'credit',
      });

      return {
        heading: 'Live Double-Entry Preview (Informational)',
        postingNote: 'Draft only — posts upon Four-Eyes Approval & Posting',
        lines,
        totalDebitFormatted: formattedTotal,
        totalCreditFormatted: formattedTotal,
        metrics: multiLineAnalysis.hasAnyExcess
          ? [
              {
                label: 'Allocation Lines',
                value: `${paymentLines.length} lines`,
              },
              {
                label: 'Total Advance Split (Dr)',
                value: formatMoney(multiLineAnalysis.totalExcess, firstCurrency),
                tone: 'warning',
              },
            ]
          : [
              {
                label: 'Allocation Lines',
                value: `${paymentLines.length} lines`,
              },
            ],
        disclaimer:
          'Informational preview only. Saving creates or updates a Draft Multi-Ledger Payment Voucher; authoritative Journal Lines are posted by the backend upon Four-Eyes Approval & Posting.',
      };
    }

    const previewCurrency = selectedLedger?.currency || baseCurrency;
    const formattedTotal = formatMoney(parsedAmount, previewCurrency);
    const paidToLabel = selectedLedger
      ? `${selectedLedger.code ? `[${selectedLedger.code}] ` : ''}${selectedLedger.name}`
      : 'Paid To Ledger (select below)';
    const advanceLabel = selectedAdvanceLedger
      ? `${selectedAdvanceLedger.code ? `[${selectedAdvanceLedger.code}] ` : ''}${selectedAdvanceLedger.name}`
      : 'Advance / On Account Asset Ledger (select below)';

    const lines: TallyVoucherPreviewLine[] = [];

    if (excessBreakdown.isExcess) {
      if (excessBreakdown.settlement > 0) {
        lines.push({
          id: 'pv-debit-settlement',
          side: 'DR',
          accountLabel: paidToLabel,
          detail: 'Payable Settlement',
          formattedAmount: formatMoney(excessBreakdown.settlement, previewCurrency),
        });
      }
      lines.push({
        id: 'pv-debit-advance',
        side: 'DR',
        accountLabel: advanceLabel,
        detail: 'Excess as Advance / On Account',
        formattedAmount: formatMoney(excessBreakdown.excess, previewCurrency),
        tone: 'advance',
      });
    } else {
      lines.push({
        id: 'pv-debit-primary',
        side: 'DR',
        accountLabel: paidToLabel,
        detail: isContinuousEmployeeLedger
          ? 'Direct Debit to Employee Main Ledger (Single Account)'
          : PAYMENT_VOUCHER_CATEGORY_LABELS[category],
        formattedAmount: formattedTotal,
      });
    }

    lines.push({
      id: 'pv-credit-bank',
      side: 'CR',
      accountLabel: bankCreditLabel,
      detail: bankCreditDetail,
      formattedAmount: formattedTotal,
      tone: 'credit',
    });

    return {
      heading: 'Live Double-Entry Preview (Informational)',
      postingNote: 'Draft only — posts upon Four-Eyes Approval & Posting',
      lines,
      totalDebitFormatted: formattedTotal,
      totalCreditFormatted: formattedTotal,
      metrics: excessBreakdown.isExcess
        ? [
            {
              label: 'Payable Settlement (Dr)',
              value: formatMoney(excessBreakdown.settlement, previewCurrency),
              tone: 'positive',
            },
            {
              label: 'Advance / On Account (Dr)',
              value: formatMoney(excessBreakdown.excess, previewCurrency),
              tone: 'warning',
            },
          ]
        : undefined,
      disclaimer:
        'Informational preview only. Saving creates or updates a Draft Payment Voucher; authoritative Journal Lines are posted by the backend upon Four-Eyes Approval & Posting.',
    };
  }, [
    isMultiLineMode,
    multiLineAnalysis,
    paymentLines.length,
    selectedLedger,
    selectedAdvanceLedger,
    selectedBankAccount,
    selectedCashLedger,
    isCashPaymentMethod,
    baseCurrency,
    formatMoney,
    parsedAmount,
    excessBreakdown,
    isContinuousEmployeeLedger,
    category,
  ]);

  const isSelectedBankUnmapped = Boolean(selectedBankAccount && !selectedBankAccount.ledgerId);
  const isEditingInactiveBank = Boolean(
    editingVoucher &&
      editingVoucher.bankAccountId &&
      bankAccountId &&
      bankAccountId === editingVoucher.bankAccountId &&
      !selectedBankAccount
  );
  const isEditingInactiveCash = Boolean(
    editingVoucher &&
      !editingVoucher.bankAccountId &&
      !bankAccountId &&
      paymentFromLedgerId &&
      paymentFromLedgerId === editingVoucher.paymentFromLedgerId &&
      eligibleResponse !== null &&
      !selectedCashLedger
  );

  const handlePaymentMethodChange = (nextMethod: PaymentMethod) => {
    setPaymentMethod(nextMethod);
    setFormError(null);
    if (nextMethod === 'CASH') {
      setBankAccountId('');
      const hasValidCash =
        Boolean(paymentFromLedgerId) &&
        eligibleCashLedgers.some((c) => c.id === paymentFromLedgerId);
      setPaymentFromLedgerId(hasValidCash ? paymentFromLedgerId : defaultCashLedgerId);
    } else if (
      nextMethod === 'BANK_TRANSFER' ||
      nextMethod === 'CHEQUE' ||
      nextMethod === 'CREDIT_CARD'
    ) {
      setPaymentFromLedgerId('');
      const hasValidBank =
        Boolean(bankAccountId) && mergedBankAccounts.some((b) => b.id === bankAccountId);
      if (!hasValidBank) {
        const defaultMappedBank =
          mergedBankAccounts.find((b) => b.isDefault && b.ledgerId) ||
          mergedBankAccounts.find((b) => Boolean(b.ledgerId)) ||
          mergedBankAccounts[0];
        setBankAccountId(defaultMappedBank?.id || '');
      }
    } else {
      // OTHER: keep valid Cash or Bank selection; default if empty
      const hasValidBank =
        Boolean(bankAccountId) && mergedBankAccounts.some((b) => b.id === bankAccountId);
      const hasValidCash =
        Boolean(paymentFromLedgerId) &&
        eligibleCashLedgers.some((c) => c.id === paymentFromLedgerId);
      if (!hasValidBank && !hasValidCash) {
        const defaultMappedBank =
          mergedBankAccounts.find((b) => b.isDefault && b.ledgerId) ||
          mergedBankAccounts.find((b) => Boolean(b.ledgerId));
        if (defaultMappedBank) {
          setBankAccountId(defaultMappedBank.id);
          setPaymentFromLedgerId('');
        } else if (defaultCashLedgerId) {
          setBankAccountId('');
          setPaymentFromLedgerId(defaultCashLedgerId);
        }
      }
    }
  };

  const handlePaymentSourceSelect = (nextId: string) => {
    setFormError(null);
    if (!nextId) {
      setBankAccountId('');
      setPaymentFromLedgerId('');
      return;
    }
    const isCashOption =
      eligibleCashLedgers.some((c) => c.id === nextId) ||
      (editingVoucher &&
        !editingVoucher.bankAccountId &&
        editingVoucher.paymentFromLedgerId === nextId);
    if (isCashOption) {
      setBankAccountId('');
      setPaymentFromLedgerId(nextId);
    } else {
      setBankAccountId(nextId);
      setPaymentFromLedgerId('');
    }
  };

  const openCreateModal = () => {
    setEditingVoucher(null);
    setVoucherDate(getTodayDateString());
    setCategory('SALARY_EMPLOYEE');
    setPayeeName('');
    setIsMultiLineMode(false);
    setPaymentLines([createEmptyPaymentDraftLine(1), createEmptyPaymentDraftLine(2)]);
    setPaidToLedgerId('');
    setAdvanceLedgerId('');
    const defaultMappedBank =
      mergedBankAccounts.find((b) => b.isDefault && b.ledgerId) ||
      mergedBankAccounts.find((b) => Boolean(b.ledgerId)) ||
      mergedBankAccounts[0];
    setBankAccountId(defaultMappedBank?.id || '');
    setPaymentFromLedgerId('');
    setAmount('');
    setPaymentMethod('BANK_TRANSFER');
    setReferenceNumber('');
    setNarration('');
    setFormIdempotencyKey(generateIdempotencyKey());
    setFormError(null);
    setIsFormOpen(true);
  };

  const openEditModal = (voucher: PaymentVoucherItem) => {
    setEditingVoucher(voucher);
    setVoucherDate(voucher.voucherDate);
    setCategory(voucher.category);
    setPayeeName(voucher.payeeName || '');
    setPaidToLedgerId(voucher.paidToLedgerId || '');
    setAdvanceLedgerId(voucher.advanceLedgerId || '');
    if (voucher.bankAccountId) {
      setBankAccountId(voucher.bankAccountId);
      setPaymentFromLedgerId('');
    } else {
      setBankAccountId('');
      setPaymentFromLedgerId(voucher.paymentFromLedgerId || '');
    }
    setAmount(voucher.amount ?? '');
    setPaymentMethod(voucher.paymentMethod);
    setReferenceNumber(voucher.referenceNumber || '');
    setNarration(voucher.narration);

    const voucherLines = voucher.lines || [];
    if (voucherLines.length > 1) {
      setIsMultiLineMode(true);
      setPaymentLines(
        voucherLines.map((line, idx) => ({
          id: line.id || `pv-edit-${idx}`,
          ledgerId: line.ledgerId,
          amount: line.amount,
          description: line.description || '',
          referenceNumber: line.referenceNumber || '',
          advanceLedgerId: line.advanceLedgerId || '',
        }))
      );
    } else {
      setIsMultiLineMode(false);
      setPaymentLines([createEmptyPaymentDraftLine(1), createEmptyPaymentDraftLine(2)]);
    }

    setFormError(null);
    setIsFormOpen(true);
  };

  const handleCategoryChange = (nextCategory: PaymentVoucherCategory) => {
    setCategory(nextCategory);
    setPaidToLedgerId('');
    setAdvanceLedgerId('');
    setPaymentLines((prev) =>
      prev.map((line) => ({
        ...line,
        ledgerId: '',
        advanceLedgerId: '',
      }))
    );
    setFormError(null);
  };

  const handleSwitchToMultiLine = () => {
    if (isMultiLineMode) return;
    setIsMultiLineMode(true);
    setFormError(null);
    setPaymentLines((prev) => {
      const hasExistingLineData = prev.some((l) => l.ledgerId || l.amount);
      if (hasExistingLineData) return prev;
      return [
        {
          ...createEmptyPaymentDraftLine(1),
          ledgerId: paidToLedgerId,
          amount: amount,
          advanceLedgerId: advanceLedgerId,
        },
        createEmptyPaymentDraftLine(2),
      ];
    });
  };

  const handleSwitchToSingleLine = () => {
    if (!isMultiLineMode) return;
    setIsMultiLineMode(false);
    setFormError(null);
    const first = paymentLines[0];
    if (first?.ledgerId && !paidToLedgerId) {
      setPaidToLedgerId(first.ledgerId);
      if (first.amount) setAmount(first.amount);
      if (first.advanceLedgerId) setAdvanceLedgerId(first.advanceLedgerId);
    }
  };

  const handleAddPaymentLine = () => {
    setPaymentLines((prev) => [...prev, createEmptyPaymentDraftLine(prev.length + 1)]);
  };

  const handleRemovePaymentLine = (lineId: string) => {
    setPaymentLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.id !== lineId)));
  };

  const handleUpdatePaymentLine = (lineId: string, patch: Partial<PaymentDraftLine>) => {
    setPaymentLines((prev) =>
      prev.map((line) => (line.id === lineId ? { ...line, ...patch } : line))
    );
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (isCashPaymentMethod) {
      if (!paymentFromLedgerId) {
        setFormError('Please select an active Cash ledger for Cash payments.');
        return;
      }
      if (isEditingInactiveCash) {
        setFormError(
          `The Cash ledger saved on this draft ("${editingVoucher?.paymentFromLedgerName || 'Unknown'}") is currently inactive. Select an active Cash ledger before saving.`
        );
        return;
      }
    } else if (isBankOnlyPaymentMethod) {
      if (!bankAccountId) {
        setFormError(
          'Please select an active mapped Company Bank Account for Bank Transfer / Cheque / Card payments.'
        );
        return;
      }
      if (isEditingInactiveBank) {
        setFormError(
          `The bank account saved on this draft ("${editingVoucher?.bankAccountName || 'Unknown'}") is currently inactive. Select an active mapped bank account before saving.`
        );
        return;
      }
      if (isSelectedBankUnmapped) {
        setFormError(
          'Selected bank account is not mapped to an active General Ledger account. Map it in Company Settings before creating a Payment Voucher.'
        );
        return;
      }
    } else {
      if (!bankAccountId && !paymentFromLedgerId) {
        setFormError('Please select a Payment From Bank/Cash account.');
        return;
      }
      if (isEditingInactiveBank) {
        setFormError(
          `The bank account saved on this draft ("${editingVoucher?.bankAccountName || 'Unknown'}") is currently inactive. Select an active mapped bank/cash account before saving.`
        );
        return;
      }
      if (isEditingInactiveCash) {
        setFormError(
          `The Cash ledger saved on this draft ("${editingVoucher?.paymentFromLedgerName || 'Unknown'}") is currently inactive. Select an active Cash ledger before saving.`
        );
        return;
      }
      if (isSelectedBankUnmapped) {
        setFormError(
          'Selected bank/cash account is not mapped to an active General Ledger account. Map it in Company Settings before creating a Payment Voucher.'
        );
        return;
      }
    }

    const paymentSourcePayload = bankAccountId
      ? { bankAccountId }
      : { bankAccountId: null as null, paymentFromLedgerId };

    if (!narration.trim()) {
      setFormError('Narration is required.');
      return;
    }

    if (isMultiLineMode) {
      if (paymentLines.length === 0) {
        setFormError('Add at least one payment allocation line.');
        return;
      }
      for (let idx = 0; idx < multiLineAnalysis.rows.length; idx++) {
        const item = multiLineAnalysis.rows[idx];
        if (!item.row.ledgerId) {
          setFormError(`Line ${idx + 1}: Please select an eligible Paid To Ledger.`);
          return;
        }
        if (item.rowAmount <= 0) {
          setFormError(`Line ${idx + 1}: Amount must be greater than zero.`);
          return;
        }
        if (item.pooledOverpay) {
          setFormError(
            `Line ${idx + 1}: Payment amount exceeds the pooled Payroll Payable balance (${formatMoney(item.pooledOverpay.outstanding)}). Continuous DEBIT is only permitted on an individual Employee Main Ledger.`
          );
          return;
        }
        if (item.isExcess && !item.row.advanceLedgerId) {
          setFormError(
            `Line ${idx + 1}: Payment amount exceeds available payable balance by ${formatMoney(item.excess)}. Please select an Advance / On Account Asset ledger for this line.`
          );
          return;
        }
      }

      const linesPayload: PaymentVoucherLineInput[] = paymentLines.map((row) => ({
        ledgerId: row.ledgerId,
        amount: row.amount,
        description: row.description.trim() || null,
        referenceNumber: row.referenceNumber.trim() || null,
        advanceLedgerId: category === 'SALARY_EMPLOYEE' ? null : row.advanceLedgerId || null,
      }));
      const totalAmountStr = multiLineAnalysis.totalAmount.toFixed(4);
      const trimmedPayee = payeeName.trim() || null;

      setIsSubmitting(true);
      try {
        if (isPreview) {
          if (editingVoucher) {
            const updated = previewStore.updatePaymentVoucher(editingVoucher.id, {
              voucherDate,
              category,
              payeeName: trimmedPayee,
              ...paymentSourcePayload,
              amount: totalAmountStr,
              paymentMethod,
              referenceNumber: referenceNumber.trim() || null,
              narration: narration.trim(),
              lines: linesPayload,
            });
            setSuccessMessage(
              `[Preview Demo] Payment Voucher ${updated.voucherNumber} updated in-memory.`
            );
          } else {
            const created = previewStore.createPaymentVoucher(
              {
                voucherDate,
                category,
                payeeName: trimmedPayee,
                ...paymentSourcePayload,
                amount: totalAmountStr,
                paymentMethod,
                referenceNumber: referenceNumber.trim() || null,
                narration: narration.trim(),
                lines: linesPayload,
                idempotencyKey: formIdempotencyKey || generateIdempotencyKey(),
              },
              currentUser
            );
            setSuccessMessage(
              `[Preview Demo] Payment Voucher ${created.voucherNumber} created in DRAFT status in-memory. An independent reviewer must approve it before posting.`
            );
          }
          setIsFormOpen(false);
          await fetchVouchersAndBanks();
          return;
        }

        if (editingVoucher) {
          const updated = await api.updatePaymentVoucher(editingVoucher.id, {
            voucherDate,
            category,
            payeeName: trimmedPayee,
            ...paymentSourcePayload,
            amount: totalAmountStr,
            paymentMethod,
            referenceNumber: referenceNumber.trim() || null,
            narration: narration.trim(),
            lines: linesPayload,
          });
          setSuccessMessage(`Payment Voucher ${updated.voucherNumber} updated.`);
        } else {
          const created = await api.createPaymentVoucher({
            voucherDate,
            category,
            payeeName: trimmedPayee,
            ...paymentSourcePayload,
            amount: totalAmountStr,
            paymentMethod,
            referenceNumber: referenceNumber.trim() || null,
            narration: narration.trim(),
            lines: linesPayload,
            idempotencyKey: formIdempotencyKey || generateIdempotencyKey(),
          });
          setSuccessMessage(
            `Payment Voucher ${created.voucherNumber} created in DRAFT status. An authorized reviewer must approve it before posting.`
          );
        }
        setIsFormOpen(false);
        await fetchVouchersAndBanks();
      } catch (err: unknown) {
        setFormError(
          err instanceof ApiError || err instanceof Error
            ? err.message
            : 'Failed to save Payment Voucher.'
        );
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (!paidToLedgerId) {
      setFormError('Please select one eligible Paid To Ledger.');
      return;
    }
    if (parsedAmount <= 0) {
      setFormError('Payment amount must be greater than zero.');
      return;
    }
    if (pooledSalaryOverpay) {
      setFormError(
        `Payment amount exceeds the pooled Payroll Payable balance (${formatMoney(pooledSalaryOverpay.outstanding)}). Continuous DEBIT is only permitted on an individual Employee Main Ledger.`
      );
      return;
    }
    if (excessBreakdown.isExcess && !advanceLedgerId) {
      setFormError(
        `Payment amount exceeds the current outstanding balance by ${formatMoney(excessBreakdown.excess)}. Please select an Advance / On Account Asset ledger.`
      );
      return;
    }

    const effectiveAdvanceLedgerId =
      category === 'SALARY_EMPLOYEE' ? null : advanceLedgerId || null;
    const trimmedPayee = payeeName.trim();
    const payeeField =
      trimmedPayee || editingVoucher?.payeeName ? { payeeName: trimmedPayee || null } : {};

    setIsSubmitting(true);
    try {
      if (isPreview) {
        if (editingVoucher) {
          const updated = previewStore.updatePaymentVoucher(editingVoucher.id, {
            voucherDate,
            category,
            paidToLedgerId,
            advanceLedgerId: effectiveAdvanceLedgerId,
            ...payeeField,
            ...paymentSourcePayload,
            amount,
            paymentMethod,
            referenceNumber: referenceNumber.trim() || null,
            narration: narration.trim(),
          });
          setSuccessMessage(
            `[Preview Demo] Payment Voucher ${updated.voucherNumber} updated in-memory.`
          );
        } else {
          const created = previewStore.createPaymentVoucher(
            {
              voucherDate,
              category,
              paidToLedgerId,
              advanceLedgerId: effectiveAdvanceLedgerId,
              ...payeeField,
              ...paymentSourcePayload,
              amount,
              paymentMethod,
              referenceNumber: referenceNumber.trim() || null,
              narration: narration.trim(),
              idempotencyKey: formIdempotencyKey || generateIdempotencyKey(),
            },
            currentUser
          );
          setSuccessMessage(
            `[Preview Demo] Payment Voucher ${created.voucherNumber} created in DRAFT status in-memory. An independent reviewer must approve it before posting.`
          );
        }
        setIsFormOpen(false);
        await fetchVouchersAndBanks();
        return;
      }

      if (editingVoucher) {
        const updated = await api.updatePaymentVoucher(editingVoucher.id, {
          voucherDate,
          category,
          paidToLedgerId,
          advanceLedgerId: effectiveAdvanceLedgerId,
          ...payeeField,
          ...paymentSourcePayload,
          amount,
          paymentMethod,
          referenceNumber: referenceNumber.trim() || null,
          narration: narration.trim(),
        });
        setSuccessMessage(`Payment Voucher ${updated.voucherNumber} updated.`);
      } else {
        const created = await api.createPaymentVoucher({
          voucherDate,
          category,
          paidToLedgerId,
          advanceLedgerId: effectiveAdvanceLedgerId,
          ...payeeField,
          ...paymentSourcePayload,
          amount,
          paymentMethod,
          referenceNumber: referenceNumber.trim() || null,
          narration: narration.trim(),
          idempotencyKey: formIdempotencyKey || generateIdempotencyKey(),
        });
        setSuccessMessage(
          `Payment Voucher ${created.voucherNumber} created in DRAFT status. An authorized reviewer must approve it before posting.`
        );
      }
      setIsFormOpen(false);
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setFormError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Failed to save Payment Voucher.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const openDetailModal = async (voucher: PaymentVoucherItem) => {
    setSelectedVoucher(voucher);
    if (isPreview) {
      try {
        setSelectedVoucher(previewStore.getPaymentVoucher(voucher.id));
      } catch {
        // Keep list snapshot
      }
      return;
    }
    setIsDetailLoading(true);
    try {
      const fresh = await api.getPaymentVoucher(voucher.id);
      setSelectedVoucher(fresh);
    } catch {
      // Keep list snapshot if detail fetch fails transiently
    } finally {
      setIsDetailLoading(false);
    }
  };

  const openPrintPreview = async (voucher: PaymentVoucherItem) => {
    const seq = ++printFetchSeqRef.current;
    setErrorMessage(null);
    if (isPreview) {
      setPrintingVoucher(voucher);
      return;
    }
    setLoadingPrintVoucherId(voucher.id);
    try {
      const fresh = await api.getPaymentVoucher(voucher.id);
      if (printFetchSeqRef.current !== seq) return;
      setPrintingVoucher(fresh);
    } catch (err: unknown) {
      if (printFetchSeqRef.current !== seq) return;
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : `Failed to load latest details for Payment Voucher ${voucher.voucherNumber}.`
      );
    } finally {
      if (printFetchSeqRef.current === seq) {
        setLoadingPrintVoucherId(null);
      }
    }
  };

  const handleApprove = async (voucher: PaymentVoucherItem) => {
    setActionBusyId(voucher.id);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const approved = isPreview
        ? previewStore.approvePaymentVoucher(voucher.id, currentUser)
        : await api.approvePaymentVoucher(voucher.id);
      setSuccessMessage(
        `${isPreview ? '[Preview Demo] ' : ''}Payment Voucher ${approved.voucherNumber} approved. It is now ready to be posted to the General Ledger.`
      );
      if (selectedVoucher?.id === approved.id) {
        setSelectedVoucher(approved);
      }
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Failed to approve Payment Voucher.'
      );
    } finally {
      setActionBusyId(null);
    }
  };

  const handlePost = async (voucher: PaymentVoucherItem) => {
    setActionBusyId(voucher.id);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const posted = isPreview
        ? previewStore.postPaymentVoucher(voucher.id, currentUser)
        : await api.postPaymentVoucher(voucher.id);
      setSuccessMessage(
        `${isPreview ? '[Preview Demo] ' : ''}Payment Voucher ${posted.voucherNumber} posted to General Ledger (${posted.journalVoucherNumber || 'Journal Created'}).`
      );
      if (selectedVoucher?.id === posted.id) {
        setSelectedVoucher(posted);
      }
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Failed to post Payment Voucher.'
      );
    } finally {
      setActionBusyId(null);
    }
  };

  const handleReverseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reverseTarget) return;
    if (!reverseReason.trim()) {
      setReverseError('Please enter a reversal reason.');
      return;
    }

    setActionBusyId(reverseTarget.id);
    setReverseError(null);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const reversed = isPreview
        ? previewStore.reversePaymentVoucher(reverseTarget.id, reverseReason.trim(), currentUser)
        : await api.reversePaymentVoucher(reverseTarget.id, reverseReason.trim());
      setSuccessMessage(
        `${isPreview ? '[Preview Demo] ' : ''}Payment Voucher ${reversed.voucherNumber} reversed (Reversal Journal: ${reversed.reversalJournalVoucherNumber || 'Created'}).`
      );
      if (selectedVoucher?.id === reversed.id) {
        setSelectedVoucher(reversed);
      }
      setReverseTarget(null);
      setReverseReason('');
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setReverseError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Failed to reverse Payment Voucher.'
      );
    } finally {
      setActionBusyId(null);
    }
  };

  const handleLifecycleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lifecycleAction) return;
    const trimmed = lifecycleReason.trim();
    if (!trimmed) {
      setLifecycleError('Please enter a reason for this action.');
      return;
    }

    const { type, voucher } = lifecycleAction;
    setActionBusyId(voucher.id);
    setLifecycleError(null);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const updated = isPreview
        ? type === 'RETURN_TO_DRAFT'
          ? previewStore.returnPaymentVoucherToDraft(voucher.id, trimmed)
          : previewStore.cancelPaymentVoucher(voucher.id, trimmed)
        : type === 'RETURN_TO_DRAFT'
        ? await api.returnPaymentVoucherToDraft(voucher.id, trimmed)
        : await api.cancelPaymentVoucher(voucher.id, trimmed);

      setSuccessMessage(
        type === 'RETURN_TO_DRAFT'
          ? `${isPreview ? '[Preview Demo] ' : ''}Payment Voucher ${updated.voucherNumber} returned to DRAFT for edits and re-approval.`
          : `${isPreview ? '[Preview Demo] ' : ''}Payment Voucher ${updated.voucherNumber} cancelled.`
      );
      if (selectedVoucher?.id === updated.id) {
        setSelectedVoucher(updated);
      }
      setLifecycleAction(null);
      setLifecycleReason('');
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setLifecycleError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : type === 'RETURN_TO_DRAFT'
          ? 'Failed to return Payment Voucher to DRAFT.'
          : 'Failed to cancel Payment Voucher.'
      );
    } finally {
      setActionBusyId(null);
    }
  };

  const stats = useMemo(() => {
    let draftCount = 0;
    let approvedCount = 0;
    let reversedCount = 0;
    const postedByCurrency = new Map<string, number>();

    for (const v of vouchers) {
      if (v.status === 'DRAFT') draftCount++;
      else if (v.status === 'APPROVED') approvedCount++;
      else if (v.status === 'POSTED') {
        const curr = (v.currency || baseCurrency).toUpperCase();
        postedByCurrency.set(curr, (postedByCurrency.get(curr) || 0) + (parseFloat(v.amount ?? '0') || 0));
      } else if (v.status === 'REVERSED') reversedCount++;
    }
    const postedTotalsByCurrency = Array.from(postedByCurrency.entries()).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    return { draftCount, approvedCount, postedTotalsByCurrency, reversedCount };
  }, [vouchers, baseCurrency]);

  const activeCategoryMeta = PAYMENT_VOUCHER_CATEGORIES.find((c) => c.value === category);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="p-2.5 bg-emerald-950/80 border border-emerald-800/70 rounded-xl">
            <CreditCard className="w-6 h-6 text-emerald-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-100 tracking-tight">
              General Payment Vouchers
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              Controlled outgoing payments (Draft → Approved → Posted) supporting single or multi-ledger allocations, bank GL verification, and four-eyes approval.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={fetchVouchersAndBanks}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium flex items-center gap-1.5 border border-slate-700 transition cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>

          {canCreate && (
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-sm transition cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              New Payment Voucher
            </button>
          )}
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
            Draft Vouchers
          </div>
          <div className="text-2xl font-bold text-slate-100 mt-1 font-mono">
            {stats.draftCount}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Pending independent approval</div>
        </div>
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div className="text-[11px] uppercase tracking-wider text-amber-400 font-semibold">
            Approved (Ready to Post)
          </div>
          <div className="text-2xl font-bold text-amber-300 mt-1 font-mono">
            {stats.approvedCount}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Four-eyes approved</div>
        </div>
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div className="text-[11px] uppercase tracking-wider text-emerald-400 font-semibold">
            Posted Payments Total
          </div>
          {stats.postedTotalsByCurrency.length <= 1 ? (
            <div className="text-2xl font-bold text-emerald-300 mt-1 font-mono">
              {stats.postedTotalsByCurrency.length === 1
                ? formatMoney(
                    stats.postedTotalsByCurrency[0][1],
                    stats.postedTotalsByCurrency[0][0]
                  )
                : formatMoney(0, baseCurrency)}
            </div>
          ) : (
            <div className="mt-1.5 space-y-0.5" data-testid="posted-totals-multi-currency">
              {stats.postedTotalsByCurrency.map(([curr, total]) => (
                <div key={curr} className="text-sm font-bold text-emerald-300 font-mono">
                  {formatMoney(total, curr)}
                </div>
              ))}
            </div>
          )}
          <div className="text-[11px] text-slate-500 mt-0.5">
            {stats.postedTotalsByCurrency.length > 1
              ? 'Grouped by currency'
              : 'Posted to General Ledger'}
          </div>
        </div>
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div className="text-[11px] uppercase tracking-wider text-red-400 font-semibold">
            Reversed Vouchers
          </div>
          <div className="text-2xl font-bold text-red-300 mt-1 font-mono">
            {stats.reversedCount}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Corrected via inverse journal</div>
        </div>
      </div>

      {/* Preview Mode Banner */}
      {isPreview && (
        <div
          role="status"
          className="bg-amber-950/60 border border-amber-800/70 rounded-xl p-3.5 text-xs text-amber-200 flex items-center gap-2.5"
        >
          <Info className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            Preview Mode is active. Payment Vouchers run in an in-memory sandbox with RBAC permissions and four-eyes maker-checker controls preserved. Changes are not written to PostgreSQL.
          </span>
        </div>
      )}

      {/* Banners */}
      {errorMessage && (
        <div
          role="alert"
          className="bg-red-950/60 border border-red-800/70 rounded-xl p-3.5 text-xs text-red-200 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="text-red-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMessage && (
        <div className="bg-emerald-950/60 border border-emerald-800/70 rounded-xl p-3.5 text-xs text-emerald-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMessage(null)}
            className="text-emerald-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search voucher #, ledger, reference, narration..."
            className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-9 pr-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
          />
        </div>

        <select
          aria-label="Filter by payment category"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value as PaymentVoucherCategory | '')}
          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
        >
          <option value="">All Categories</option>
          {PAYMENT_VOUCHER_CATEGORIES.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as PaymentVoucherStatus | '')}
          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
        >
          <option value="">All Statuses</option>
          <option value="DRAFT">Draft</option>
          <option value="APPROVED">Approved</option>
          <option value="POSTED">Posted</option>
          <option value="REVERSED">Reversed</option>
          <option value="CANCELLED">Cancelled</option>
        </select>

        <input
          type="date"
          aria-label="From date"
          value={fromDate}
          onChange={(e) => setFromDate(e.target.value)}
          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
        />
        <input
          type="date"
          aria-label="To date"
          value={toDate}
          onChange={(e) => setToDate(e.target.value)}
          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
        />
      </div>

      {/* Vouchers Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-950/80 border-b border-slate-800 text-slate-400 uppercase text-[10px] tracking-wider">
              <tr>
                <th className="px-4 py-3 font-semibold">Voucher # / Date</th>
                <th className="px-4 py-3 font-semibold">Category</th>
                <th className="px-4 py-3 font-semibold">Paid To Ledger (1:1)</th>
                <th className="px-4 py-3 font-semibold">Paid From Bank / GL</th>
                <th className="px-4 py-3 font-semibold text-right">Amount</th>
                <th className="px-4 py-3 font-semibold text-center">Status</th>
                <th className="px-4 py-3 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {isLoading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                    <span className="inline-flex items-center gap-2">
                      <RefreshCw className="w-4 h-4 animate-spin text-emerald-400" />
                      Loading payment vouchers...
                    </span>
                  </td>
                </tr>
              ) : vouchers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                    No payment vouchers found. Click &ldquo;New Payment Voucher&rdquo; to create a draft payment.
                  </td>
                </tr>
              ) : (
                vouchers.map((v) => {
                  const isCreator = v.createdByUserId === actorUserId;
                  const hasExcess = parseFloat(v.excessAdvanceAmount || '0') > 0;
                  const busy = actionBusyId === v.id;

                  return (
                    <tr key={v.id} className="hover:bg-slate-800/40 transition">
                      <td className="px-4 py-3.5">
                        <div className="font-mono font-semibold text-slate-100">
                          {v.voucherNumber}
                        </div>
                        <div className="text-[11px] text-slate-400">{v.voucherDate}</div>
                        {v.journalVoucherNumber && (
                          <button
                            type="button"
                            onClick={() => onViewJournal?.(v.journalVoucherNumber!)}
                            className="mt-0.5 text-[10px] font-mono text-indigo-400 hover:text-indigo-300 underline cursor-pointer"
                          >
                            {v.journalVoucherNumber}
                          </button>
                        )}
                      </td>

                      <td className="px-4 py-3.5">
                        <span className="inline-block px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-200 text-[11px] font-medium">
                          {PAYMENT_VOUCHER_CATEGORY_LABELS[v.category]}
                        </span>
                      </td>

                      <td className="px-4 py-3.5">
                        {v.payeeName && (
                          <div className="text-[11px] font-semibold text-emerald-300">
                            Payee: {v.payeeName}
                          </div>
                        )}
                        <div className="font-medium text-slate-100 flex items-center gap-1.5 flex-wrap">
                          <span>
                            {v.paidToLedgerCode ? `[${v.paidToLedgerCode}] ` : ''}
                            {v.paidToLedgerName}
                          </span>
                          {(v.lineCount ?? v.lines?.length ?? 0) > 1 && (
                            <span
                              data-testid={`pv-multiline-badge-${v.id}`}
                              className="px-1.5 py-0.5 rounded bg-indigo-950/70 border border-indigo-700/60 text-[10px] font-mono text-indigo-300"
                            >
                              {v.lineCount ?? v.lines?.length} lines
                            </span>
                          )}
                        </div>
                        {hasExcess && v.advanceLedgerName && (
                          <div className="text-[10px] text-amber-300 mt-0.5">
                            Excess {formatMoney(v.excessAdvanceAmount, v.currency)} → {v.advanceLedgerName}
                          </div>
                        )}
                        <div className="text-[11px] text-slate-400 truncate max-w-[240px]">
                          {v.narration}
                        </div>
                      </td>

                      <td className="px-4 py-3.5">
                        <div className="text-slate-200 font-medium">
                          {v.bankAccountName || v.paymentFromLedgerName || 'Cash'}
                        </div>
                        <div className="text-[11px] text-slate-400 font-mono">
                          GL: {v.paymentFromLedgerCode ? `[${v.paymentFromLedgerCode}] ` : ''}
                          {v.paymentFromLedgerName}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {v.paymentMethod}
                          {v.referenceNumber ? ` • Ref: ${v.referenceNumber}` : ''}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-right font-mono font-semibold text-slate-100">
                        {v.financialRedacted || v.amount === null ? 'Redacted' : formatMoney(v.amount, v.currency)}
                      </td>

                      <td className="px-4 py-3.5 text-center">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-semibold border ${STATUS_STYLES[v.status]}`}
                        >
                          {PAYMENT_VOUCHER_STATUS_LABELS[v.status]}
                        </span>
                      </td>

                      <td className="px-4 py-3.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openDetailModal(v)}
                            className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700 cursor-pointer"
                            title="View voucher details"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            disabled={loadingPrintVoucherId === v.id}
                            onClick={() => openPrintPreview(v)}
                            className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-indigo-300 rounded border border-slate-700 cursor-pointer disabled:opacity-50"
                            title="Print / Export Payment Voucher"
                            aria-label={`Print Payment Voucher ${v.voucherNumber}`}
                          >
                            <Printer className="w-3.5 h-3.5" />
                          </button>

                          {v.status === 'DRAFT' && canEdit && (
                            <button
                              type="button"
                              onClick={() => openEditModal(v)}
                              className="p-1.5 bg-slate-800 hover:bg-slate-700 text-indigo-300 rounded border border-slate-700 cursor-pointer"
                              title="Edit draft voucher"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {v.status === 'DRAFT' && canApproveOrPost && (
                            <button
                              type="button"
                              disabled={busy || isCreator}
                              onClick={() => handleApprove(v)}
                              title={
                                isCreator
                                  ? 'Four-eyes control: You cannot approve your own voucher'
                                  : 'Approve Payment Voucher'
                              }
                              className={`px-2.5 py-1 rounded text-[11px] font-semibold inline-flex items-center gap-1 border transition ${
                                isCreator
                                  ? 'bg-slate-800/60 text-slate-500 border-slate-700 cursor-not-allowed'
                                  : 'bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border-amber-700/60 cursor-pointer'
                              }`}
                            >
                              {isCreator ? <Lock className="w-3 h-3" /> : <ShieldCheck className="w-3 h-3" />}
                              Approve
                            </button>
                          )}

                          {v.status === 'APPROVED' && canApproveOrPost && (
                            <>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handlePost(v)}
                                className="px-2.5 py-1 rounded text-[11px] font-semibold inline-flex items-center gap-1 bg-emerald-600 hover:bg-emerald-500 text-white transition cursor-pointer disabled:opacity-50"
                              >
                                <Send className="w-3 h-3" />
                                Post
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setLifecycleAction({ type: 'RETURN_TO_DRAFT', voucher: v });
                                  setLifecycleReason('');
                                  setLifecycleError(null);
                                }}
                                title="Return approved voucher to DRAFT for edits"
                                className="p-1.5 bg-slate-800 hover:bg-slate-700 text-amber-300 rounded border border-slate-700 cursor-pointer disabled:opacity-50"
                              >
                                <Undo2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}

                          {(v.status === 'DRAFT' || v.status === 'APPROVED') && canApproveOrPost && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setLifecycleAction({ type: 'CANCEL', voucher: v });
                                setLifecycleReason('');
                                setLifecycleError(null);
                              }}
                              title="Cancel unposted voucher"
                              className="p-1.5 bg-slate-800 hover:bg-red-950/60 text-slate-300 hover:text-red-300 rounded border border-slate-700 cursor-pointer disabled:opacity-50"
                            >
                              <Ban className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {v.status === 'POSTED' && canApproveOrPost && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setReverseTarget(v);
                                setReverseReason('');
                                setReverseError(null);
                              }}
                              className="px-2.5 py-1 rounded text-[11px] font-semibold inline-flex items-center gap-1 bg-red-950/60 hover:bg-red-900/60 text-red-300 border border-red-800/60 transition cursor-pointer disabled:opacity-50"
                            >
                              <RotateCcw className="w-3 h-3" />
                              Reverse
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create / Edit Payment Voucher Modal (Shared Tally-Style Voucher Shell) */}
      <TallyVoucherEntryModal
        isOpen={isFormOpen}
        mode="PAYMENT"
        title={
          editingVoucher
            ? `Edit Draft Payment Voucher (${editingVoucher.voucherNumber})`
            : 'New General Payment Voucher'
        }
        subtitle={
          isMultiLineMode
            ? 'Select payment category first to filter eligible active ledgers. Allocate across multiple debit ledgers with individual amounts and narrations.'
            : 'Select payment category first to filter eligible existing active ledgers. Single 1:1 Paid To Ledger or switch to Multi-Ledger Lines below.'
        }
        voucherTypeLabel="Payment Voucher"
        voucherNumberDisplay={editingVoucher ? editingVoucher.voucherNumber : 'Auto-generated'}
        statusBadge={editingVoucher ? 'Draft · Edit' : 'Draft · Maker-Checker'}
        closeAriaLabel={
          editingVoucher
            ? 'Close Edit Draft Payment Voucher Modal'
            : 'Close New General Payment Voucher Modal'
        }
        onClose={() => setIsFormOpen(false)}
        onSubmit={handleFormSubmit}
        dateControl={
          <div>
            <label
              htmlFor="pv-date"
              className="block text-xs font-medium text-slate-300 mb-1"
            >
              Voucher Date <span className="text-red-400">*</span>
            </label>
            <input
              id="pv-date"
              type="date"
              required
              value={voucherDate}
              onChange={(e) => setVoucherDate(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
            />
          </div>
        }
        feedbackRegion={
          formError ? (
            <div
              role="alert"
              className="bg-red-950/70 border border-red-800/70 rounded-lg p-3 text-xs text-red-200 flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{formError}</span>
            </div>
          ) : undefined
        }
        accountHeaderTitle="1. Payment Category & Instrument"
        accountHeaderSubtitle="Choose the payment category first to filter eligible Paid To Ledgers, then set payment mode and instrument reference."
        accountHeader={
          <div className="space-y-3">
            <div>
              <label
                htmlFor="pv-category"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                1. Payment Category <span className="text-red-400">*</span>
              </label>
              <select
                id="pv-category"
                required
                value={category}
                onChange={(e) =>
                  handleCategoryChange(e.target.value as PaymentVoucherCategory)
                }
                className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              >
                {PAYMENT_VOUCHER_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
              {activeCategoryMeta && (
                <p className="text-[11px] text-slate-400 mt-1 flex items-center gap-1">
                  <Info className="w-3 h-3 text-emerald-400 shrink-0" />
                  <span>{activeCategoryMeta.accountingHint}</span>
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label
                  htmlFor="pv-payee-name"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Payee / Party Name (Optional)
                </label>
                <input
                  id="pv-payee-name"
                  data-testid="pv-payee-name"
                  type="text"
                  maxLength={128}
                  value={payeeName}
                  onChange={(e) => setPayeeName(e.target.value)}
                  placeholder="e.g. Acme Vendor / Employee Name"
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label
                  htmlFor="pv-method"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Payment Mode <span className="text-red-400">*</span>
                </label>
                <select
                  id="pv-method"
                  required
                  value={paymentMethod}
                  onChange={(e) => handlePaymentMethodChange(e.target.value as PaymentMethod)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                >
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="pv-reference"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Transaction / Reference #
                </label>
                <input
                  id="pv-reference"
                  type="text"
                  maxLength={128}
                  value={referenceNumber}
                  onChange={(e) => setReferenceNumber(e.target.value)}
                  placeholder="UTR / Cheque / Ref #"
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>
            </div>
          </div>
        }
        particularsHeading={
          isMultiLineMode
            ? 'Particulars — Multi-Ledger Allocations & Paying Account'
            : 'Particulars — Paid To Ledger, Amount & Paying Account'
        }
        particularsMeta={
          <div className="inline-flex items-center rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-[11px]">
            <button
              type="button"
              data-testid="pv-mode-single-btn"
              onClick={handleSwitchToSingleLine}
              className={`px-2.5 py-1 rounded-md font-medium transition cursor-pointer ${
                !isMultiLineMode
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Single Ledger (1:1)
            </button>
            <button
              type="button"
              data-testid="pv-mode-multi-btn"
              onClick={handleSwitchToMultiLine}
              className={`px-2.5 py-1 rounded-md font-medium transition cursor-pointer ${
                isMultiLineMode
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Multi-Ledger Lines
            </button>
          </div>
        }
        particularsBody={
          <>
            {!isMultiLineMode ? (
              <>
                {/* Step 2: Paid To Ledger (Filtered by Category) & Payment Amount */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="md:col-span-2">
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label
                        htmlFor="pv-paid-to-ledger"
                        className="block text-xs font-medium text-slate-300"
                      >
                        2. Paid To Ledger (Single 1:1 Account) <span className="text-red-400">*</span>
                      </label>
                      {isLoadingEligible && (
                        <span className="text-[11px] text-emerald-400">Loading eligible ledgers...</span>
                      )}
                    </div>
                    <VoucherLedgerCombobox
                      id="pv-paid-to-ledger"
                      required
                      value={paidToLedgerId}
                      options={paidToComboboxOptions}
                      onChange={(nextId) => {
                        setPaidToLedgerId(nextId);
                        setAdvanceLedgerId('');
                      }}
                      disabled={isLoadingEligible}
                      isLoading={isLoadingEligible}
                      loadingText="Loading eligible ledgers..."
                      ariaLabel="2. Paid To Ledger (Single 1:1 Account)"
                      placeholder={
                        eligibleResponse && eligibleResponse.ledgers.length === 0 && !isLoadingEligible
                          ? 'No eligible active ledgers classified for this category'
                          : 'Search Paid To ledger by name, code, or group...'
                      }
                      noResultsText={
                        eligibleResponse && eligibleResponse.ledgers.length === 0 && !isLoadingEligible
                          ? 'No eligible active ledgers classified for this category'
                          : 'No matching eligible ledgers found.'
                      }
                      selectedFallbackLabel={
                        editingVoucher &&
                        editingVoucher.category === category &&
                        paidToLedgerId === editingVoucher.paidToLedgerId
                          ? editingVoucher.paidToLedgerName
                          : undefined
                      }
                      selectedFallbackCode={
                        editingVoucher &&
                        editingVoucher.category === category &&
                        paidToLedgerId === editingVoucher.paidToLedgerId
                          ? editingVoucher.paidToLedgerCode ?? null
                          : null
                      }
                      selectedFallbackGroup={
                        editingVoucher &&
                        editingVoucher.category === category &&
                        paidToLedgerId === editingVoucher.paidToLedgerId
                          ? isLoadingEligible
                            ? 'Loading...'
                            : 'Saved on Draft'
                          : null
                      }
                      accentColor="emerald"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="pv-amount"
                      className="block text-xs font-medium text-slate-300 mb-1"
                    >
                      Payment Amount <span className="text-red-400">*</span>
                    </label>
                    <input
                      id="pv-amount"
                      type="number"
                      step="0.0001"
                      min="0.0001"
                      required
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      placeholder="0.00"
                      className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 font-mono font-semibold focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                {!isLoadingEligible &&
                  eligibleResponse &&
                  eligibleResponse.ledgers.length === 0 && (
                    <div className="p-2.5 bg-amber-950/40 border border-amber-800/50 rounded-lg text-[11px] text-amber-200 flex items-center justify-between gap-2">
                      <span>
                        No existing active ledgers are classified for{' '}
                        <strong>{PAYMENT_VOUCHER_CATEGORY_LABELS[category]}</strong>. Classify an existing ledger in Chart of Accounts.
                      </span>
                      {onNavigateToCoa && (
                        <button
                          type="button"
                          onClick={() => {
                            setIsFormOpen(false);
                            onNavigateToCoa();
                          }}
                          className="px-2 py-1 bg-amber-900/60 hover:bg-amber-800/70 rounded text-amber-100 font-semibold shrink-0 cursor-pointer"
                        >
                          Open COA
                        </button>
                      )}
                    </div>
                  )}

                {/* Outstanding / Continuous Employee Balance Readout */}
                {selectedLedger && (
                  <div
                    data-testid="pv-outstanding-panel"
                    className="p-3 bg-slate-950 border border-slate-800 rounded-lg space-y-1.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        {isContinuousEmployeeLedger && continuousEmployeePreview ? (
                          <>
                            <span className="text-slate-400">Employee Main Ledger Balance: </span>
                            <strong
                              className={`font-mono ${
                                continuousEmployeePreview.currentType === 'DEBIT'
                                  ? 'text-amber-300'
                                  : continuousEmployeePreview.currentType === 'CREDIT'
                                  ? 'text-emerald-300'
                                  : 'text-slate-300'
                              }`}
                            >
                              {formatSignedBalance(
                                continuousEmployeePreview.currentSigned,
                                continuousEmployeePreview.currentType,
                                selectedLedger.currency
                              )}
                            </strong>
                          </>
                        ) : (
                          <>
                            <span className="text-slate-400">Available Payable Balance: </span>
                            {selectedLedger.supportsOutstandingBalance ? (
                              <strong className="font-mono text-emerald-300">
                                {formatMoney(selectedLedger.outstandingBalance, selectedLedger.currency)}
                              </strong>
                            ) : (
                              <strong className="text-slate-300">Not Applicable</strong>
                            )}
                          </>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Root Type: <span className="font-mono text-slate-200">{selectedLedger.rootType}</span>
                      </div>
                    </div>

                    {isContinuousEmployeeLedger && (
                      <div className="text-[11px] text-sky-300/90">
                        Continuous Employee Main Ledger: full salary payment directly debits this ledger (mid-month or excess payments carry forward as a DEBIT balance to reduce next month&apos;s payable salary).
                      </div>
                    )}

                    {selectedLedger.reservedExpenseClaimAmount &&
                      Number(selectedLedger.reservedExpenseClaimAmount) > 0 && (
                        <div
                          data-testid="pv-reserved-claim-notice"
                          className="text-[11px] text-amber-300 bg-amber-950/40 border border-amber-800/40 rounded px-2.5 py-1.5"
                        >
                          Reserved for Open Expense Claims:{' '}
                          <strong className="font-mono">
                            {formatMoney(
                              selectedLedger.reservedExpenseClaimAmount,
                              selectedLedger.currency
                            )}
                          </strong>{' '}
                          {category === 'SALARY_EMPLOYEE'
                            ? '(legacy Accounts Approved claims must be settled via Expense Claims → Record Payment).'
                            : '(settle approved claims via Expense Claims → Record Payment; excess above available payable requires an Advance / On Account ledger).'}
                        </div>
                      )}
                  </div>
                )}

                {/* Continuous Employee Main Ledger Settlement Preview (SALARY_EMPLOYEE individual ledger) */}
                {isContinuousEmployeeLedger && continuousEmployeePreview && parsedAmount > 0 && (
                  <div
                    data-testid="pv-continuous-settlement-panel"
                    className="p-3.5 bg-sky-950/35 border border-sky-700/50 rounded-xl space-y-2"
                  >
                    <div className="text-xs font-semibold text-sky-200 flex items-center gap-1.5">
                      <Info className="w-4 h-4 text-sky-400 shrink-0" />
                      Direct Settlement on Employee Main Ledger (Single Account)
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                      <div className="bg-slate-950/70 rounded p-2 border border-slate-800">
                        <div className="text-slate-400">Direct Debit to Employee Ledger</div>
                        <div className="text-emerald-300 font-semibold">
                          {formatMoney(parsedAmount, selectedLedger?.currency)}
                        </div>
                      </div>
                      <div className="bg-slate-950/70 rounded p-2 border border-sky-800/50">
                        <div className="text-slate-400">Projected Post-Payment Balance</div>
                        <div
                          className={`font-semibold ${
                            continuousEmployeePreview.projectedType === 'DEBIT'
                              ? 'text-amber-300'
                              : 'text-emerald-300'
                          }`}
                        >
                          {formatSignedBalance(
                            continuousEmployeePreview.projectedSigned,
                            continuousEmployeePreview.projectedType,
                            selectedLedger?.currency
                          )}
                        </div>
                      </div>
                    </div>
                    {continuousEmployeePreview.createsOrIncreasesDebit && (
                      <p className="text-[11px] text-amber-200/90">
                        Payment exceeds current CR balance. The net DEBIT balance will carry forward on the Employee Main Ledger and reduce next month&apos;s payable salary — no separate Employee Advance ledger is required.
                      </p>
                    )}
                  </div>
                )}

                {/* Pooled Payroll Payable Overpayment Block */}
                {pooledSalaryOverpay && (
                  <div
                    data-testid="pv-pooled-salary-warning"
                    role="alert"
                    className="p-3 bg-red-950/50 border border-red-800/60 rounded-xl text-xs text-red-200 flex items-start gap-2"
                  >
                    <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                    <span>
                      Continuous DEBIT is not permitted on the pooled company-level Payroll Payable control ledger (available:{' '}
                      <strong className="font-mono">
                        {formatMoney(pooledSalaryOverpay.outstanding, selectedLedger?.currency)}
                      </strong>
                      ). Select an individual Employee Main Ledger for mid-month or excess salary payments.
                    </span>
                  </div>
                )}

                {/* Excess Payment Split Notice & Advance Ledger Selector (Non-Salary Payable Ledgers) */}
                {excessBreakdown.isExcess && (
                  <div
                    data-testid="pv-excess-panel"
                    className="p-3.5 bg-amber-950/40 border border-amber-700/60 rounded-xl space-y-2.5"
                  >
                    <div className="text-xs font-semibold text-amber-200 flex items-center gap-1.5">
                      <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                      Excess Payment Detected — Advance / On Account Split Required
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                      <div className="bg-slate-950/70 rounded p-2 border border-slate-800">
                        <div className="text-slate-400">Payable Settlement (Dr)</div>
                        <div className="text-emerald-300 font-semibold">
                          {formatMoney(excessBreakdown.settlement)}
                        </div>
                      </div>
                      <div className="bg-slate-950/70 rounded p-2 border border-amber-800/50">
                        <div className="text-slate-400">Excess as Advance / On Account (Dr)</div>
                        <div className="text-amber-300 font-semibold">
                          {formatMoney(excessBreakdown.excess)}
                        </div>
                      </div>
                    </div>
                    <div>
                      <label
                        htmlFor="pv-advance-ledger"
                        className="block text-xs font-medium text-amber-200 mb-1"
                      >
                        Advance / On Account Asset Ledger <span className="text-red-400">*</span>
                      </label>
                      <VoucherLedgerCombobox
                        id="pv-advance-ledger"
                        required
                        value={advanceLedgerId}
                        options={advanceComboboxOptions}
                        onChange={(nextId) => setAdvanceLedgerId(nextId)}
                        ariaLabel="Advance / On Account Asset Ledger"
                        placeholder="Search Advance / On Account Asset ledger..."
                        noResultsText="No matching Advance / On Account ledgers found."
                        selectedFallbackLabel={
                          editingVoucher?.advanceLedgerId &&
                          advanceLedgerId === editingVoucher.advanceLedgerId
                            ? editingVoucher.advanceLedgerName || 'Saved Advance Ledger'
                            : undefined
                        }
                        selectedFallbackCode={
                          editingVoucher?.advanceLedgerId &&
                          advanceLedgerId === editingVoucher.advanceLedgerId
                            ? editingVoucher.advanceLedgerCode ?? null
                            : null
                        }
                        accentColor="indigo"
                      />
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="space-y-3" data-testid="pv-multiline-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-slate-200">
                      2. Paid To Ledger Allocation Lines ({paymentLines.length}){' '}
                      <span className="text-red-400">*</span>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      Each row posts an independent debit line. Use Add Row to append another ledger.
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <div
                      data-testid="pv-multi-total"
                      className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-emerald-300"
                    >
                      Total: {formatMoney(multiLineAnalysis.totalAmount)}
                    </div>
                    <button
                      type="button"
                      data-testid="pv-add-line-btn"
                      onClick={handleAddPaymentLine}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-700/60 text-emerald-300 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Add Row
                    </button>
                  </div>
                </div>

                {!isLoadingEligible &&
                  eligibleResponse &&
                  eligibleResponse.ledgers.length === 0 && (
                    <div className="p-2.5 bg-amber-950/40 border border-amber-800/50 rounded-lg text-[11px] text-amber-200 flex items-center justify-between gap-2">
                      <span>
                        No existing active ledgers are classified for{' '}
                        <strong>{PAYMENT_VOUCHER_CATEGORY_LABELS[category]}</strong>. Classify an existing ledger in Chart of Accounts.
                      </span>
                      {onNavigateToCoa && (
                        <button
                          type="button"
                          onClick={() => {
                            setIsFormOpen(false);
                            onNavigateToCoa();
                          }}
                          className="px-2 py-1 bg-amber-900/60 hover:bg-amber-800/70 rounded text-amber-100 font-semibold shrink-0 cursor-pointer"
                        >
                          Open COA
                        </button>
                      )}
                    </div>
                  )}

                <div className="space-y-2.5">
                  {multiLineAnalysis.rows.map((item, idx) => (
                    <div
                      key={item.row.id}
                      data-testid={`pv-line-row-${idx}`}
                      className="p-3 bg-slate-950/80 border border-slate-800 rounded-xl space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-mono font-semibold text-emerald-400">
                          Line #{idx + 1}
                        </span>
                        <button
                          type="button"
                          data-testid={`pv-remove-line-${idx}`}
                          disabled={paymentLines.length <= 1}
                          onClick={() => handleRemovePaymentLine(item.row.id)}
                          className="px-2 py-1 rounded text-[11px] text-slate-400 hover:text-red-300 hover:bg-red-950/40 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1 cursor-pointer"
                          title="Remove allocation row"
                        >
                          <Trash2 className="w-3 h-3" />
                          Remove
                        </button>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                        <div className="md:col-span-2">
                          <label
                            htmlFor={`pv-line-ledger-${idx}`}
                            className="block text-[11px] font-medium text-slate-300 mb-1"
                          >
                            Paid To Ledger <span className="text-red-400">*</span>
                          </label>
                          <VoucherLedgerCombobox
                            id={`pv-line-ledger-${idx}`}
                            required
                            value={item.row.ledgerId}
                            options={paidToComboboxOptions}
                            onChange={(nextId) =>
                              handleUpdatePaymentLine(item.row.id, {
                                ledgerId: nextId,
                                advanceLedgerId: '',
                              })
                            }
                            disabled={isLoadingEligible}
                            isLoading={isLoadingEligible}
                            loadingText="Loading eligible ledgers..."
                            ariaLabel={`Line ${idx + 1} Paid To Ledger`}
                            placeholder="Search eligible Paid To ledger by name, code, or group..."
                            noResultsText="No matching eligible ledgers found."
                            accentColor="emerald"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor={`pv-line-amount-${idx}`}
                            className="block text-[11px] font-medium text-slate-300 mb-1"
                          >
                            Amount <span className="text-red-400">*</span>
                          </label>
                          <input
                            id={`pv-line-amount-${idx}`}
                            data-testid={`pv-line-amount-${idx}`}
                            type="number"
                            step="0.0001"
                            min="0.0001"
                            required
                            value={item.row.amount}
                            onChange={(e) =>
                              handleUpdatePaymentLine(item.row.id, { amount: e.target.value })
                            }
                            placeholder="0.00"
                            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-slate-100 font-mono font-semibold focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                        <div>
                          <label
                            htmlFor={`pv-line-desc-${idx}`}
                            className="block text-[11px] font-medium text-slate-400 mb-1"
                          >
                            Line Narration (Optional)
                          </label>
                          <input
                            id={`pv-line-desc-${idx}`}
                            data-testid={`pv-line-desc-${idx}`}
                            type="text"
                            maxLength={255}
                            value={item.row.description}
                            onChange={(e) =>
                              handleUpdatePaymentLine(item.row.id, {
                                description: e.target.value,
                              })
                            }
                            placeholder="Specific expense or settlement description..."
                            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor={`pv-line-ref-${idx}`}
                            className="block text-[11px] font-medium text-slate-400 mb-1"
                          >
                            Line Reference # (Optional)
                          </label>
                          <input
                            id={`pv-line-ref-${idx}`}
                            data-testid={`pv-line-ref-${idx}`}
                            type="text"
                            maxLength={128}
                            value={item.row.referenceNumber}
                            onChange={(e) =>
                              handleUpdatePaymentLine(item.row.id, {
                                referenceNumber: e.target.value,
                              })
                            }
                            placeholder="Bill # / Claim # / Ref"
                            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                      </div>

                      {item.pooledOverpay && (
                        <div
                          data-testid={`pv-line-pooled-warning-${idx}`}
                          role="alert"
                          className="p-2 bg-red-950/50 border border-red-800/60 rounded-lg text-[11px] text-red-200 flex items-start gap-1.5"
                        >
                          <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                          <span>
                            Exceeds remaining pooled Payroll Payable balance (
                            <strong className="font-mono">
                              {formatMoney(item.pooledOverpay.outstanding, item.ledger?.currency)}
                            </strong>
                            ). Select an individual Employee Main Ledger for continuous debit.
                          </span>
                        </div>
                      )}

                      {item.isExcess && (
                        <div
                          data-testid={`pv-line-excess-${idx}`}
                          className="p-2.5 bg-amber-950/40 border border-amber-700/60 rounded-lg space-y-2"
                        >
                          <div className="text-[11px] text-amber-200 font-medium">
                            Excess of{' '}
                            <strong className="font-mono">
                              {formatMoney(item.excess, item.ledger?.currency)}
                            </strong>{' '}
                            above remaining payable ({formatMoney(item.remainingBefore, item.ledger?.currency)}) — select Advance / On Account ledger:
                          </div>
                          <VoucherLedgerCombobox
                            id={`pv-line-advance-${idx}`}
                            required
                            value={item.row.advanceLedgerId}
                            options={advanceComboboxOptions}
                            onChange={(nextId) =>
                              handleUpdatePaymentLine(item.row.id, { advanceLedgerId: nextId })
                            }
                            ariaLabel={`Line ${idx + 1} Advance Ledger`}
                            placeholder="Search Advance / On Account Asset ledger..."
                            noResultsText="No matching Advance / On Account ledgers found."
                            accentColor="indigo"
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Step 3: Payment From Bank / Cash Account */}
            <div className="pt-3 border-t border-slate-800/80">
              <label
                htmlFor="pv-bank-account"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                3. Payment From Bank / Cash Account <span className="text-red-400">*</span>
              </label>
              <VoucherLedgerCombobox
                id="pv-bank-account"
                required
                isLoading={isLoadingEligible}
                value={bankAccountId || paymentFromLedgerId}
                options={paymentSourceComboboxOptions}
                onChange={handlePaymentSourceSelect}
                ariaLabel="3. Payment From Bank / Cash Account"
                placeholder={
                  isCashPaymentMethod
                    ? 'Search active Cash ledger by name or code...'
                    : isBankOnlyPaymentMethod
                    ? 'Search active company bank account by name, number, or GL...'
                    : 'Search company bank or cash account by name, number, or GL...'
                }
                noResultsText={
                  isCashPaymentMethod
                    ? 'No eligible active Cash ledgers found.'
                    : isBankOnlyPaymentMethod
                    ? 'No active mapped Company Bank Accounts found. Link a Bank Account in Company Settings or switch Payment Mode to Cash.'
                    : 'No matching company bank or cash accounts found.'
                }
                accentColor={
                  isSelectedBankUnmapped || isEditingInactiveBank || isEditingInactiveCash
                    ? 'rose'
                    : 'emerald'
                }
              />

              {selectedCashLedger && (
                <p
                  data-testid="pv-selected-cash-gl"
                  className="mt-1 text-[11px] text-emerald-300 flex items-center gap-1 font-mono"
                >
                  <Landmark className="w-3.5 h-3.5 shrink-0" />
                  Credit Cash GL:{' '}
                  {selectedCashLedger.code ? `[${selectedCashLedger.code}] ` : ''}
                  {selectedCashLedger.name}
                  {selectedCashLedger.isDefaultCash ? ' (Default Cash)' : ''}
                </p>
              )}

              {selectedBankAccount && selectedBankAccount.ledgerId && (
                <p className="mt-1 text-[11px] text-emerald-300 flex items-center gap-1 font-mono">
                  <Landmark className="w-3.5 h-3.5 shrink-0" />
                  Mapped Credit GL:{' '}
                  {selectedBankAccount.ledgerCode ? `[${selectedBankAccount.ledgerCode}] ` : ''}
                  {selectedBankAccount.ledgerName}
                </p>
              )}

              {isBankOnlyPaymentMethod &&
                mergedBankAccounts.length === 0 &&
                !isLoadingEligible &&
                !isEditingInactiveBank && (
                  <div
                    data-testid="pv-no-bank-accounts-notice"
                    className="mt-2 p-2.5 bg-amber-950/50 border border-amber-800/60 rounded-lg text-[11px] text-amber-200 flex items-center justify-between gap-2"
                  >
                    <span>
                      No active Company Bank Account is linked yet for Bank payments. Link a Bank
                      Account in Company Settings or select <strong>Cash</strong> as Payment Mode.
                    </span>
                    {onNavigateToCompanySettings && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsFormOpen(false);
                          onNavigateToCompanySettings();
                        }}
                        className="px-2 py-1 bg-amber-900/70 hover:bg-amber-800 rounded text-amber-100 font-semibold shrink-0 cursor-pointer"
                      >
                        Company Settings
                      </button>
                    )}
                  </div>
                )}

              {isEditingInactiveBank && (
                <div
                  data-testid="pv-inactive-bank-warning"
                  role="alert"
                  className="mt-2 p-2.5 bg-red-950/60 border border-red-800/70 rounded-lg text-[11px] text-red-200 flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>
                    The bank account saved on this draft (
                    <strong>{editingVoucher?.bankAccountName}</strong>) is inactive and no longer
                    available for payments. Select an active mapped bank/cash account above before
                    saving.
                  </span>
                </div>
              )}

              {isEditingInactiveCash && (
                <div
                  data-testid="pv-inactive-cash-warning"
                  role="alert"
                  className="mt-2 p-2.5 bg-red-950/60 border border-red-800/70 rounded-lg text-[11px] text-red-200 flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>
                    The Cash ledger saved on this draft (
                    <strong>{editingVoucher?.paymentFromLedgerName}</strong>) is inactive and no
                    longer available for payments. Select an active Cash ledger above before saving.
                  </span>
                </div>
              )}

              {isSelectedBankUnmapped && (
                <div className="mt-2 p-2.5 bg-red-950/60 border border-red-800/70 rounded-lg text-[11px] text-red-200 flex items-center justify-between gap-2">
                  <span>
                    This bank account is not mapped to an active General Ledger account. Payments are blocked until mapped.
                  </span>
                  {onNavigateToCompanySettings && (
                    <button
                      type="button"
                      onClick={() => {
                        setIsFormOpen(false);
                        onNavigateToCompanySettings();
                      }}
                      className="px-2 py-1 bg-red-900/70 hover:bg-red-800 rounded text-red-100 font-semibold shrink-0 cursor-pointer"
                    >
                      Map Bank GL
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        }
        accountingPreview={paymentAccountingPreview}
        narrationArea={
          <div>
            <label
              htmlFor="pv-narration"
              className="block text-xs font-medium text-slate-300 mb-1"
            >
              Narration <span className="text-red-400">*</span>
            </label>
            <textarea
              id="pv-narration"
              rows={3}
              required
              value={narration}
              onChange={(e) => setNarration(e.target.value)}
              placeholder="e.g. Monthly salary settlement / Supplier invoice payment details..."
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 resize-y"
            />
          </div>
        }
        submitLabel={editingVoucher ? 'Save Draft Changes' : 'Create Draft Voucher'}
        submittingLabel="Saving..."
        isSubmitting={isSubmitting}
        submitDisabled={isSelectedBankUnmapped || isEditingInactiveBank || isLoadingEligible}
        canSubmit={editingVoucher ? canEdit : canCreate}
        submitIcon={<ArrowRight className="w-3.5 h-3.5" />}
      />

      {/* Detail Modal */}
      {selectedVoucher && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl w-full max-w-2xl p-6 my-8 space-y-4">
            <div className="flex items-start justify-between pb-3 border-b border-slate-800">
              <div>
                <div className="flex items-center gap-2.5">
                  <h2 className="text-base font-bold text-slate-100 font-mono">
                    {selectedVoucher.voucherNumber}
                  </h2>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[10px] font-semibold border ${STATUS_STYLES[selectedVoucher.status]}`}
                  >
                    {PAYMENT_VOUCHER_STATUS_LABELS[selectedVoucher.status]}
                  </span>
                </div>
                <p className="text-xs text-slate-400 mt-1">
                  {PAYMENT_VOUCHER_CATEGORY_LABELS[selectedVoucher.category]} • Date:{' '}
                  {selectedVoucher.voucherDate}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedVoucher(null)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {isDetailLoading && (
              <div className="text-xs text-slate-400 flex items-center gap-1.5">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Refreshing latest balances...
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 space-y-1">
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  {(selectedVoucher.lines?.length ?? 0) > 1
                    ? `Paid To Ledgers (${selectedVoucher.lines?.length} Lines)`
                    : 'Paid To Ledger (1:1)'}
                </div>
                {selectedVoucher.payeeName && (
                  <div className="text-[11px] font-semibold text-emerald-300">
                    Payee: {selectedVoucher.payeeName}
                  </div>
                )}
                <div className="text-slate-100 font-semibold">
                  {selectedVoucher.paidToLedgerCode ? `[${selectedVoucher.paidToLedgerCode}] ` : ''}
                  {selectedVoucher.paidToLedgerName}
                </div>
                {(selectedVoucher.lines?.length ?? 0) <= 1 && (
                  <div className="text-[11px] text-slate-400">
                    {selectedVoucher.isContinuousEmployeeLedger ? (
                      <>
                        Employee Main Ledger Balance:{' '}
                        <span className="font-mono text-sky-300">
                          {formatSignedBalance(
                            selectedVoucher.currentSignedBalance ??
                              selectedVoucher.outstandingBalanceSnapshot,
                            selectedVoucher.currentBalanceType ??
                              selectedVoucher.outstandingBalanceSnapshotType,
                            selectedVoucher.currency
                          )}
                        </span>
                      </>
                    ) : (
                      <>
                        Outstanding Balance:{' '}
                        {selectedVoucher.supportsOutstandingBalance ? (
                          <span className="font-mono text-emerald-300">
                            {formatMoney(
                              selectedVoucher.currentOutstandingBalance ??
                                selectedVoucher.outstandingBalanceSnapshot,
                              selectedVoucher.currency
                            )}
                          </span>
                        ) : (
                          <span>Not Applicable</span>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 space-y-1">
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  Payment From Bank / Cash
                </div>
                <div className="text-slate-100 font-semibold">
                  {selectedVoucher.bankAccountName || selectedVoucher.paymentFromLedgerName || 'Cash'}
                  {selectedVoucher.bankAccountMaskedNumber
                    ? ` (${selectedVoucher.bankAccountMaskedNumber})`
                    : ''}
                </div>
                <div className="text-[11px] text-slate-400 font-mono">
                  GL: {selectedVoucher.paymentFromLedgerCode ? `[${selectedVoucher.paymentFromLedgerCode}] ` : ''}
                  {selectedVoucher.paymentFromLedgerName}
                </div>
              </div>

              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 space-y-1">
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  Amount & Accounting Split
                </div>
                <div className="text-lg font-bold font-mono text-emerald-300">
                  {selectedVoucher.financialRedacted || selectedVoucher.amount === null
                    ? 'Redacted'
                    : formatMoney(selectedVoucher.amount, selectedVoucher.currency)}
                </div>
                {selectedVoucher.isContinuousEmployeeLedger ? (
                  <div className="text-[11px] text-sky-300">
                    Direct debit to continuous Employee Main Ledger (no separate Employee Advance split).
                  </div>
                ) : (
                  parseFloat(selectedVoucher.excessAdvanceAmount || '0') > 0 && (
                    <div className="text-[11px] text-amber-300 font-mono">
                      Settlement: {formatMoney(selectedVoucher.settlementAmount, selectedVoucher.currency)} | Excess Advance
                      {selectedVoucher.advanceLedgerName ? ` (${selectedVoucher.advanceLedgerName})` : ''}:{' '}
                      {formatMoney(selectedVoucher.excessAdvanceAmount, selectedVoucher.currency)}
                    </div>
                  )
                )}
              </div>

              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 space-y-1">
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  Payment Mode & Reference
                </div>
                <div className="text-slate-100 font-medium">{selectedVoucher.paymentMethod}</div>
                <div className="text-[11px] text-slate-400">
                  Reference: {selectedVoucher.referenceNumber || '—'}
                </div>
              </div>
            </div>

            {(selectedVoucher.lines?.length ?? 0) > 1 && (
              <div
                data-testid="pv-detail-lines-table"
                className="bg-slate-950 border border-slate-800 rounded-xl overflow-hidden"
              >
                <div className="px-3.5 py-2 border-b border-slate-800 text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  Itemized Ledger Allocations ({selectedVoucher.lines?.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-900/70 text-[10px] uppercase text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="px-3 py-2 font-semibold">Ledger</th>
                        <th className="px-3 py-2 font-semibold">Reference</th>
                        <th className="px-3 py-2 font-semibold">Narration</th>
                        <th className="px-3 py-2 font-semibold text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {selectedVoucher.lines!.map((line) => (
                        <tr key={line.id}>
                          <td className="px-3 py-2 text-slate-200 font-medium">
                            {line.ledgerCode ? `[${line.ledgerCode}] ` : ''}
                            {line.ledgerName}
                            {parseFloat(line.excessAdvanceAmount || '0') > 0 && line.advanceLedgerName && (
                              <div className="text-[10px] text-amber-300 mt-0.5 font-mono">
                                Excess {formatMoney(line.excessAdvanceAmount, selectedVoucher.currency)} → {line.advanceLedgerName}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 text-slate-400 font-mono">
                            {line.referenceNumber || '—'}
                          </td>
                          <td className="px-3 py-2 text-slate-300">
                            {line.description || '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-semibold text-emerald-300">
                            {formatMoney(line.amount, selectedVoucher.currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 text-xs">
              <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold mb-1">
                Narration
              </div>
              <p className="text-slate-200 whitespace-pre-wrap">{selectedVoucher.narration}</p>
            </div>

            {/* Workflow Audit Trail */}
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 grid grid-cols-2 md:grid-cols-4 gap-3 text-[11px]">
              <div>
                <div className="text-slate-500">Created By</div>
                <div className="text-slate-200 font-medium">
                  {selectedVoucher.createdByUserName || selectedVoucher.createdByUserId}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Approved By</div>
                <div className="text-slate-200 font-medium">
                  {selectedVoucher.approvedByUserName || '—'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Posted By</div>
                <div className="text-slate-200 font-medium">
                  {selectedVoucher.postedByUserName || '—'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Journal Voucher</div>
                <div className="text-indigo-300 font-mono font-medium">
                  {selectedVoucher.journalVoucherNumber ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedVoucher(null);
                        onViewJournal?.(selectedVoucher.journalVoucherNumber!);
                      }}
                      className="underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <BookOpen className="w-3 h-3" />
                      {selectedVoucher.journalVoucherNumber}
                    </button>
                  ) : (
                    '—'
                  )}
                </div>
              </div>
            </div>

            {selectedVoucher.status === 'REVERSED' && (
              <div className="bg-red-950/40 border border-red-800/50 rounded-xl p-3.5 text-xs text-red-200">
                <div className="font-semibold">
                  Reversed by {selectedVoucher.reversedByUserName || 'Authorized User'}
                  {selectedVoucher.reversalJournalVoucherNumber
                    ? ` (Reversal Journal: ${selectedVoucher.reversalJournalVoucherNumber})`
                    : ''}
                </div>
                {selectedVoucher.reversalReason && (
                  <div className="text-red-300/90 mt-1">Reason: {selectedVoucher.reversalReason}</div>
                )}
              </div>
            )}

            {selectedVoucher.status === 'CANCELLED' && (
              <div
                data-testid="pv-cancelled-reason-banner"
                className="bg-slate-800/70 border border-slate-700 rounded-xl p-3.5 text-xs text-slate-200"
              >
                <div className="font-semibold">
                  Cancelled (No General Ledger Entry Posted)
                </div>
                {selectedVoucher.reversalReason && (
                  <div className="text-slate-300 mt-1">
                    Cancellation Reason: {selectedVoucher.reversalReason}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={loadingPrintVoucherId === selectedVoucher.id}
                onClick={() => openPrintPreview(selectedVoucher)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>{loadingPrintVoucherId === selectedVoucher.id ? 'Loading...' : 'Print / Export'}</span>
              </button>
              {selectedVoucher.status === 'DRAFT' && canApproveOrPost && (
                <button
                  type="button"
                  disabled={
                    actionBusyId === selectedVoucher.id ||
                    selectedVoucher.createdByUserId === actorUserId
                  }
                  onClick={() => handleApprove(selectedVoucher)}
                  className="px-4 py-2 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {selectedVoucher.createdByUserId === actorUserId
                    ? 'Cannot Approve Own Draft (Four-Eyes)'
                    : 'Approve Voucher'}
                </button>
              )}

              {selectedVoucher.status === 'APPROVED' && canApproveOrPost && (
                <>
                  <button
                    type="button"
                    disabled={actionBusyId === selectedVoucher.id}
                    onClick={() => {
                      setLifecycleAction({ type: 'RETURN_TO_DRAFT', voucher: selectedVoucher });
                      setLifecycleReason('');
                      setLifecycleError(null);
                    }}
                    className="px-4 py-2 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-700/60 disabled:opacity-50 cursor-pointer"
                  >
                    Return to Draft
                  </button>
                  <button
                    type="button"
                    disabled={actionBusyId === selectedVoucher.id}
                    onClick={() => handlePost(selectedVoucher)}
                    className="px-4 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 cursor-pointer"
                  >
                    Post to General Ledger
                  </button>
                </>
              )}

              {(selectedVoucher.status === 'DRAFT' || selectedVoucher.status === 'APPROVED') &&
                canApproveOrPost && (
                  <button
                    type="button"
                    disabled={actionBusyId === selectedVoucher.id}
                    onClick={() => {
                      setLifecycleAction({ type: 'CANCEL', voucher: selectedVoucher });
                      setLifecycleReason('');
                      setLifecycleError(null);
                    }}
                    className="px-4 py-2 rounded-lg text-xs font-semibold bg-red-950/60 hover:bg-red-900/60 text-red-300 border border-red-800/60 disabled:opacity-50 cursor-pointer"
                  >
                    Cancel Voucher
                  </button>
                )}

              {selectedVoucher.status === 'POSTED' && canApproveOrPost && (
                <button
                  type="button"
                  onClick={() => {
                    setReverseTarget(selectedVoucher);
                    setReverseReason('');
                    setReverseError(null);
                  }}
                  className="px-4 py-2 rounded-lg text-xs font-semibold bg-red-700 hover:bg-red-600 text-white cursor-pointer"
                >
                  Reverse Voucher
                </button>
              )}

              <button
                type="button"
                onClick={() => setSelectedVoucher(null)}
                className="px-4 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reversal Modal */}
      {reverseTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl w-full max-w-md p-6">
            <h3 className="text-base font-bold text-slate-100">
              Reverse Posted Payment Voucher
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              Reversing <span className="font-mono text-slate-200">{reverseTarget.voucherNumber}</span> will generate an inverse posted Journal Entry via CoreERP Accounting Engine. Posted vouchers are never deleted.
            </p>

            <form onSubmit={handleReverseSubmit} className="space-y-4 mt-4">
              {reverseError && (
                <div
                  role="alert"
                  className="bg-red-950/70 border border-red-800/70 rounded-lg p-3 text-xs text-red-200"
                >
                  {reverseError}
                </div>
              )}

              <div>
                <label
                  htmlFor="pv-reverse-reason"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Reversal Reason <span className="text-red-400">*</span>
                </label>
                <textarea
                  id="pv-reverse-reason"
                  rows={3}
                  required
                  value={reverseReason}
                  onChange={(e) => setReverseReason(e.target.value)}
                  placeholder="Explain why this posted payment voucher is being reversed..."
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-red-500"
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setReverseTarget(null)}
                  className="px-4 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={actionBusyId === reverseTarget.id}
                  className="px-4 py-2 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-500 text-white disabled:opacity-50 cursor-pointer"
                >
                  {actionBusyId === reverseTarget.id ? 'Reversing...' : 'Confirm Reversal'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Return to Draft / Cancel Unposted Voucher Modal */}
      {lifecycleAction && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl w-full max-w-md p-6">
            <h3 className="text-base font-bold text-slate-100">
              {lifecycleAction.type === 'RETURN_TO_DRAFT'
                ? 'Return Approved Voucher to Draft'
                : 'Cancel Payment Voucher'}
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              {lifecycleAction.type === 'RETURN_TO_DRAFT' ? (
                <>
                  Returning <span className="font-mono text-slate-200">{lifecycleAction.voucher.voucherNumber}</span> to DRAFT clears prior approval so it can be edited and independently re-approved.
                </>
              ) : (
                <>
                  Cancelling <span className="font-mono text-slate-200">{lifecycleAction.voucher.voucherNumber}</span> permanently closes this unposted voucher without posting to the General Ledger.
                </>
              )}
            </p>

            <form onSubmit={handleLifecycleSubmit} className="space-y-4 mt-4">
              {lifecycleError && (
                <div
                  role="alert"
                  className="bg-red-950/70 border border-red-800/70 rounded-lg p-3 text-xs text-red-200"
                >
                  {lifecycleError}
                </div>
              )}

              <div>
                <label
                  htmlFor="pv-lifecycle-reason"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Reason <span className="text-red-400">*</span>
                </label>
                <textarea
                  id="pv-lifecycle-reason"
                  rows={3}
                  required
                  value={lifecycleReason}
                  onChange={(e) => setLifecycleReason(e.target.value)}
                  placeholder={
                    lifecycleAction.type === 'RETURN_TO_DRAFT'
                      ? 'Explain why this approved voucher is being returned to draft...'
                      : 'Explain why this payment voucher is being cancelled...'
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setLifecycleAction(null)}
                  className="px-4 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={actionBusyId === lifecycleAction.voucher.id}
                  className={`px-4 py-2 rounded-lg text-xs font-semibold text-white disabled:opacity-50 cursor-pointer ${
                    lifecycleAction.type === 'RETURN_TO_DRAFT'
                      ? 'bg-amber-600 hover:bg-amber-500'
                      : 'bg-red-600 hover:bg-red-500'
                  }`}
                >
                  {actionBusyId === lifecycleAction.voucher.id
                    ? 'Processing...'
                    : lifecycleAction.type === 'RETURN_TO_DRAFT'
                    ? 'Confirm Return to Draft'
                    : 'Confirm Cancellation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {printingVoucher && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center">
              <LoadingSpinner message="Loading payment voucher preview..." size="md" />
            </div>
          }
        >
          <PrintableDocumentView
            document={{ type: 'PAYMENT_VOUCHER', data: printingVoucher }}
            companyProfile={companyProfile || null}
            currentUser={currentUser}
            onClose={() => {
              printFetchSeqRef.current += 1;
              setPrintingVoucher(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
