import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Decimal from 'decimal.js';
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  CreditCard,
  Eye,
  Info,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Undo2,
  X,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import { LoadingSpinner } from '../components/common/LoadingSpinner.tsx';
import {
  AdvanceAllocationEmployeeOption,
  AuthUser,
  CompanyProfile,
  EligibleAdvanceVoucherOption,
  EmployeeAdvanceAllocationDetail,
  EmployeeAdvanceAllocationItem,
  EmployeeAdvanceAllocationStatus,
} from '../../shared/types.ts';
import { formatMoney as formatCurrencyAmount } from '../../shared/currency.ts';

interface AdvanceAllocationsPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  onNavigateToPayments?: () => void;
}

const ALL_STATUSES: readonly EmployeeAdvanceAllocationStatus[] = [
  'DRAFT',
  'APPROVED',
  'PARTIALLY_RECOVERED',
  'RECOVERED',
  'RELEASED',
  'VOIDED',
] as const;

const ACTIVE_STATUS_SET = new Set<EmployeeAdvanceAllocationStatus>([
  'DRAFT',
  'APPROVED',
  'PARTIALLY_RECOVERED',
  'RECOVERED',
]);

const STATUS_LABELS: Record<EmployeeAdvanceAllocationStatus, string> = {
  DRAFT: 'Draft',
  APPROVED: 'Approved',
  PARTIALLY_RECOVERED: 'Partially Recovered',
  RECOVERED: 'Recovered',
  RELEASED: 'Released',
  VOIDED: 'Voided',
};

const STATUS_BADGE_STYLES: Record<EmployeeAdvanceAllocationStatus, string> = {
  DRAFT: 'bg-slate-800 text-slate-200 border-slate-700',
  APPROVED: 'bg-indigo-950/60 text-indigo-300 border-indigo-800/60',
  PARTIALLY_RECOVERED: 'bg-amber-950/60 text-amber-300 border-amber-800/60',
  RECOVERED: 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60',
  RELEASED: 'bg-sky-950/60 text-sky-300 border-sky-800/60',
  VOIDED: 'bg-rose-950/60 text-rose-300 border-rose-800/60',
};

const STRICT_DECIMAL_4DP_REGEX = /^\d+(?:\.\d{1,4})?$/;
const MAX_REASON_LENGTH = 1000;
const MAX_NOTES_LENGTH = 2000;
const ZERO_DEC = new Decimal(0);

function parseDecimalSafe(value: string | null | undefined): Decimal | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const d = new Decimal(trimmed);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

function formatAllocationAmount(
  amount: string | null | undefined,
  currency: string,
  redacted?: boolean
): string {
  if (redacted || amount === null || amount === undefined) return 'Restricted';
  const d = parseDecimalSafe(amount);
  const decimals = d && !d.toDecimalPlaces(2).equals(d) ? 4 : 2;
  return formatCurrencyAmount(amount, currency, { decimals });
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString();
}

