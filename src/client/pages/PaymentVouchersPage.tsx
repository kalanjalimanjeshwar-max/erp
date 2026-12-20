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
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import { LoadingSpinner } from '../components/common/LoadingSpinner.tsx';
import {
  TallyVoucherEntryModal,
  TallyVoucherAccountingPreview,
  TallyVoucherPreviewLine,
} from '../components/vouchers/TallyVoucherEntryModal.tsx';

const PrintableDocumentView = lazy(() =>
  import('../components/print/PrintableDocumentView.tsx').then((m) => ({
    default: m.PrintableDocumentView,
  }))
);
import {
  AuthUser,
  CompanyBankAccountItem,
  CompanyProfile,
  PaymentMethod,
  PaymentVoucherCategory,
  PaymentVoucherEligibleLedgerItem,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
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
    if (isPreview) return false;
    if (currentUser.role === 'SUPER_ADMIN') return true;
    const perm = currentUser.effectivePermissions?.PAYMENT_VOUCHER?.CREATE;
    return perm !== undefined ? Boolean(perm) : currentUser.role === 'ADMIN';
  }, [currentUser, isPreview]);

  const canEdit = useMemo(() => {
    if (isPreview) return false;
    if (currentUser.role === 'SUPER_ADMIN') return true;
    const perm = currentUser.effectivePermissions?.PAYMENT_VOUCHER?.EDIT;
    return perm !== undefined ? Boolean(perm) : currentUser.role === 'ADMIN';
  }, [currentUser, isPreview]);

  const canApproveOrPost = useMemo(() => {
    if (isPreview) return false;
    if (currentUser.role === 'SUPER_ADMIN') return true;
    const perm = currentUser.effectivePermissions?.PAYMENT_VOUCHER?.APPROVE;
    return perm !== undefined ? Boolean(perm) : currentUser.role === 'ADMIN';
  }, [currentUser, isPreview]);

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
  const [paidToLedgerId, setPaidToLedgerId] = useState('');
  const [advanceLedgerId, setAdvanceLedgerId] = useState('');
  const [bankAccountId, setBankAccountId] = useState('');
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

  // Detail, Print, Reverse, Return-to-Draft & Cancel modal state
  const [selectedVoucher, setSelectedVoucher] = useState<PaymentVoucherItem | null>(null);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [printingVoucher, setPrintingVoucher] = useState<PaymentVoucherItem | null>(null);
  const [loadingPrintVoucherId, setLoadingPrintVoucherId] = useState<string | null>(null);
  const printFetchSeqRef = useRef(0);
  useEffect(() => () => { printFetchSeqRef.current += 1; }, []);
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
      setVouchers([]);
      setBankAccounts([]);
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

  const loadEligibleLedgers = useCallback(
    async (targetCategory: PaymentVoucherCategory) => {
      if (isPreview) {
        setEligibleResponse({ category: targetCategory, ledgers: [], advanceLedgers: [] });
        return null;
      }
      setIsLoadingEligible(true);
      setFormError(null);
      try {
        const data = await api.getPaymentVoucherEligibleLedgers(targetCategory);
        setEligibleResponse(data);
        return data;
      } catch (err: unknown) {
        setEligibleResponse({ category: targetCategory, ledgers: [], advanceLedgers: [] });
        setFormError(
          err instanceof ApiError ? err.message : 'Failed to load eligible ledgers for category.'
        );
        return null;
      } finally {
        setIsLoadingEligible(false);
      }
    },
    [isPreview]
  );

  useEffect(() => {
    if (!isFormOpen || isPreview) return;
    loadEligibleLedgers(category);
  }, [isFormOpen, isPreview, category, loadEligibleLedgers]);

  const selectedLedger: PaymentVoucherEligibleLedgerItem | null = useMemo(() => {
    if (!eligibleResponse || !paidToLedgerId) return null;
    return eligibleResponse.ledgers.find((l) => l.id === paidToLedgerId) || null;
  }, [eligibleResponse, paidToLedgerId]);

  const selectedBankAccount: CompanyBankAccountItem | null = useMemo(() => {
    if (!bankAccountId) return null;
    return bankAccounts.find((b) => b.id === bankAccountId) || null;
  }, [bankAccounts, bankAccountId]);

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

  const paymentAccountingPreview: TallyVoucherAccountingPreview = useMemo(() => {
    const previewCurrency = selectedLedger?.currency || baseCurrency;
    const formattedTotal = formatMoney(parsedAmount, previewCurrency);
    const paidToLabel = selectedLedger
      ? `${selectedLedger.code ? `[${selectedLedger.code}] ` : ''}${selectedLedger.name}`
      : 'Paid To Ledger (select below)';
    const advanceLabel = selectedAdvanceLedger
      ? `${selectedAdvanceLedger.code ? `[${selectedAdvanceLedger.code}] ` : ''}${selectedAdvanceLedger.name}`
      : 'Advance / On Account Asset Ledger (select below)';
    const bankCreditLabel = selectedBankAccount?.ledgerId
      ? `${selectedBankAccount.ledgerCode ? `[${selectedBankAccount.ledgerCode}] ` : ''}${selectedBankAccount.ledgerName}`
      : selectedBankAccount
      ? `${selectedBankAccount.bankName} — Unmapped GL`
      : 'Payment From Bank GL (select bank account)';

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
      detail: selectedBankAccount
        ? `${selectedBankAccount.bankName} (${selectedBankAccount.accountNumber})`
        : 'Mapped Bank / Cash Credit GL',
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
    selectedLedger,
    selectedAdvanceLedger,
    selectedBankAccount,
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
      bankAccountId &&
      bankAccountId === editingVoucher.bankAccountId &&
      !selectedBankAccount
  );

  const openCreateModal = () => {
    setEditingVoucher(null);
    setVoucherDate(getTodayDateString());
    setCategory('SALARY_EMPLOYEE');
    setPaidToLedgerId('');
    setAdvanceLedgerId('');
    const defaultMappedBank =
      bankAccounts.find((b) => b.isDefault && b.ledgerId) ||
      bankAccounts.find((b) => Boolean(b.ledgerId)) ||
      bankAccounts[0];
    setBankAccountId(defaultMappedBank?.id || '');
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
    setPaidToLedgerId(voucher.paidToLedgerId);
    setAdvanceLedgerId(voucher.advanceLedgerId || '');
    setBankAccountId(voucher.bankAccountId);
    setAmount(voucher.amount);
    setPaymentMethod(voucher.paymentMethod);
    setReferenceNumber(voucher.referenceNumber || '');
    setNarration(voucher.narration);
    setFormError(null);
    setIsFormOpen(true);
  };

  const handleCategoryChange = (nextCategory: PaymentVoucherCategory) => {
    setCategory(nextCategory);
    setPaidToLedgerId('');
    setAdvanceLedgerId('');
    setFormError(null);
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!paidToLedgerId) {
      setFormError('Please select one eligible Paid To Ledger.');
      return;
    }
    if (!bankAccountId) {
      setFormError('Please select a Payment From Bank/Cash account.');
      return;
    }
    if (isEditingInactiveBank) {
      setFormError(
        `The bank account saved on this draft ("${editingVoucher?.bankAccountName || 'Unknown'}") is currently inactive. Select an active mapped bank/cash account before saving.`
      );
      return;
    }
    if (isSelectedBankUnmapped) {
      setFormError(
        'Selected bank/cash account is not mapped to an active General Ledger account. Map it in Company Settings before creating a Payment Voucher.'
      );
      return;
    }
    if (parsedAmount <= 0) {
      setFormError('Payment amount must be greater than zero.');
      return;
    }
    if (!narration.trim()) {
      setFormError('Narration is required.');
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

    setIsSubmitting(true);
    try {
      if (editingVoucher) {
        const updated = await api.updatePaymentVoucher(editingVoucher.id, {
          voucherDate,
          category,
          paidToLedgerId,
          advanceLedgerId: effectiveAdvanceLedgerId,
          bankAccountId,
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
          bankAccountId,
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
        err instanceof ApiError ? err.message : 'Failed to save Payment Voucher.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const openDetailModal = async (voucher: PaymentVoucherItem) => {
    setSelectedVoucher(voucher);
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
      const approved = await api.approvePaymentVoucher(voucher.id);
      setSuccessMessage(
        `Payment Voucher ${approved.voucherNumber} approved. It is now ready to be posted to the General Ledger.`
      );
      if (selectedVoucher?.id === approved.id) {
        setSelectedVoucher(approved);
      }
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError ? err.message : 'Failed to approve Payment Voucher.'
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
      const posted = await api.postPaymentVoucher(voucher.id);
      setSuccessMessage(
        `Payment Voucher ${posted.voucherNumber} posted to General Ledger (${posted.journalVoucherNumber || 'Journal Created'}).`
      );
      if (selectedVoucher?.id === posted.id) {
        setSelectedVoucher(posted);
      }
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError ? err.message : 'Failed to post Payment Voucher.'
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
      const reversed = await api.reversePaymentVoucher(reverseTarget.id, reverseReason.trim());
      setSuccessMessage(
        `Payment Voucher ${reversed.voucherNumber} reversed (Reversal Journal: ${reversed.reversalJournalVoucherNumber || 'Created'}).`
      );
      if (selectedVoucher?.id === reversed.id) {
        setSelectedVoucher(reversed);
      }
      setReverseTarget(null);
      setReverseReason('');
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setReverseError(
        err instanceof ApiError ? err.message : 'Failed to reverse Payment Voucher.'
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
      const updated =
        type === 'RETURN_TO_DRAFT'
          ? await api.returnPaymentVoucherToDraft(voucher.id, trimmed)
          : await api.cancelPaymentVoucher(voucher.id, trimmed);

      setSuccessMessage(
        type === 'RETURN_TO_DRAFT'
          ? `Payment Voucher ${updated.voucherNumber} returned to DRAFT for edits and re-approval.`
          : `Payment Voucher ${updated.voucherNumber} cancelled.`
      );
      if (selectedVoucher?.id === updated.id) {
        setSelectedVoucher(updated);
      }
      setLifecycleAction(null);
      setLifecycleReason('');
      await fetchVouchersAndBanks();
    } catch (err: unknown) {
      setLifecycleError(
        err instanceof ApiError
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
        postedByCurrency.set(curr, (postedByCurrency.get(curr) || 0) + (parseFloat(v.amount) || 0));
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
              Controlled outgoing payments (Draft → Approved → Posted) with strict single-ledger allocation, bank GL verification, and four-eyes approval.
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
            Preview Mode is active. Live Payment Voucher queries and accounting postings are disabled until connected to an authenticated database session.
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
                        <div className="font-medium text-slate-100">
                          {v.paidToLedgerCode ? `[${v.paidToLedgerCode}] ` : ''}
                          {v.paidToLedgerName}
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
                        <div className="text-slate-200 font-medium">{v.bankAccountName}</div>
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
                        {formatMoney(v.amount, v.currency)}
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
        subtitle="Select payment category first to filter eligible existing active ledgers. Strictly one Paid To Ledger per voucher."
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
        accountHeader={
          <div className="space-y-3">
            <div>
              <label
                htmlFor="pv-bank-account"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                3. Payment From Bank / Cash Account <span className="text-red-400">*</span>
              </label>
              <select
                id="pv-bank-account"
                required
                value={bankAccountId}
                onChange={(e) => setBankAccountId(e.target.value)}
                className={`w-full bg-slate-950 border rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none ${
                  isSelectedBankUnmapped || isEditingInactiveBank
                    ? 'border-red-500 focus:border-red-400'
                    : 'border-slate-800 focus:border-emerald-500'
                }`}
              >
                <option value="">Select company bank / cash account...</option>
                {editingVoucher &&
                  !bankAccounts.some((acc) => acc.id === editingVoucher.bankAccountId) && (
                    <option
                      key={editingVoucher.bankAccountId}
                      value={editingVoucher.bankAccountId}
                    >
                      {editingVoucher.bankAccountName} (INACTIVE — Select an active bank account)
                    </option>
                  )}
                {bankAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.bankName} ({acc.accountNumber}) —{' '}
                    {acc.ledgerId
                      ? `GL: ${acc.ledgerCode ? `[${acc.ledgerCode}] ` : ''}${acc.ledgerName}`
                      : 'UNMAPPED GL (Blocked)'}
                  </option>
                ))}
              </select>

              {selectedBankAccount && selectedBankAccount.ledgerId && (
                <p className="mt-1 text-[11px] text-emerald-300 flex items-center gap-1 font-mono">
                  <Landmark className="w-3.5 h-3.5 shrink-0" />
                  Mapped Credit GL:{' '}
                  {selectedBankAccount.ledgerCode ? `[${selectedBankAccount.ledgerCode}] ` : ''}
                  {selectedBankAccount.ledgerName}
                </p>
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

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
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
                  onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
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
        particularsHeading="Particulars — Category, Paid To Ledger & Amount"
        particularsMeta={
          <span className="font-mono text-slate-300">
            1:1 Paid To Account
          </span>
        }
        particularsBody={
          <>
            {/* Row 1: Category & Payment Amount */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="md:col-span-2">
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

            {/* Row 2: Paid To Ledger (Filtered by Category) */}
            <div>
              <div className="flex items-center justify-between mb-1">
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
              <select
                id="pv-paid-to-ledger"
                required
                value={paidToLedgerId}
                onChange={(e) => {
                  setPaidToLedgerId(e.target.value);
                  setAdvanceLedgerId('');
                }}
                disabled={isLoadingEligible}
                className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              >
                <option value="">
                  {eligibleResponse && eligibleResponse.ledgers.length === 0
                    ? 'No eligible active ledgers classified for this category'
                    : 'Select an eligible active ledger...'}
                </option>
                {(eligibleResponse?.ledgers || []).map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.code ? `[${l.code}] ` : ''}
                    {l.name} ({l.groupName})
                    {l.allowsContinuousDebit
                      ? ` — Balance: ${formatSignedBalance(
                          l.netPayableBalance ?? l.outstandingBalance,
                          l.currentBalanceType,
                          l.currency
                        )}`
                      : l.supportsOutstandingBalance
                      ? ` — Outstanding: ${formatMoney(l.outstandingBalance, l.currency)}`
                      : ' — Direct / N/A'}
                  </option>
                ))}
              </select>

              {!isLoadingEligible &&
                eligibleResponse &&
                eligibleResponse.ledgers.length === 0 && (
                  <div className="mt-2 p-2.5 bg-amber-950/40 border border-amber-800/50 rounded-lg text-[11px] text-amber-200 flex items-center justify-between gap-2">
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
                  className="mt-2 p-3 bg-slate-950 border border-slate-800 rounded-lg space-y-1.5 text-xs"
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
            </div>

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
                  <select
                    id="pv-advance-ledger"
                    required
                    value={advanceLedgerId}
                    onChange={(e) => setAdvanceLedgerId(e.target.value)}
                    className="w-full bg-slate-950 border border-amber-700/70 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-amber-500"
                  >
                    <option value="">Select Advance / On Account Asset ledger...</option>
                    {(eligibleResponse?.advanceLedgers || []).map((al) => (
                      <option key={al.id} value={al.id}>
                        {al.code ? `[${al.code}] ` : ''}
                        {al.name} ({al.groupName})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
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
            <input
              id="pv-narration"
              type="text"
              required
              value={narration}
              onChange={(e) => setNarration(e.target.value)}
              placeholder="e.g. Monthly salary settlement / Supplier invoice payment"
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
            />
          </div>
        }
        submitLabel={editingVoucher ? 'Save Draft Changes' : 'Create Draft Voucher'}
        submittingLabel="Saving..."
        isSubmitting={isSubmitting}
        submitDisabled={isSelectedBankUnmapped || isEditingInactiveBank}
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
                  Paid To Ledger (1:1)
                </div>
                <div className="text-slate-100 font-semibold">
                  {selectedVoucher.paidToLedgerCode ? `[${selectedVoucher.paidToLedgerCode}] ` : ''}
                  {selectedVoucher.paidToLedgerName}
                </div>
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
              </div>

              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 space-y-1">
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  Payment From Bank / Cash
                </div>
                <div className="text-slate-100 font-semibold">
                  {selectedVoucher.bankAccountName}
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
                  {formatMoney(selectedVoucher.amount, selectedVoucher.currency)}
                </div>
                {selectedVoucher.isContinuousEmployeeLedger ? (
                  <div className="text-[11px] text-sky-300">
                    Direct debit to continuous Employee Main Ledger (no separate Employee Advance split).
                  </div>
                ) : (
                  parseFloat(selectedVoucher.excessAdvanceAmount || '0') > 0 && (
                    <div className="text-[11px] text-amber-300 font-mono">
                      Settlement: {formatMoney(selectedVoucher.settlementAmount, selectedVoucher.currency)} | Excess Advance ({selectedVoucher.advanceLedgerName}):{' '}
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

            <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 text-xs">
              <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold mb-1">
                Narration
              </div>
              <p className="text-slate-200">{selectedVoucher.narration}</p>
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