function shortUuid(id: string): string {
  if (!id || id.length <= 13) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function isZeroAmount(value: string | null | undefined): boolean {
  const d = parseDecimalSafe(value);
  return d !== null && d.isZero();
}

export const AdvanceAllocationsPage: React.FC<AdvanceAllocationsPageProps> = ({
  currentUser,
  companyProfile,
  onNavigateToPayments,
}) => {
  const defaultCurrency = companyProfile?.currency || 'USD';
  const isPreviewMode = Boolean(currentUser.isPreview);

  const canCreate =
    currentUser.role === 'SUPER_ADMIN' ||
    currentUser.effectivePermissions?.PAYMENT_VOUCHER?.CREATE === true;
  const canApprove =
    currentUser.role === 'SUPER_ADMIN' ||
    currentUser.effectivePermissions?.PAYMENT_VOUCHER?.APPROVE === true;

  const EMPLOYEE_PAGE_LIMIT = 25;

  const [allocations, setAllocations] = useState<EmployeeAdvanceAllocationItem[]>([]);
  const [filterEmployees, setFilterEmployees] = useState<AdvanceAllocationEmployeeOption[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Filters
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [employeeFilter, setEmployeeFilter] = useState<string>('');

  // Create Modal
  const [isCreateOpen, setIsCreateOpen] = useState<boolean>(false);
  const [eligibleVouchers, setEligibleVouchers] = useState<EligibleAdvanceVoucherOption[]>([]);
  const [isLoadingVouchers, setIsLoadingVouchers] = useState<boolean>(false);
  const [voucherLoadError, setVoucherLoadError] = useState<string | null>(null);
  const [modalEmployees, setModalEmployees] = useState<AdvanceAllocationEmployeeOption[]>([]);
  const [modalEmployeeTotal, setModalEmployeeTotal] = useState<number>(0);
  const [modalEmployeePage, setModalEmployeePage] = useState<number>(1);
  const [modalEmployeeTotalPages, setModalEmployeeTotalPages] = useState<number>(1);
  const [modalEmployeeSearch, setModalEmployeeSearch] = useState<string>('');
  const [isLoadingModalEmployees, setIsLoadingModalEmployees] = useState<boolean>(false);
  const [modalEmployeeError, setModalEmployeeError] = useState<string | null>(null);
  const [selectedEmployeeRecord, setSelectedEmployeeRecord] =
    useState<AdvanceAllocationEmployeeOption | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [isSubmittingCreate, setIsSubmittingCreate] = useState<boolean>(false);
  const [selectedVoucherId, setSelectedVoucherId] = useState<string>('');
  const [selectedLineId, setSelectedLineId] = useState<string>('');
  const [selectedEmployeeId, setSelectedEmployeeId] = useState<string>('');
  const [allocatedAmountInput, setAllocatedAmountInput] = useState<string>('');
  const [notesInput, setNotesInput] = useState<string>('');

  // Detail Modal
  const [detailItem, setDetailItem] = useState<EmployeeAdvanceAllocationDetail | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Approve busy tracker
  const [approvingId, setApprovingId] = useState<string | null>(null);

  // Release / Void reason modal
  const [reasonModal, setReasonModal] = useState<{
    mode: 'release' | 'void';
    allocation: EmployeeAdvanceAllocationItem;
  } | null>(null);
  const [reasonText, setReasonText] = useState<string>('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [isSubmittingReason, setIsSubmittingReason] = useState<boolean>(false);

  const searchDebounceRef = useRef<number | null>(null);

  const loadAllocations = useCallback(
    async (opts?: { status?: string; employeeId?: string; search?: string }) => {
      if (isPreviewMode) {
        setIsLoading(false);
        return;
      }
      setIsLoading(true);
      setError(null);
      try {
        const items = await api.getAdvanceAllocations({
          status: (opts?.status || undefined) as EmployeeAdvanceAllocationStatus | undefined,
          employeeId: opts?.employeeId || undefined,
          search: opts?.search?.trim() || undefined,
        });
        setAllocations(items);
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : 'Failed to load advance allocations.';
        setError(msg);
      } finally {
        setIsLoading(false);
      }
    },
    [isPreviewMode]
  );

  const employeeSearchDebounceRef = useRef<number | null>(null);

  const loadFilterEmployees = useCallback(async () => {
    if (isPreviewMode) return;
    try {
      const resp = await api.getAdvanceAllocationEmployees({ page: 1, limit: 100 });
      setFilterEmployees(Array.isArray(resp.items) ? resp.items : []);
    } catch {
      // Non-fatal: table and search remain usable even if employee lookup fails
      setFilterEmployees([]);
    }
  }, [isPreviewMode]);

  const loadModalEmployees = useCallback(
    async (opts: { search: string; page: number }) => {
      if (isPreviewMode) return;
      setIsLoadingModalEmployees(true);
      setModalEmployeeError(null);
      try {
        const resp = await api.getAdvanceAllocationEmployees({
          search: opts.search.trim() || undefined,
          page: opts.page,
          limit: EMPLOYEE_PAGE_LIMIT,
        });
        setModalEmployees(Array.isArray(resp.items) ? resp.items : []);
        setModalEmployeeTotal(typeof resp.total === 'number' ? resp.total : 0);
        setModalEmployeePage(typeof resp.page === 'number' ? resp.page : opts.page);
        setModalEmployeeTotalPages(typeof resp.totalPages === 'number' ? resp.totalPages : 1);
      } catch (err) {
        const msg =
          err instanceof ApiError ? err.message : 'Failed to load eligible employee records.';
        setModalEmployees([]);
        setModalEmployeeTotal(0);
        setModalEmployeeTotalPages(1);
        setModalEmployeeError(msg);
      } finally {
        setIsLoadingModalEmployees(false);
      }
    },
    [isPreviewMode]
  );

  useEffect(() => {
    void loadFilterEmployees();
  }, [loadFilterEmployees]);

  useEffect(() => {
    if (!isCreateOpen) return;
    if (employeeSearchDebounceRef.current !== null) {
      window.clearTimeout(employeeSearchDebounceRef.current);
    }
    employeeSearchDebounceRef.current = window.setTimeout(() => {
      void loadModalEmployees({ search: modalEmployeeSearch, page: modalEmployeePage });
    }, 200);
    return () => {
      if (employeeSearchDebounceRef.current !== null) {
        window.clearTimeout(employeeSearchDebounceRef.current);
      }
    };
  }, [isCreateOpen, modalEmployeeSearch, modalEmployeePage, loadModalEmployees]);

  useEffect(() => {
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
    }
    searchDebounceRef.current = window.setTimeout(() => {
      void loadAllocations({
        status: statusFilter,
        employeeId: employeeFilter,
        search: searchTerm,
      });
    }, 200);
    return () => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
      }
    };
  }, [statusFilter, employeeFilter, searchTerm, loadAllocations]);

  // Global Escape handler for modals
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (reasonModal && !isSubmittingReason) {
        setReasonModal(null);
        setReasonText('');
        setReasonError(null);
      } else if (isCreateOpen && !isSubmittingCreate) {
        setIsCreateOpen(false);
      } else if (detailItem || isLoadingDetail) {
        setDetailItem(null);
        setDetailError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [reasonModal, isSubmittingReason, isCreateOpen, isSubmittingCreate, detailItem, isLoadingDetail]);

  const kpis = useMemo(() => {
    let activeAllocated = ZERO_DEC;
    let recovered = ZERO_DEC;
    let remaining = ZERO_DEC;
    let draftCount = 0;
    let hasRedacted = false;
    const currencies = new Set<string>();

    for (const row of allocations) {
      if (row.status === 'DRAFT') draftCount += 1;
      if (row.financialRedacted) {
        hasRedacted = true;
        continue;
      }
      if (!ACTIVE_STATUS_SET.has(row.status)) continue;
      currencies.add(row.currency);
      const alloc = parseDecimalSafe(row.allocatedAmount);
      const rec = parseDecimalSafe(row.recoveredAmount);
      const rem = parseDecimalSafe(row.remainingAmount);
      if (alloc) activeAllocated = activeAllocated.plus(alloc);
      if (rec) recovered = recovered.plus(rec);
      if (rem) remaining = remaining.plus(rem);
    }

    const displayCurrency = currencies.size === 1 ? Array.from(currencies)[0] : defaultCurrency;
    const mixedCurrencies = currencies.size > 1;

    return {
      activeAllocated: activeAllocated.toDecimalPlaces(4).toFixed(4),
      recovered: recovered.toDecimalPlaces(4).toFixed(4),
      remaining: remaining.toDecimalPlaces(4).toFixed(4),
      draftCount,
      displayCurrency,
      mixedCurrencies,
      hasRedacted,
    };
  }, [allocations, defaultCurrency]);

  const selectedVoucher = useMemo(
    () => eligibleVouchers.find((v) => v.id === selectedVoucherId) ?? null,
    [eligibleVouchers, selectedVoucherId]
  );

  const selectedLine = useMemo(() => {
    if (!selectedVoucher || !selectedLineId) return null;
    return selectedVoucher.lines.find((l) => l.id === selectedLineId) ?? null;
  }, [selectedVoucher, selectedLineId]);

  const selectedEmployee = useMemo(() => {
    if (!selectedEmployeeId) return null;
    return (
      modalEmployees.find((e) => e.id === selectedEmployeeId) ??
      (selectedEmployeeRecord?.id === selectedEmployeeId ? selectedEmployeeRecord : null)
    );
  }, [modalEmployees, selectedEmployeeRecord, selectedEmployeeId]);

  const effectiveLedgerSummary = useMemo(() => {
    if (!selectedVoucher) return null;
    if (selectedVoucher.hasLines) {
      if (!selectedLine) return null;
      return {
        id: selectedLine.ledgerId,
        code: selectedLine.ledgerCode,
        name: selectedLine.ledgerName,
        employeeId: selectedLine.ledgerEmployeeId,
        isActive: selectedLine.ledgerIsActive !== false,
        currency: selectedLine.ledgerCurrency ?? selectedVoucher.currency,
        isPooled: selectedLine.isPooledAdvanceLedger,
        available: selectedLine.availableAmount,
        source: `Voucher Line #${selectedLine.lineNumber}`,
      };
    }
    if (!selectedVoucher.headerAdvanceLedgerId) {
      return null;
    }
    return {
      id: selectedVoucher.headerAdvanceLedgerId,
      code: selectedVoucher.headerAdvanceLedgerCode,
      name: selectedVoucher.headerAdvanceLedgerName || 'Advance Ledger',
      employeeId: selectedVoucher.headerAdvanceLedgerEmployeeId,
      isActive: selectedVoucher.headerAdvanceLedgerIsActive !== false,
      currency: selectedVoucher.headerAdvanceLedgerCurrency ?? selectedVoucher.currency,
      isPooled: selectedVoucher.isHeaderPooled,
      available: selectedVoucher.availableAmount,
      source: 'Voucher Header',
    };
  }, [selectedVoucher, selectedLine]);

  const ledgerEligibilityError = useMemo(() => {
    if (!selectedVoucher || !effectiveLedgerSummary) return null;
    if (!effectiveLedgerSummary.isActive) {
      return `Advance ledger "${effectiveLedgerSummary.name}" is inactive and cannot be used for allocation.`;
    }
    const voucherCurr = selectedVoucher.currency.trim().toUpperCase();
    const ledgerCurr = (effectiveLedgerSummary.currency || '').trim().toUpperCase();
    if (!ledgerCurr || ledgerCurr !== voucherCurr) {
      return `Advance ledger currency (${ledgerCurr || 'UNKNOWN'}) does not match voucher currency (${voucherCurr}).`;
    }
    return null;
  }, [selectedVoucher, effectiveLedgerSummary]);

  const effectiveMaxCapacity = useMemo(() => {
    if (!selectedVoucher) return null;
    const voucherAvail = parseDecimalSafe(selectedVoucher.availableAmount) ?? ZERO_DEC;
    if (selectedVoucher.hasLines) {
      if (!selectedLine) return null;
      const lineAvail = parseDecimalSafe(selectedLine.availableAmount) ?? ZERO_DEC;
      return Decimal.min(voucherAvail, lineAvail);
    }
    return voucherAvail;
  }, [selectedVoucher, selectedLine]);

  const amountValidationMessage = useMemo(() => {
    const trimmed = allocatedAmountInput.trim();
    if (!trimmed) return null;
    if (!STRICT_DECIMAL_4DP_REGEX.test(trimmed)) {
      return 'Enter a valid non-negative decimal with up to 4 decimal places.';
    }
    const parsed = parseDecimalSafe(trimmed);
    if (!parsed || parsed.lte(0)) {
      return 'Amount must be greater than zero.';
    }
    if (effectiveMaxCapacity && parsed.gt(effectiveMaxCapacity)) {
      return `Exceeds available capacity (${effectiveMaxCapacity.toFixed(4)} ${selectedVoucher?.currency || defaultCurrency}).`;
    }
    return null;
  }, [allocatedAmountInput, effectiveMaxCapacity, selectedVoucher, defaultCurrency]);

  const openCreateModal = async () => {
    setCreateError(null);
    setVoucherLoadError(null);
    setModalEmployeeError(null);
    setSelectedVoucherId('');
    setSelectedLineId('');
    setSelectedEmployeeId('');
    setSelectedEmployeeRecord(null);
    setModalEmployeeSearch('');
    setModalEmployeePage(1);
    setAllocatedAmountInput('');
    setNotesInput('');
    setIsCreateOpen(true);

    // Load eligible vouchers independently so an employee lookup failure never blocks voucher selection
    setIsLoadingVouchers(true);
    void api
      .getEligibleAdvanceVouchers()
      .then((vouchers) => {
        setEligibleVouchers(vouchers);
      })
      .catch((err) => {
        setEligibleVouchers([]);
        setVoucherLoadError(
          err instanceof ApiError ? err.message : 'Failed to load eligible advance vouchers.'
        );
      })
      .finally(() => {
        setIsLoadingVouchers(false);
      });
  };

  const handleVoucherChange = (voucherId: string) => {
    setSelectedVoucherId(voucherId);
    setSelectedLineId('');
    setCreateError(null);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);

    if (!selectedVoucher) {
      setCreateError('Please select a posted Employee Advance payment voucher.');
      return;
    }
    if (!selectedEmployeeId) {
      setCreateError('Please select the exact Employee employment record.');
      return;
    }
    if (!effectiveLedgerSummary) {
      setCreateError(
        selectedVoucher.hasLines
          ? 'Please select a voucher line that specifies an advance ledger. Header-level allocation is not permitted on multi-line vouchers.'
          : 'Selected voucher header has no explicit advance ledger and cannot be allocated at header level.'
      );
      return;
    }
    if (ledgerEligibilityError) {
      setCreateError(ledgerEligibilityError);
      return;
    }
    if (
      effectiveLedgerSummary.employeeId &&
      effectiveLedgerSummary.employeeId !== selectedEmployeeId
    ) {
      setCreateError(
        'Selected dedicated advance ledger belongs to a different employee employment record.'
      );
      return;
    }
    const trimmedAmt = allocatedAmountInput.trim();
    if (!STRICT_DECIMAL_4DP_REGEX.test(trimmedAmt) || !/[1-9]/.test(trimmedAmt)) {
      setCreateError('Enter a positive decimal amount with up to 4 decimal places.');
      return;
    }
    if (effectiveMaxCapacity) {
      const amtDec = new Decimal(trimmedAmt);
      if (amtDec.gt(effectiveMaxCapacity)) {
        setCreateError(
          `Allocation amount exceeds available capacity (${effectiveMaxCapacity.toFixed(4)} ${selectedVoucher.currency}).`
        );
        return;
      }
    }

    setIsSubmittingCreate(true);
    try {
      const created = await api.createAdvanceAllocation({
        employeeId: selectedEmployeeId,
        paymentVoucherId: selectedVoucher.id,
        paymentVoucherLineId: selectedLine ? selectedLine.id : null,
        advanceLedgerId: effectiveLedgerSummary.id,
        allocatedAmount: trimmedAmt,
        notes: notesInput.trim() ? notesInput.trim() : null,
      });
      setIsCreateOpen(false);
      setSuccess(
        `Draft allocation created for ${created.employeeName} (${formatAllocationAmount(
          created.allocatedAmount,
          created.currency,
          created.financialRedacted
        )}) on voucher ${created.voucherNumber}.`
      );
      await loadAllocations({
        status: statusFilter,
        employeeId: employeeFilter,
        search: searchTerm,
      });
    } catch (err) {
      setCreateError(
        err instanceof ApiError ? err.message : 'Failed to create employee advance allocation.'
      );
    } finally {
      setIsSubmittingCreate(false);
    }
  };

  const openDetailModal = async (id: string) => {
    setDetailError(null);
    setDetailItem(null);
    setIsLoadingDetail(true);
    try {
      const detail = await api.getAdvanceAllocation(id);
      setDetailItem(detail);
    } catch (err) {
      setDetailError(
        err instanceof ApiError ? err.message : 'Failed to load allocation details.'
      );
    } finally {
      setIsLoadingDetail(false);
    }
  };

  const handleApprove = async (item: EmployeeAdvanceAllocationItem) => {
    setError(null);
    setSuccess(null);
    setApprovingId(item.id);
    try {
      const approved = await api.approveAdvanceAllocation(item.id);
      setSuccess(
        `Approved allocation for ${approved.employeeName} on voucher ${approved.voucherNumber}.`
      );
      if (detailItem?.id === item.id) {
        await openDetailModal(item.id);
      }
      await loadAllocations({
        status: statusFilter,
        employeeId: employeeFilter,
        search: searchTerm,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to approve allocation.');
    } finally {
      setApprovingId(null);
    }
  };

  const openReasonModal = (mode: 'release' | 'void', allocation: EmployeeAdvanceAllocationItem) => {
    setReasonModal({ mode, allocation });
    setReasonText('');
    setReasonError(null);
  };

  const handleReasonSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reasonModal) return;
    const trimmed = reasonText.trim();
    if (!trimmed) {
      setReasonError(`A non-blank ${reasonModal.mode} reason is required.`);
      return;
    }
    if (trimmed.length > MAX_REASON_LENGTH) {
      setReasonError(`Reason must not exceed ${MAX_REASON_LENGTH} characters.`);
      return;
    }
    setReasonError(null);
    setIsSubmittingReason(true);
    try {
      const updated =
        reasonModal.mode === 'release'
          ? await api.releaseAdvanceAllocation(reasonModal.allocation.id, trimmed)
          : await api.voidAdvanceAllocation(reasonModal.allocation.id, trimmed);
      setSuccess(
        `${reasonModal.mode === 'release' ? 'Released' : 'Voided'} allocation for ${updated.employeeName} on voucher ${updated.voucherNumber}.`
      );
      const closedId = reasonModal.allocation.id;
      setReasonModal(null);
      setReasonText('');
      if (detailItem?.id === closedId) {
        await openDetailModal(closedId);
      }
      await loadAllocations({
        status: statusFilter,
        employeeId: employeeFilter,
        search: searchTerm,
      });
    } catch (err) {
      setReasonError(
        err instanceof ApiError ? err.message : `Failed to ${reasonModal.mode} allocation.`
      );
    } finally {
      setIsSubmittingReason(false);
    }
  };

  const canReleaseOrVoid = (row: EmployeeAdvanceAllocationItem): boolean => {
    if (!canApprove) return false;
    if (row.status !== 'DRAFT' && row.status !== 'APPROVED') return false;
    if (row.activeRecoveryCount > 0) return false;
    if (!row.financialRedacted && !isZeroAmount(row.recoveredAmount)) return false;
    return true;
  };

  if (isPreviewMode) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-white flex items-center gap-2.5">
              <Layers className="w-5 h-5 text-emerald-400" />
              Employee Advance Allocations
            </h1>
            <p className="text-sm text-slate-400 mt-1">
              Attribute posted employee advance vouchers and pooled advance ledgers to specific
              employment records.
            </p>
          </div>
          {onNavigateToPayments && (
            <button
              type="button"
              onClick={onNavigateToPayments}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors"
            >
              <CreditCard className="w-4 h-4" />
              Payment Vouchers
            </button>
          )}
        </div>
        <div className="rounded-xl border border-amber-800/60 bg-amber-950/30 p-6 flex items-start gap-3">
          <Info className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h2 className="text-sm font-medium text-amber-200">
              Live Database Backend Required
            </h2>
            <p className="text-xs text-amber-200/80 leading-relaxed">
              Employee Advance Allocations require transactional PostgreSQL row locking, partial
              unique capacity indexes, and four-eyes audit persistence. Switch to a connected backend
              environment to view or manage allocations.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-white flex items-center gap-2.5">
            <Layers className="w-5 h-5 text-emerald-400" />
            Employee Advance Allocations
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Explicitly attribute posted employee advance vouchers—including pooled advance
            ledgers—to a single employment record with maker/checker approval controls.
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          {onNavigateToPayments && (
            <button
              type="button"
              onClick={onNavigateToPayments}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors"
            >
              <CreditCard className="w-4 h-4" />
              Payment Vouchers
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              void loadAllocations({
                status: statusFilter,
                employeeId: employeeFilter,
                search: searchTerm,
              })
            }
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          {canCreate && (
            <button
              type="button"
              onClick={() => void openCreateModal()}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white transition-colors"
            >
              <Plus className="w-4 h-4" />
              New Allocation
            </button>
          )}
        </div>
      </div>

      {/* Inline Status Banners */}
      {success && (
        <div className="rounded-xl border border-emerald-800/60 bg-emerald-950/40 px-4 py-3 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-emerald-200">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span>{success}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccess(null)}
            className="text-emerald-300 hover:text-white"
            aria-label="Dismiss success message"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-800/60 bg-rose-950/40 px-4 py-3 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-rose-300 hover:text-white"
            aria-label="Dismiss error message"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-xs text-slate-400">Active Allocated</div>
          <div className="text-lg font-semibold text-white mt-1 tabular-nums">
            {kpis.hasRedacted
              ? 'Restricted'
              : formatAllocationAmount(kpis.activeAllocated, kpis.displayCurrency)}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            {kpis.mixedCurrencies
              ? 'Mixed currencies — filter to inspect'
              : 'Draft, Approved, Partially & Fully Recovered'}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-xs text-slate-400">Total Recovered</div>
          <div className="text-lg font-semibold text-emerald-300 mt-1 tabular-nums">
            {kpis.hasRedacted
              ? 'Restricted'
              : formatAllocationAmount(kpis.recovered, kpis.displayCurrency)}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Applied through active settlements</div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-xs text-slate-400">Remaining Balance</div>
          <div className="text-lg font-semibold text-indigo-300 mt-1 tabular-nums">
            {kpis.hasRedacted
              ? 'Restricted'
              : formatAllocationAmount(kpis.remaining, kpis.displayCurrency)}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Outstanding employee attribution</div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-xs text-slate-400">Pending Approval</div>
          <div className="text-lg font-semibold text-amber-300 mt-1 tabular-nums">
            {kpis.draftCount}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Awaiting four-eyes checker review</div>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex flex-col md:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search by employee, code, voucher number, ledger, or notes..."
            className="w-full pl-9 pr-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          aria-label="Filter by status"
          className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
        >
          <option value="">All Statuses</option>
          {ALL_STATUSES.map((st) => (
            <option key={st} value={st}>
              {STATUS_LABELS[st]}
            </option>
          ))}
        </select>
        <select
          value={employeeFilter}
          onChange={(e) => setEmployeeFilter(e.target.value)}
          aria-label="Filter by employee"
          className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 max-w-xs"
        >
          <option value="">All Employees</option>
          {filterEmployees.map((emp) => (
            <option key={emp.id} value={emp.id}>
              {emp.fullName} ({emp.employeeCode}) — {shortUuid(emp.id)}
            </option>
          ))}
        </select>
      </div>

      {/* Table */}
      <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
        {isLoading ? (
          <div className="py-16 flex justify-center">
            <LoadingSpinner message="Loading employee advance allocations..." size="md" />
          </div>
        ) : allocations.length === 0 ? (
          <div className="py-16 px-6 text-center space-y-2">
            <Layers className="w-8 h-8 text-slate-600 mx-auto" />
            <div className="text-sm font-medium text-slate-300">No advance allocations found</div>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Create an allocation to explicitly attribute a posted Employee Advance payment voucher
              or line to an employee employment record.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/60 text-[11px] uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3 font-medium">Voucher / Line</th>
                  <th className="px-4 py-3 font-medium">Employee Record</th>
                  <th className="px-4 py-3 font-medium">Advance Ledger</th>
                  <th className="px-4 py-3 font-medium text-right">Allocated</th>
                  <th className="px-4 py-3 font-medium text-right">Recovered</th>
                  <th className="px-4 py-3 font-medium text-right">Remaining</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-xs">
                {allocations.map((row) => {
                  const isSelfCreated = row.createdByUserId === currentUser.id;
                  const canApproveThis = canApprove && row.status === 'DRAFT' && !isSelfCreated;
                  const canReleaseVoidThis = canReleaseOrVoid(row);

                  return (
                    <tr key={row.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="px-4 py-3 align-top whitespace-nowrap">
                        <div className="font-medium text-slate-200">{row.voucherNumber}</div>
                        <div className="text-[11px] text-slate-500 flex items-center gap-1.5 mt-0.5">
                          <span>{row.voucherDate}</span>
                          {row.paymentVoucherLineNumber !== null && (
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700 text-[10px]">
                              Line #{row.paymentVoucherLineNumber}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 align-top">
                        <div className="font-medium text-slate-200">{row.employeeName}</div>
                        <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5">
                          <span>{row.employeeCode}</span>
                          <span
                            className="font-mono text-[10px] text-slate-400 bg-slate-950 border border-slate-800 px-1.5 py-0.5 rounded"
                            title={`Employment UUID: ${row.employeeId}`}
                          >
                            {shortUuid(row.employeeId)}
                          </span>
                          {row.employeePreviousEmployeeId && (
                            <span
                              className="px-1.5 py-0.5 rounded bg-indigo-950/60 text-indigo-300 border border-indigo-800/60 text-[10px]"
                              title={`Rehire of ${row.employeePreviousEmployeeId}. Allocation stays isolated to this employment record.`}
                            >
                              Rehire
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 align-top">
                        <div className="text-slate-200 flex flex-wrap items-center gap-1.5">
                          <span>{row.advanceLedgerName}</span>
                          {row.isPooledAdvanceLedger && (
                            <span className="px-1.5 py-0.5 rounded bg-indigo-950/60 text-indigo-300 border border-indigo-800/60 text-[10px]">
                              Pooled
                            </span>
                          )}
                        </div>
                        {row.advanceLedgerCode && (
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            {row.advanceLedgerCode}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-right tabular-nums text-slate-200 whitespace-nowrap">
                        {formatAllocationAmount(
                          row.allocatedAmount,
                          row.currency,
                          row.financialRedacted
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-right tabular-nums text-emerald-300 whitespace-nowrap">
                        {formatAllocationAmount(
                          row.recoveredAmount,
                          row.currency,
                          row.financialRedacted
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-right tabular-nums text-indigo-300 whitespace-nowrap">
                        {formatAllocationAmount(
                          row.remainingAmount,
                          row.currency,
                          row.financialRedacted
                        )}
                      </td>
                      <td className="px-4 py-3 align-top whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-medium ${STATUS_BADGE_STYLES[row.status]}`}
                        >
                          {STATUS_LABELS[row.status]}
                        </span>
                      </td>
                      <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void openDetailModal(row.id)}
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 transition-colors"
                            title="View Details"
                            aria-label={`View allocation details for ${row.employeeName}`}
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>

                          {canApprove && row.status === 'DRAFT' && (
                            <button
                              type="button"
                              disabled={!canApproveThis || approvingId === row.id}
                              onClick={() => void handleApprove(row)}
                              className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium transition-colors ${
                                canApproveThis
                                  ? 'bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-300 border-emerald-800/60'
                                  : 'bg-slate-900 text-slate-500 border-slate-800 cursor-not-allowed'
                              }`}
                              title={
                                isSelfCreated
                                  ? 'Four-eyes separation: creator cannot approve their own allocation.'
                                  : 'Approve allocation'
                              }
                            >
                              {isSelfCreated ? (
                                <Lock className="w-3 h-3" />
                              ) : (
                                <ShieldCheck className="w-3 h-3" />
                              )}
                              {approvingId === row.id ? 'Approving...' : 'Approve'}
                            </button>
                          )}

                          {canReleaseVoidThis && (
                            <>
                              <button
                                type="button"
                                onClick={() => openReasonModal('release', row)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium bg-sky-950/60 hover:bg-sky-900/70 text-sky-300 border-sky-800/60 transition-colors"
                                title="Release allocation capacity"
                              >
                                <Undo2 className="w-3 h-3" />
                                Release
                              </button>
                              <button
                                type="button"
                                onClick={() => openReasonModal('void', row)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium bg-rose-950/60 hover:bg-rose-900/70 text-rose-300 border-rose-800/60 transition-colors"
                                title="Void allocation"
                              >
                                <Ban className="w-3 h-3" />
                                Void
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create Allocation Modal */}
      {isCreateOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-allocation-title"
        >
          <div className="w-full max-w-2xl rounded-xl border border-slate-800 bg-slate-900 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 bg-slate-950/60">
              <div>
                <h2 id="create-allocation-title" className="text-sm font-semibold text-white">
                  New Employee Advance Allocation
                </h2>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Created as Draft. Independent checker approval is required before recovery.
                </p>
              </div>
              <button
                type="button"
                disabled={isSubmittingCreate}
                onClick={() => setIsCreateOpen(false)}
                className="text-slate-400 hover:text-white p-1"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit} className="overflow-y-auto p-5 space-y-4">
              {createError && (
                <div className="rounded-lg border border-rose-800/60 bg-rose-950/40 px-3 py-2.5 flex items-start gap-2 text-xs text-rose-200">
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{createError}</span>
                </div>
              )}

              {isLoadingVouchers ? (
                <div className="py-10 flex justify-center">
                  <LoadingSpinner message="Loading posted advance vouchers..." size="sm" />
                </div>
              ) : (
                <>
                  {voucherLoadError && (
                    <div className="rounded-lg border border-rose-800/60 bg-rose-950/40 px-3 py-2.5 flex items-start gap-2 text-xs text-rose-200">
                      <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                      <span>{voucherLoadError}</span>
                    </div>
                  )}

                  {/* Voucher selector */}
                  <div className="space-y-1.5">
                    <label
                      htmlFor="alloc-voucher"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Posted Employee Advance Voucher *
                    </label>
                    <select
                      id="alloc-voucher"
                      value={selectedVoucherId}
                      onChange={(e) => handleVoucherChange(e.target.value)}
                      required
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                    >
                      <option value="">Select a POSTED Employee Advance voucher...</option>
                      {eligibleVouchers.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.voucherNumber} ({v.voucherDate})
                          {v.hasLines ? ' [Multi-line — select line]' : ''} — {v.currency}{' '}
                          {v.amount} (Voucher Avail: {v.availableAmount})
                        </option>
                      ))}
                    </select>
                    {eligibleVouchers.length === 0 && !voucherLoadError && (
                      <p className="text-[11px] text-amber-300">
                        No POSTED Employee Advance payment vouchers found for this company.
                      </p>
                    )}
                  </div>

                  {/* Line selector when voucher has lines (M-2: strictly required) */}
                  {selectedVoucher && selectedVoucher.hasLines && (
                    <div className="space-y-1.5">
                      <label
                        htmlFor="alloc-line"
                        className="block text-xs font-medium text-slate-300"
                      >
                        Voucher Line * (Required for multi-line vouchers)
                      </label>
                      <select
                        id="alloc-line"
                        value={selectedLineId}
                        onChange={(e) => setSelectedLineId(e.target.value)}
                        required
                        className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="">Select a voucher line...</option>
                        {selectedVoucher.lines.map((line) => (
                          <option key={line.id} value={line.id}>
                            Line #{line.lineNumber}: {line.ledgerName}
                            {line.isPooledAdvanceLedger ? ' [Pooled]' : ''}
                            {line.ledgerIsActive === false ? ' [INACTIVE]' : ''} — Avail:{' '}
                            {selectedVoucher.currency} {line.availableAmount} / {line.amount}
                          </option>
                        ))}
                      </select>
                      <p className="text-[11px] text-slate-400">
                        Header-level allocation is disabled for multi-line vouchers. Choose an
                        explicit line above.
                      </p>
                    </div>
                  )}

                  {/* Auto-bound Advance Ledger & accurate capacity readout */}
                  {selectedVoucher && (
                    <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 space-y-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-400">Bound Advance Ledger</span>
                        {effectiveLedgerSummary ? (
                          <span className="text-slate-200 font-medium flex items-center gap-1.5">
                            {effectiveLedgerSummary.name}
                            {effectiveLedgerSummary.isPooled && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-950/60 text-indigo-300 border border-indigo-800/60 text-[10px]">
                                Pooled
                              </span>
                            )}
                            {!effectiveLedgerSummary.isActive && (
                              <span className="px-1.5 py-0.5 rounded bg-rose-950/60 text-rose-300 border border-rose-800/60 text-[10px]">
                                Inactive
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="text-amber-300">
                            {selectedVoucher.hasLines
                              ? 'Select a voucher line to view line-level ledger and capacity'
                              : 'None — header has no explicit advance ledger'}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                        <span>
                          Voucher Total: {selectedVoucher.currency}{' '}
                          {selectedVoucher.activeAllocated} allocated / {selectedVoucher.amount}{' '}
                          total (Voucher Avail: {selectedVoucher.availableAmount})
                        </span>
                        {selectedVoucher.hasLines ? (
                          selectedLine ? (
                            <span className="text-emerald-300 font-medium tabular-nums">
                              Line #{selectedLine.lineNumber} Avail:{' '}
                              {effectiveMaxCapacity ? effectiveMaxCapacity.toFixed(4) : '0.0000'}{' '}
                              / {selectedLine.amount} {selectedVoucher.currency}
                            </span>
                          ) : (
                            <span className="text-amber-300">Select a line for capacity</span>
                          )
                        ) : (
                          <span className="text-emerald-300 font-medium tabular-nums">
                            Available:{' '}
                            {effectiveMaxCapacity ? effectiveMaxCapacity.toFixed(4) : '0.0000'}{' '}
                            {selectedVoucher.currency}
                          </span>
                        )}
                      </div>
                      {ledgerEligibilityError && (
                        <div className="rounded border border-rose-800/60 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-200 flex items-start gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                          <span>{ledgerEligibilityError}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Employee selector with server-side search & pagination (M-4) */}
                  <div className="space-y-2">
                    <label
                      htmlFor="alloc-employee-search"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Employee Employment Record *
                    </label>
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1">
                        <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                        <input
                          id="alloc-employee-search"
                          type="text"
                          value={modalEmployeeSearch}
                          onChange={(e) => {
                            setModalEmployeeSearch(e.target.value);
                            setModalEmployeePage(1);
                          }}
                          placeholder="Search employees by name or code..."
                          className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void loadModalEmployees({
                            search: modalEmployeeSearch,
                            page: modalEmployeePage,
                          })
                        }
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700"
                      >
                        Reload
                      </button>
                    </div>
                    {modalEmployeeError && (
                      <div className="rounded-lg border border-amber-800/60 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200 flex items-start gap-2">
                        <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                        <span>{modalEmployeeError}</span>
                      </div>
                    )}
                    <select
                      id="alloc-employee"
                      value={selectedEmployeeId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setSelectedEmployeeId(nextId);
                        const match = modalEmployees.find((emp) => emp.id === nextId) ?? null;
                        if (match) setSelectedEmployeeRecord(match);
                        if (!nextId) setSelectedEmployeeRecord(null);
                      }}
                      required
                      disabled={isLoadingModalEmployees}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 disabled:opacity-60"
                    >
                      <option value="">
                        {isLoadingModalEmployees
                          ? 'Loading employees...'
                          : 'Select exact employee employment record...'}
                      </option>
                      {selectedEmployeeRecord &&
                        !modalEmployees.some((emp) => emp.id === selectedEmployeeRecord.id) && (
                          <option value={selectedEmployeeRecord.id}>
                            {selectedEmployeeRecord.fullName} ({selectedEmployeeRecord.employeeCode}
                            ) [{selectedEmployeeRecord.status}] — UUID:{' '}
                            {shortUuid(selectedEmployeeRecord.id)} (Selected)
                          </option>
                        )}
                      {modalEmployees.map((emp) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.fullName} ({emp.employeeCode}) [{emp.status}] — UUID:{' '}
                          {shortUuid(emp.id)}
                        </option>
                      ))}
                    </select>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                      <span>
                        {isLoadingModalEmployees
                          ? 'Searching employees...'
                          : `Showing ${modalEmployees.length} of ${modalEmployeeTotal} employee${modalEmployeeTotal === 1 ? '' : 's'} (Page ${modalEmployeePage} of ${modalEmployeeTotalPages})`}
                      </span>
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isLoadingModalEmployees || modalEmployeePage <= 1}
                          onClick={() => setModalEmployeePage((p) => Math.max(1, p - 1))}
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 border border-slate-700"
                        >
                          Previous
                        </button>
                        <button
                          type="button"
                          disabled={
                            isLoadingModalEmployees ||
                            modalEmployeePage >= modalEmployeeTotalPages
                          }
                          onClick={() =>
                            setModalEmployeePage((p) =>
                              Math.min(modalEmployeeTotalPages, p + 1)
                            )
                          }
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 border border-slate-700"
                        >
                          Next
                        </button>
                      </div>
                    </div>
                    {selectedEmployee && (
                      <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-2 pt-0.5">
                        <span className="font-mono text-slate-300">
                          ID: {selectedEmployee.id}
                        </span>
                        {selectedEmployee.previousEmployeeId && (
                          <span className="text-indigo-300">
                            Rehire record (isolated from prior employment{' '}
                            {shortUuid(selectedEmployee.previousEmployeeId)})
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Amount input */}
                  <div className="space-y-1.5">
                    <label
                      htmlFor="alloc-amount"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Allocated Amount ({selectedVoucher?.currency || defaultCurrency}) *
                    </label>
                    <input
                      id="alloc-amount"
                      type="text"
                      inputMode="decimal"
                      value={allocatedAmountInput}
                      onChange={(e) => setAllocatedAmountInput(e.target.value)}
                      placeholder="e.g. 500.0000"
                      required
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 tabular-nums focus:outline-none focus:border-emerald-500"
                    />
                    {amountValidationMessage && (
                      <p className="text-[11px] text-rose-300">{amountValidationMessage}</p>
                    )}
                  </div>

                  {/* Notes */}
                  <div className="space-y-1.5">
                    <label
                      htmlFor="alloc-notes"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Notes (Optional)
                    </label>
                    <textarea
                      id="alloc-notes"
                      value={notesInput}
                      onChange={(e) => setNotesInput(e.target.value)}
                      maxLength={MAX_NOTES_LENGTH}
                      rows={3}
                      placeholder="Purpose or reference for attributing this advance..."
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  disabled={isSubmittingCreate}
                  onClick={() => setIsCreateOpen(false)}
                  className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isSubmittingCreate ||
                    isLoadingVouchers ||
                    Boolean(amountValidationMessage) ||
                    Boolean(ledgerEligibilityError) ||
                    !effectiveLedgerSummary
                  }
                  className="px-4 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white transition-colors"
                >
                  {isSubmittingCreate ? 'Creating...' : 'Create Draft Allocation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Detail Modal */}
      {(isLoadingDetail || detailItem || detailError) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="allocation-detail-title"
        >
          <div className="w-full max-w-3xl rounded-xl border border-slate-800 bg-slate-900 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 bg-slate-950/60">
              <div>
                <h2 id="allocation-detail-title" className="text-sm font-semibold text-white">
                  Employee Advance Allocation Details
                </h2>
                {detailItem && (
                  <p className="text-[11px] text-slate-400 mt-0.5 font-mono">
                    Allocation ID: {detailItem.id}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setDetailItem(null);
                  setDetailError(null);
                }}
                className="text-slate-400 hover:text-white p-1"
                aria-label="Close detail modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto p-5 space-y-5 text-xs">
              {isLoadingDetail ? (
                <div className="py-12 flex justify-center">
                  <LoadingSpinner message="Loading allocation details..." size="sm" />
                </div>
              ) : detailError ? (
                <div className="rounded-lg border border-rose-800/60 bg-rose-950/40 px-3 py-2.5 flex items-start gap-2 text-rose-200">
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{detailError}</span>
                </div>
              ) : (
                detailItem && (
                  <>
                    {/* Header summary */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5 space-y-1.5">
                        <div className="text-[11px] uppercase tracking-wider text-slate-500">
                          Employee Attribution
                        </div>
                        <div className="text-sm font-semibold text-white">
                          {detailItem.employeeName} ({detailItem.employeeCode})
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Status: <span className="text-slate-200">{detailItem.employeeStatus}</span>
                        </div>
                        <div className="text-[11px] font-mono text-slate-400 break-all">
                          Employment UUID: {detailItem.employeeId}
                        </div>
                        {detailItem.employeePreviousEmployeeId && (
                          <div className="text-[11px] text-indigo-300 pt-1">
                            Rehire link: {detailItem.employeePreviousEmployeeId} (strictly isolated;
                            prior employment advances are never inherited).
                          </div>
                        )}
                      </div>

                      <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] uppercase tracking-wider text-slate-500">
                            Voucher & Ledger
                          </span>
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-medium ${STATUS_BADGE_STYLES[detailItem.status]}`}
                          >
                            {STATUS_LABELS[detailItem.status]}
                          </span>
                        </div>
                        <div className="text-sm font-semibold text-white">
                          {detailItem.voucherNumber}{' '}
                          {detailItem.paymentVoucherLineNumber !== null && (
                            <span className="text-xs font-normal text-slate-400">
                              • Line #{detailItem.paymentVoucherLineNumber}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Voucher Date: <span className="text-slate-200">{detailItem.voucherDate}</span>
                        </div>
                        <div className="text-[11px] text-slate-300 flex flex-wrap items-center gap-1.5">
                          <span>{detailItem.advanceLedgerName}</span>
                          {detailItem.isPooledAdvanceLedger && (
                            <span className="px-1.5 py-0.5 rounded bg-indigo-950/60 text-indigo-300 border border-indigo-800/60 text-[10px]">
                              Pooled
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Financial & Capacity breakdown */}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                        <div className="text-[11px] text-slate-400">Allocated</div>
                        <div className="text-base font-semibold text-white tabular-nums mt-0.5">
                          {formatAllocationAmount(
                            detailItem.allocatedAmount,
                            detailItem.currency,
                            detailItem.financialRedacted
                          )}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                        <div className="text-[11px] text-slate-400">Recovered</div>
                        <div className="text-base font-semibold text-emerald-300 tabular-nums mt-0.5">
                          {formatAllocationAmount(
                            detailItem.recoveredAmount,
                            detailItem.currency,
                            detailItem.financialRedacted
                          )}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                        <div className="text-[11px] text-slate-400">Remaining</div>
                        <div className="text-base font-semibold text-indigo-300 tabular-nums mt-0.5">
                          {formatAllocationAmount(
                            detailItem.remainingAmount,
                            detailItem.currency,
                            detailItem.financialRedacted
                          )}
                        </div>
                      </div>
                    </div>

                    {!detailItem.financialRedacted && (
                      <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5 space-y-2">
                        <div className="text-[11px] uppercase tracking-wider text-slate-500">
                          Capacity Snapshot
                        </div>
                        <div className="flex flex-wrap justify-between gap-2 text-slate-300">
                          <span>
                            Voucher Active Allocated:{' '}
                            <strong className="tabular-nums">
                              {detailItem.capacity.voucherActiveAllocated ?? '—'}
                            </strong>{' '}
                            / {detailItem.capacity.voucherAmount ?? '—'} {detailItem.currency}
                          </span>
                          <span className="text-emerald-300">
                            Available:{' '}
                            <strong className="tabular-nums">
                              {detailItem.capacity.voucherAvailableToAllocate ?? '—'}
                            </strong>
                          </span>
                        </div>
                        {detailItem.paymentVoucherLineId && (
                          <div className="flex flex-wrap justify-between gap-2 text-slate-300 pt-1 border-t border-slate-800/70">
                            <span>
                              Line Active Allocated:{' '}
                              <strong className="tabular-nums">
                                {detailItem.capacity.lineActiveAllocated ?? '—'}
                              </strong>{' '}
                              / {detailItem.capacity.lineAmount ?? '—'} {detailItem.currency}
                            </span>
                            <span className="text-emerald-300">
                              Available:{' '}
                              <strong className="tabular-nums">
                                {detailItem.capacity.lineAvailableToAllocate ?? '—'}
                              </strong>
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Notes */}
                    {detailItem.notes && (
                      <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5">
                        <div className="text-[11px] uppercase tracking-wider text-slate-500 mb-1">
                          Notes
                        </div>
                        <p className="text-slate-300 whitespace-pre-wrap">{detailItem.notes}</p>
                      </div>
                    )}

                    {/* Actor Lifecycle */}
                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5 space-y-2.5">
                      <div className="text-[11px] uppercase tracking-wider text-slate-500">
                        Lifecycle Actors
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <div className="text-slate-500">Created By</div>
                          <div className="text-slate-200">
                            {detailItem.createdByUserName || shortUuid(detailItem.createdByUserId)}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {formatTimestamp(detailItem.createdAt)}
                          </div>
                        </div>
                        {detailItem.approvedAt && (
                          <div>
                            <div className="text-slate-500">Approved By</div>
                            <div className="text-slate-200">
                              {detailItem.approvedByUserName ||
                                (detailItem.approvedByUserId
                                  ? shortUuid(detailItem.approvedByUserId)
                                  : '—')}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {formatTimestamp(detailItem.approvedAt)}
                            </div>
                          </div>
                        )}
                        {detailItem.releasedAt && (
                          <div className="sm:col-span-2 pt-2 border-t border-slate-800/70">
                            <div className="text-sky-300">Released By</div>
                            <div className="text-slate-200">
                              {detailItem.releasedByUserName ||
                                (detailItem.releasedByUserId
                                  ? shortUuid(detailItem.releasedByUserId)
                                  : '—')}{' '}
                              <span className="text-[11px] text-slate-500">
                                ({formatTimestamp(detailItem.releasedAt)})
                              </span>
                            </div>
                            {detailItem.releaseReason && (
                              <div className="text-slate-300 mt-1">
                                Reason: {detailItem.releaseReason}
                              </div>
                            )}
                          </div>
                        )}
                        {detailItem.voidedAt && (
                          <div className="sm:col-span-2 pt-2 border-t border-slate-800/70">
                            <div className="text-rose-300">Voided By</div>
                            <div className="text-slate-200">
                              {detailItem.voidedByUserName ||
                                (detailItem.voidedByUserId
                                  ? shortUuid(detailItem.voidedByUserId)
                                  : 'System / Historical')}{' '}
                              <span className="text-[11px] text-slate-500">
                                ({formatTimestamp(detailItem.voidedAt)})
                              </span>
                            </div>
                            {detailItem.voidReason && (
                              <div className="text-slate-300 mt-1">
                                Reason: {detailItem.voidReason}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Linked Recoveries */}
                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5 space-y-2">
                      <div className="text-[11px] uppercase tracking-wider text-slate-500">
                        Linked Settlement Recoveries ({detailItem.linkedRecoveries.length})
                      </div>
                      {detailItem.linkedRecoveries.length === 0 ? (
                        <div className="text-slate-500">
                          No Final Settlement recoveries are linked to this allocation.
                        </div>
                      ) : (
                        <div className="divide-y divide-slate-800/70">
                          {detailItem.linkedRecoveries.map((rec) => (
                            <div
                              key={rec.id}
                              className="py-2 flex flex-wrap items-center justify-between gap-2"
                            >
                              <div>
                                <div className="text-slate-200 font-medium">
                                  {rec.settlementNumber}
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {rec.settlementStatus} •{' '}
                                  {rec.isActive ? 'Active' : 'Excluded (Cancelled/Reversed)'}
                                </div>
                              </div>
                              <div className="tabular-nums text-emerald-300 font-medium">
                                {formatAllocationAmount(
                                  rec.recoveryAmount,
                                  detailItem.currency,
                                  detailItem.financialRedacted
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Audit History */}
                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5 space-y-2">
                      <div className="text-[11px] uppercase tracking-wider text-slate-500">
                        Audit History ({detailItem.history.length})
                      </div>
                      {detailItem.history.length === 0 ? (
                        <div className="text-slate-500">No audit entries available.</div>
                      ) : (
                        <div className="divide-y divide-slate-800/70">
                          {detailItem.history.map((entry) => (
                            <div key={entry.id} className="py-2 space-y-0.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium text-slate-200">{entry.action}</span>
                                <span className="text-[11px] text-slate-500">
                                  {formatTimestamp(entry.createdAt)}
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {entry.userName || entry.userEmail || 'System'}
                                {entry.userRole ? ` (${entry.userRole})` : ''}
                              </div>
                              {entry.details && (
                                <div className="text-[11px] text-slate-300 break-words">
                                  {entry.details}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )
              )}
            </div>

            {detailItem && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-t border-slate-800 bg-slate-950/60">
                <div className="text-[11px] text-slate-500">
                  {detailItem.status === 'DRAFT' &&
                    detailItem.createdByUserId === currentUser.id &&
                    'Four-eyes policy: another approver must approve this allocation.'}
                </div>
                <div className="flex items-center gap-2">
                  {canApprove && detailItem.status === 'DRAFT' && (
                    <button
                      type="button"
                      disabled={
                        detailItem.createdByUserId === currentUser.id ||
                        approvingId === detailItem.id
                      }
                      onClick={() => void handleApprove(detailItem)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      {approvingId === detailItem.id ? 'Approving...' : 'Approve'}
                    </button>
                  )}
                  {canReleaseOrVoid(detailItem) && (
                    <>
                      <button
                        type="button"
                        onClick={() => openReasonModal('release', detailItem)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-sky-950/70 hover:bg-sky-900 text-sky-200 border border-sky-800/60"
                      >
                        <Undo2 className="w-3.5 h-3.5" />
                        Release
                      </button>
                      <button
                        type="button"
                        onClick={() => openReasonModal('void', detailItem)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-950/70 hover:bg-rose-900 text-rose-200 border border-rose-800/60"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        Void
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setDetailItem(null);
                      setDetailError(null);
                    }}
                    className="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                  >
                    Close
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Release / Void Mandatory Reason Modal */}
      {reasonModal && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reason-modal-title"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-900 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 bg-slate-950/60">
              <h2 id="reason-modal-title" className="text-sm font-semibold text-white">
                {reasonModal.mode === 'release'
                  ? 'Release Advance Allocation'
                  : 'Void Advance Allocation'}
              </h2>
              <button
                type="button"
                disabled={isSubmittingReason}
                onClick={() => {
                  setReasonModal(null);
                  setReasonText('');
                  setReasonError(null);
                }}
                className="text-slate-400 hover:text-white p-1"
                aria-label="Close reason modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleReasonSubmit} className="p-5 space-y-4">
              <div className="text-xs text-slate-300 leading-relaxed">
                You are about to{' '}
                <strong className="text-white">
                  {reasonModal.mode === 'release' ? 'release' : 'void'}
                </strong>{' '}
                the allocation for{' '}
                <strong className="text-white">{reasonModal.allocation.employeeName}</strong> on
                voucher <strong className="text-white">{reasonModal.allocation.voucherNumber}</strong>{' '}
                (
                {formatAllocationAmount(
                  reasonModal.allocation.allocatedAmount,
                  reasonModal.allocation.currency,
                  reasonModal.allocation.financialRedacted
                )}
                ). This frees its reserved voucher capacity and records an immutable audit trail.
              </div>

              {reasonError && (
                <div className="rounded-lg border border-rose-800/60 bg-rose-950/40 px-3 py-2 flex items-start gap-2 text-xs text-rose-200">
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{reasonError}</span>
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="allocation-action-reason"
                  className="block text-xs font-medium text-slate-300"
                >
                  Mandatory Reason *
                </label>
                <textarea
                  id="allocation-action-reason"
                  value={reasonText}
                  onChange={(e) => setReasonText(e.target.value)}
                  maxLength={MAX_REASON_LENGTH}
                  rows={3}
                  required
                  placeholder={`Explain why this allocation is being ${reasonModal.mode === 'release' ? 'released' : 'voided'}...`}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                />
                <div className="text-[11px] text-slate-500 text-right">
                  {reasonText.trim().length} / {MAX_REASON_LENGTH}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  disabled={isSubmittingReason}
                  onClick={() => {
                    setReasonModal(null);
                    setReasonText('');
                    setReasonError(null);
                  }}
                  className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingReason || reasonText.trim().length === 0}
                  className={`px-4 py-2 rounded-lg text-xs font-semibold text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors ${
                    reasonModal.mode === 'release'
                      ? 'bg-sky-600 hover:bg-sky-500'
                      : 'bg-rose-600 hover:bg-rose-500'
                  }`}
                >
                  {isSubmittingReason
                    ? 'Submitting...'
                    : reasonModal.mode === 'release'
                    ? 'Confirm Release'
                    : 'Confirm Void'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
