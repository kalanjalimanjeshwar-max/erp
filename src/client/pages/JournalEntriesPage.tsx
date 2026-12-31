import React, { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import {
  BookOpen,
  Plus,
  Search,
  CheckCircle2,
  AlertCircle,
  Clock,
  RotateCcw,
  Send,
  Eye,
  Printer,
  Pencil,
  Trash2,
  X,
  FileSpreadsheet,
  ArrowRight,
  ShieldCheck,
  Scale,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import {
  JournalEntryItem,
  JournalSourceModule,
  JournalStatus,
  AccountLedgerItem,
  AuthUser,
  CompanyProfile,
  CreateJournalEntryRequest,
  UpdateJournalEntryRequest,
} from '../../shared/types.ts';
import { formatMoney, formatNumberForCurrency, getCurrencySymbol } from '../../shared/currency.ts';
import { formatDateTimeInTimezone, formatUtcTimestamp, getEffectiveTimeZone } from '../../shared/timezone.ts';
import {
  PREVIEW_JOURNALS,
  PREVIEW_ACCOUNT_LEDGERS,
  previewStore,
} from '../services/previewStore.ts';
import {
  TallyVoucherEntryModal,
  TallyVoucherAccountingPreview,
  TallyVoucherPreviewLine,
} from '../components/vouchers/TallyVoucherEntryModal.tsx';
import {
  VoucherComboboxOption,
  VoucherLedgerCombobox,
} from '../components/vouchers/VoucherLedgerCombobox.tsx';
import { focusVoucherGridCell } from '../components/vouchers/useVoucherKeyboardNavigation.ts';

const PrintableDocumentView = lazy(() =>
  import('../components/print/PrintableDocumentView.tsx').then((m) => ({
    default: m.PrintableDocumentView,
  }))
);

function generateClientIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const SOURCE_MODULE_LABELS: Record<JournalSourceModule, string> = {
  MANUAL: 'Manual',
  CONTRA: 'Contra',
  INVOICE: 'Invoice',
  RECEIPT: 'Receipt',
  PAYMENT_VOUCHER: 'Payment Voucher',
  EXPENSE_CLAIM: 'Expense Claim',
  PAYROLL: 'Payroll',
  FINAL_SETTLEMENT: 'Final Settlement',
};

function resolveJournalSourceModule(journal: JournalEntryItem): JournalSourceModule {
  if (journal.sourceModule) return journal.sourceModule;
  if (journal.voucherNumber.startsWith('CV-')) return 'CONTRA';
  return 'MANUAL';
}

function isEditableManualDraftJournal(journal: JournalEntryItem): boolean {
  const sourceModule = resolveJournalSourceModule(journal);
  return (
    journal.status === 'DRAFT' &&
    sourceModule === 'MANUAL' &&
    !journal.voucherNumber.startsWith('CV-')
  );
}

interface JournalEntriesPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  initialVoucherNumber?: string | null;
  onInitialVoucherConsumed?: () => void;
}

let journalLineDraftSeq = 0;

function createJournalLineDraftId(): string {
  journalLineDraftSeq += 1;
  return `jv-line-${journalLineDraftSeq}`;
}

interface JournalLineDraft {
  clientId: string;
  ledgerId: string;
  debit: string;
  credit: string;
  description: string;
}

function createEmptyJournalLineDraft(): JournalLineDraft {
  return {
    clientId: createJournalLineDraftId(),
    ledgerId: '',
    debit: '',
    credit: '',
    description: '',
  };
}

const COA_ROOT_TYPE_ORDER = ['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'] as const;
const COA_ROOT_TYPE_LABELS: Record<string, string> = {
  ASSET: 'Assets',
  LIABILITY: 'Liabilities',
  EQUITY: 'Equity',
  INCOME: 'Income',
  EXPENSE: 'Expenses',
};

export const JournalEntriesPage: React.FC<JournalEntriesPageProps> = ({
  currentUser,
  companyProfile,
  initialVoucherNumber,
  onInitialVoucherConsumed,
}) => {
  const baseCurrency = companyProfile?.currency || 'USD';
  const roundingPrecision = companyProfile?.roundingPrecision ?? 2;
  const currencySymbol = getCurrencySymbol(baseCurrency);
  const timezone = getEffectiveTimeZone(companyProfile?.timezone);
  const [journals, setJournals] = useState<JournalEntryItem[]>([]);
  const [ledgers, setLedgers] = useState<AccountLedgerItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Filters
  const [statusFilter, setStatusFilter] = useState<JournalStatus | 'ALL'>('ALL');
  const [ledgerFilter, setLedgerFilter] = useState('');
  const [sourceModuleFilter, setSourceModuleFilter] = useState<JournalSourceModule | 'ALL'>('ALL');
  const [search, setSearch] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // View & Print modals
  const [viewingJournal, setViewingJournal] = useState<JournalEntryItem | null>(null);
  const [isLoadingViewJournal, setIsLoadingViewJournal] = useState(false);
  const viewFetchSeqRef = useRef(0);
  const [printingJournal, setPrintingJournal] = useState<JournalEntryItem | null>(null);
  const [loadingPrintJournalId, setLoadingPrintJournalId] = useState<string | null>(null);
  const printFetchSeqRef = useRef(0);
  const editFetchSeqRef = useRef(0);
  useEffect(() => () => {
    printFetchSeqRef.current += 1;
    viewFetchSeqRef.current += 1;
    editFetchSeqRef.current += 1;
  }, []);

  // Reversal modal
  const [reversingJournal, setReversingJournal] = useState<JournalEntryItem | null>(null);
  const [reversalReason, setReversalReason] = useState('');
  const [isReversing, setIsReversing] = useState(false);

  // Delete Draft modal (in-app confirmation — never window.confirm)
  const [deletingJournal, setDeletingJournal] = useState<JournalEntryItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Create / Edit Draft Voucher Modal
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [editingJournal, setEditingJournal] = useState<JournalEntryItem | null>(null);
  const [entryDate, setEntryDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [reference, setReference] = useState('');
  const [narration, setNarration] = useState('');
  const [draftLines, setDraftLines] = useState<JournalLineDraft[]>(() => [
    createEmptyJournalLineDraft(),
    createEmptyJournalLineDraft(),
  ]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const journalGridRef = useRef<HTMLDivElement | null>(null);
  const submissionIdempotencyKeyRef = useRef<{ key: string; autoPost: boolean } | null>(null);
  const pendingOpenVoucherRef = useRef<string | null>(null);

  const isPreview = Boolean(currentUser?.isPreview);
  const canCreateAccounting = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.ACCOUNTING?.CREATE === true ||
      (currentUser?.effectivePermissions === undefined &&
        (currentUser?.role === 'ADMIN' || currentUser?.role === 'VICE_ADMIN'))
  );
  const canEditAccounting = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.ACCOUNTING?.EDIT === true ||
      (currentUser?.effectivePermissions === undefined &&
        (currentUser?.role === 'ADMIN' || currentUser?.role === 'VICE_ADMIN'))
  );
  const canDeleteAccounting = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.ACCOUNTING?.DELETE === true ||
      (currentUser?.effectivePermissions === undefined && currentUser?.role === 'ADMIN')
  );
  const canApproveAccounting = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.ACCOUNTING?.APPROVE === true ||
      (currentUser?.effectivePermissions === undefined && currentUser?.role === 'ADMIN')
  );

  // Consume deep-link voucher number from Invoices, Receipts, or Payment Vouchers
  useEffect(() => {
    const target = initialVoucherNumber?.trim();
    if (!target) return;
    pendingOpenVoucherRef.current = target;
    setStatusFilter('ALL');
    setLedgerFilter('');
    setSourceModuleFilter('ALL');
    setFromDate('');
    setToDate('');
    setSearch(target);
    onInitialVoucherConsumed?.();
  }, [initialVoucherNumber, onInitialVoucherConsumed]);

  const fetchJournalsAndLedgers = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);

    // In Preview Mode, use in-memory demo journal data while PostgreSQL is offline
    if (isPreview) {
      let filtered = previewStore.getJournals({
        status: statusFilter === 'ALL' ? undefined : statusFilter,
        search: search.trim() || undefined,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
      });
      if (ledgerFilter) {
        filtered = filtered.filter((j) => j.lines.some((l) => l.ledgerId === ledgerFilter));
      }
      if (sourceModuleFilter !== 'ALL') {
        filtered = filtered.filter((j) => resolveJournalSourceModule(j) === sourceModuleFilter);
      }
      setJournals(filtered);
      setLedgers(previewStore.getAccountLedgers({ isActive: true }));
      setIsLoading(false);
      return;
    }

    try {
      const [jData, lData] = await Promise.all([
        api.getJournals({
          status: statusFilter === 'ALL' ? undefined : statusFilter,
          ledgerId: ledgerFilter || undefined,
          sourceModule: sourceModuleFilter === 'ALL' ? undefined : sourceModuleFilter,
          search: search.trim() || undefined,
          fromDate: fromDate || undefined,
          toDate: toDate || undefined,
        }),
        api.getAccountLedgers({ isActive: true }),
      ]);
      setJournals(jData);
      setLedgers(lData);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to load journals.');
      }
    } finally {
      setIsLoading(false);
    }
  }, [isPreview, statusFilter, ledgerFilter, sourceModuleFilter, search, fromDate, toDate]);

  useEffect(() => {
    fetchJournalsAndLedgers();
  }, [fetchJournalsAndLedgers]);

  const handleCloseViewJournal = useCallback(() => {
    viewFetchSeqRef.current += 1;
    setIsLoadingViewJournal(false);
    setViewingJournal(null);
  }, []);

  const handleOpenViewJournal = useCallback(
    async (journal: JournalEntryItem) => {
      const seq = ++viewFetchSeqRef.current;
      setErrorMessage(null);
      if (isPreview) {
        const fresh =
          previewStore.getJournals({}).find((item) => item.id === journal.id) || journal;
        setViewingJournal(fresh);
        setIsLoadingViewJournal(false);
        return;
      }
      setViewingJournal(journal);
      setIsLoadingViewJournal(true);
      try {
        const fresh = await api.getJournal(journal.id);
        if (viewFetchSeqRef.current !== seq) return;
        setViewingJournal(fresh);
      } catch (err: unknown) {
        if (viewFetchSeqRef.current !== seq) return;
        setErrorMessage(
          err instanceof ApiError
            ? err.message
            : `Failed to refresh latest details for Journal Voucher ${journal.voucherNumber}.`
        );
      } finally {
        if (viewFetchSeqRef.current === seq) {
          setIsLoadingViewJournal(false);
        }
      }
    },
    [isPreview]
  );

  useEffect(() => {
    if (!viewingJournal || printingJournal) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        handleCloseViewJournal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [viewingJournal, printingJournal, handleCloseViewJournal]);

  useEffect(() => {
    if (!reversingJournal || isReversing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setReversingJournal(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [reversingJournal, isReversing]);

  useEffect(() => {
    if (!deletingJournal || isDeleting) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDeletingJournal(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [deletingJournal, isDeleting]);

  // Auto-open deep-linked voucher once loaded
  useEffect(() => {
    const target = pendingOpenVoucherRef.current;
    if (!target || isLoading) return;
    const match = journals.find(
      (j) => j.voucherNumber.toLowerCase() === target.toLowerCase()
    );
    if (match) {
      void handleOpenViewJournal(match);
      pendingOpenVoucherRef.current = null;
    }
  }, [journals, isLoading, handleOpenViewJournal]);

  // Balance calculation for modal lines
  const totalDebitModal = draftLines.reduce((sum, line) => {
    const val = parseFloat(line.debit) || 0;
    return sum + val;
  }, 0);

  const totalCreditModal = draftLines.reduce((sum, line) => {
    const val = parseFloat(line.credit) || 0;
    return sum + val;
  }, 0);

  const difference = Math.abs(totalDebitModal - totalCreditModal);
  const isBalanced =
    draftLines.length >= 2 &&
    totalDebitModal > 0 &&
    totalCreditModal > 0 &&
    difference < 0.0001;

  const balancingSide: 'debit' | 'credit' | null =
    difference >= 0.0001 ? (totalDebitModal > totalCreditModal ? 'credit' : 'debit') : null;

  const journalLedgerOptions = useMemo<VoucherComboboxOption[]>(() => {
    const ordered: AccountLedgerItem[] = [];
    for (const rootType of COA_ROOT_TYPE_ORDER) {
      ordered.push(...ledgers.filter((l) => l.rootType === rootType));
    }
    ordered.push(
      ...ledgers.filter(
        (l) => !COA_ROOT_TYPE_ORDER.includes(l.rootType as (typeof COA_ROOT_TYPE_ORDER)[number])
      )
    );
    return ordered.map((l) => ({
      id: l.id,
      label: l.name,
      code: l.code || null,
      group: l.groupName || COA_ROOT_TYPE_LABELS[l.rootType] || l.rootType,
      badge: l.rootType,
      badgeTone:
        l.rootType === 'ASSET'
          ? 'info'
          : l.rootType === 'INCOME'
          ? 'positive'
          : l.rootType === 'EXPENSE'
          ? 'warning'
          : 'default',
      keywords: `${l.rootType} ${COA_ROOT_TYPE_LABELS[l.rootType] || ''} ${l.groupName || ''}`,
    }));
  }, [ledgers]);

  const handleAddLine = () => {
    const nextRowIndex = draftLines.length;
    setDraftLines((prev) => [...prev, createEmptyJournalLineDraft()]);
    focusVoucherGridCell(journalGridRef.current, nextRowIndex, 0);
  };

  const handleRemoveLine = (idx: number) => {
    if (draftLines.length <= 2) return;
    const targetRow = Math.min(idx, draftLines.length - 2);
    setDraftLines((prev) => (prev.length <= 2 ? prev : prev.filter((_, i) => i !== idx)));
    focusVoucherGridCell(journalGridRef.current, targetRow, 0);
  };

  const handleLineChange = (
    idx: number,
    field: Exclude<keyof JournalLineDraft, 'clientId'>,
    val: string
  ) => {
    setDraftLines((prev) => {
      const updated = [...prev];
      if (field === 'debit' && val) {
        updated[idx] = { ...updated[idx], debit: val, credit: '' };
      } else if (field === 'credit' && val) {
        updated[idx] = { ...updated[idx], credit: val, debit: '' };
      } else {
        updated[idx] = { ...updated[idx], [field]: val };
      }
      return updated;
    });
  };

  const handleApplyBalancingRemainder = () => {
    if (!balancingSide || difference < 0.0001) return;
    const formattedDiff = difference.toFixed(4);
    setDraftLines((prev) => {
      const emptyIdx = prev.findIndex((line) => {
        const d = parseFloat(line.debit) || 0;
        const c = parseFloat(line.credit) || 0;
        return d === 0 && c === 0;
      });
      if (emptyIdx >= 0) {
        const updated = [...prev];
        updated[emptyIdx] = {
          ...updated[emptyIdx],
          debit: balancingSide === 'debit' ? formattedDiff : '',
          credit: balancingSide === 'credit' ? formattedDiff : '',
        };
        return updated;
      }
      const nextLine = createEmptyJournalLineDraft();
      nextLine[balancingSide] = formattedDiff;
      return [...prev, nextLine];
    });
  };

  const resetVoucherForm = () => {
    setEditingJournal(null);
    setEntryDate(new Date().toISOString().split('T')[0]);
    setReference('');
    setNarration('');
    setDraftLines([
      createEmptyJournalLineDraft(),
      createEmptyJournalLineDraft(),
    ]);
  };

  const handleOpenCreateModal = () => {
    if (!canCreateAccounting) return;
    editFetchSeqRef.current += 1;
    submissionIdempotencyKeyRef.current = null;
    if (editingJournal) {
      resetVoucherForm();
    }
    setErrorMessage(null);
    setIsCreateModalOpen(true);
  };

  const handleOpenEditJournal = async (journal: JournalEntryItem) => {
    if (!canEditAccounting || !isEditableManualDraftJournal(journal)) return;
    const seq = ++editFetchSeqRef.current;
    submissionIdempotencyKeyRef.current = null;
    setErrorMessage(null);
    setSuccessMessage(null);
    setActionLoadingId(journal.id);

    try {
      const fresh = isPreview
        ? previewStore.getJournalById(journal.id) || journal
        : await api.getJournal(journal.id);
      if (editFetchSeqRef.current !== seq) return;

      if (!isEditableManualDraftJournal(fresh)) {
        setErrorMessage(
          `Journal Voucher ${fresh.voucherNumber} is no longer an editable manual DRAFT.`
        );
        return;
      }

      setViewingJournal(null);
      setEditingJournal(fresh);
      setEntryDate(fresh.entryDate);
      setReference(fresh.reference || '');
      setNarration(fresh.narration || '');
      const hydratedLines: JournalLineDraft[] =
        fresh.lines && fresh.lines.length >= 2
          ? fresh.lines.map((l) => {
              const debNum = parseFloat(l.debit) || 0;
              const credNum = parseFloat(l.credit) || 0;
              return {
                clientId: createJournalLineDraftId(),
                ledgerId: l.ledgerId,
                debit: debNum > 0 ? l.debit : '',
                credit: credNum > 0 ? l.credit : '',
                description: l.description || '',
              };
            })
          : [createEmptyJournalLineDraft(), createEmptyJournalLineDraft()];
      setDraftLines(hydratedLines);
      setIsCreateModalOpen(true);
    } catch (err: unknown) {
      if (editFetchSeqRef.current !== seq) return;
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : `Failed to load Journal Voucher ${journal.voucherNumber} for editing.`
      );
    } finally {
      if (editFetchSeqRef.current === seq) {
        setActionLoadingId(null);
      }
    }
  };

  const handleCloseCreateModal = () => {
    editFetchSeqRef.current += 1;
    submissionIdempotencyKeyRef.current = null;
    setIsCreateModalOpen(false);
    if (editingJournal) {
      resetVoucherForm();
    }
  };

  const submitVoucher = async (autoPost: boolean) => {
    setErrorMessage(null);
    setSuccessMessage(null);

    const isEditing = Boolean(editingJournal);
    if (isEditing) {
      if (!canEditAccounting) {
        setErrorMessage('You do not have ACCOUNTING:EDIT permission to update draft journal vouchers.');
        return;
      }
    } else {
      if (!canCreateAccounting) {
        setErrorMessage('You do not have ACCOUNTING:CREATE permission to create journal vouchers.');
        return;
      }

      if (autoPost && !canApproveAccounting) {
        setErrorMessage(
          'You do not have ACCOUNTING:APPROVE permission to post journal vouchers immediately. Save as Draft instead.'
        );
        return;
      }
    }

    if (!narration.trim()) {
      setErrorMessage('Narration / description is required.');
      return;
    }

    if (!isBalanced) {
      setErrorMessage('Total debits must equal total credits and be greater than 0.');
      return;
    }

    for (let i = 0; i < draftLines.length; i++) {
      const line = draftLines[i];
      if (!line.ledgerId) {
        setErrorMessage(`Please select a valid ledger on line ${i + 1}.`);
        return;
      }
      const deb = parseFloat(line.debit) || 0;
      const cred = parseFloat(line.credit) || 0;
      if (deb === 0 && cred === 0) {
        setErrorMessage(`Line ${i + 1} must have either a debit or credit amount.`);
        return;
      }
    }

    if (editingJournal) {
      setIsSubmitting(true);
      try {
        const updatePayload: UpdateJournalEntryRequest = {
          entryDate,
          reference: reference.trim() || null,
          narration: narration.trim(),
          lines: draftLines.map((l) => ({
            ledgerId: l.ledgerId,
            debit: l.debit ? parseFloat(l.debit).toFixed(4) : '0.0000',
            credit: l.credit ? parseFloat(l.credit).toFixed(4) : '0.0000',
            description: l.description.trim() || null,
          })),
        };

        if (isPreview) {
          const updated = previewStore.updateJournalDraft(
            editingJournal.id,
            updatePayload
          );
          setSuccessMessage(
            `[Preview Demo] Journal Voucher ${updated.voucherNumber} draft updated in-memory. Not saved to database.`
          );
          setIsCreateModalOpen(false);
          resetVoucherForm();
          fetchJournalsAndLedgers();
          return;
        }

        const updated = await api.updateJournal(editingJournal.id, updatePayload);
        setSuccessMessage(`Journal Voucher ${updated.voucherNumber} draft updated successfully.`);
        setIsCreateModalOpen(false);
        resetVoucherForm();
        fetchJournalsAndLedgers();
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          setErrorMessage(err.message);
        } else {
          setErrorMessage('Failed to update draft journal entry.');
        }
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    const effectiveAutoPost = Boolean(autoPost && canApproveAccounting);
    if (
      !submissionIdempotencyKeyRef.current ||
      submissionIdempotencyKeyRef.current.autoPost !== effectiveAutoPost
    ) {
      submissionIdempotencyKeyRef.current = {
        key: generateClientIdempotencyKey('jv'),
        autoPost: effectiveAutoPost,
      };
    }

    setIsSubmitting(true);
    try {
      const payload: CreateJournalEntryRequest = {
        entryDate,
        reference: reference.trim() || undefined,
        narration: narration.trim(),
        autoPost: effectiveAutoPost,
        idempotencyKey: submissionIdempotencyKeyRef.current.key,
        lines: draftLines.map((l) => ({
          ledgerId: l.ledgerId,
          debit: l.debit ? parseFloat(l.debit).toFixed(4) : '0.0000',
          credit: l.credit ? parseFloat(l.credit).toFixed(4) : '0.0000',
          description: l.description.trim() || undefined,
        })),
      };

      if (isPreview) {
        const created = previewStore.createJournal(payload, currentUser);
        if (effectiveAutoPost) {
          const posted = previewStore.postJournal(created.id, currentUser);
          setSuccessMessage(
            `[Preview Demo] Journal Voucher ${posted.voucherNumber} created and posted in-memory. Not saved to database.`
          );
        } else {
          setSuccessMessage(
            `[Preview Demo] Journal Voucher ${created.voucherNumber} created as DRAFT in-memory. Not saved to database.`
          );
        }
        submissionIdempotencyKeyRef.current = null;
        setIsCreateModalOpen(false);
        resetVoucherForm();
        fetchJournalsAndLedgers();
        return;
      }

      const created = await api.createJournal(payload);
      setSuccessMessage(
        effectiveAutoPost
          ? `Journal Voucher ${created.voucherNumber} created and posted successfully.`
          : `Journal Voucher ${created.voucherNumber} created as DRAFT.`
      );
      submissionIdempotencyKeyRef.current = null;
      setIsCreateModalOpen(false);
      resetVoucherForm();
      fetchJournalsAndLedgers();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to create journal entry.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmDeleteJournal = async () => {
    if (!deletingJournal || !canDeleteAccounting || !isEditableManualDraftJournal(deletingJournal)) {
      return;
    }
    setIsDeleting(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      if (isPreview) {
        const deleted = previewStore.deleteJournalDraft(deletingJournal.id);
        if (viewingJournal?.id === deletingJournal.id) {
          setViewingJournal(null);
        }
        setSuccessMessage(
          `[Preview Demo] Draft Journal Voucher ${deleted.voucherNumber} deleted in-memory.`
        );
        setDeletingJournal(null);
        fetchJournalsAndLedgers();
        return;
      }

      const deleted = await api.deleteJournal(deletingJournal.id);
      if (viewingJournal?.id === deletingJournal.id) {
        setViewingJournal(null);
      }
      setSuccessMessage(`Draft Journal Voucher ${deleted.voucherNumber} deleted successfully.`);
      setDeletingJournal(null);
      fetchJournalsAndLedgers();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to delete draft journal voucher.');
      }
      setDeletingJournal(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleCreateVoucher = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitVoucher(false);
  };

  const openPrintPreview = async (journal: JournalEntryItem) => {
    const seq = ++printFetchSeqRef.current;
    setErrorMessage(null);
    if (isPreview) {
      setPrintingJournal(journal);
      return;
    }
    setLoadingPrintJournalId(journal.id);
    try {
      const fresh = await api.getJournal(journal.id);
      if (printFetchSeqRef.current !== seq) return;
      setPrintingJournal(fresh);
    } catch (err: unknown) {
      if (printFetchSeqRef.current !== seq) return;
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : `Failed to load latest details for Journal Voucher ${journal.voucherNumber}.`
      );
    } finally {
      if (printFetchSeqRef.current === seq) {
        setLoadingPrintJournalId(null);
      }
    }
  };

  const handlePostJournal = async (journal: JournalEntryItem) => {
    setActionLoadingId(journal.id);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      if (currentUser?.isPreview) {
        const posted = previewStore.postJournal(journal.id, currentUser);
        setSuccessMessage(
          `[Preview Demo] Voucher ${posted.voucherNumber} posted in-memory. Financial statements updated.`
        );
        fetchJournalsAndLedgers();
        return;
      }

      const posted = await api.postJournal(journal.id);
      setSuccessMessage(`Voucher ${posted.voucherNumber} posted successfully.`);
      fetchJournalsAndLedgers();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to post journal.');
      }
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleReverseJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reversingJournal) return;

    setIsReversing(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      if (currentUser?.isPreview) {
        const res = previewStore.reverseJournal(
          reversingJournal.id,
          reversalReason.trim(),
          currentUser
        );
        setSuccessMessage(
          `[Preview Demo] Voucher ${res.original.voucherNumber} reversed in-memory. Reversal entry created: ${res.reversal.voucherNumber}.`
        );
        setReversingJournal(null);
        setReversalReason('');
        fetchJournalsAndLedgers();
        return;
      }

      const res = await api.reverseJournal(reversingJournal.id, reversalReason.trim());
      setSuccessMessage(
        `Voucher ${res.original.voucherNumber} reversed. Reversal entry created: ${res.reversal.voucherNumber}.`
      );
      setReversingJournal(null);
      setReversalReason('');
      fetchJournalsAndLedgers();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to reverse journal voucher.');
      }
    } finally {
      setIsReversing(false);
    }
  };

  const getStatusBadge = (status: JournalStatus) => {
    switch (status) {
      case 'DRAFT':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-950/60 text-amber-300 border border-amber-800/60">
            <Clock className="w-3 h-3" /> Draft
          </span>
        );
      case 'POSTED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-950/60 text-emerald-300 border border-emerald-800/60">
            <CheckCircle2 className="w-3 h-3" /> Posted
          </span>
        );
      case 'REVERSED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-purple-950/60 text-purple-300 border border-purple-800/60">
            <RotateCcw className="w-3 h-3" /> Reversed
          </span>
        );
    }
  };

  return (
    <div className="space-y-6">
      {/* Page Title */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <FileSpreadsheet className="w-6 h-6 text-indigo-400" />
            General Journal &amp; Vouchers
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Double-entry journal engine with strict debit/credit equality, sequential numbering, and immutable audit trails
          </p>
        </div>

        {canCreateAccounting && (
          <button
            onClick={handleOpenCreateModal}
            title="New Journal Voucher"
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold shadow-md transition bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>New Journal Voucher</span>
          </button>
        )}
      </div>

      {/* Preview Mode Notice */}
      {currentUser?.isPreview && (
        <div className="bg-amber-950/60 border border-amber-800/70 rounded-xl p-4 text-xs text-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 shadow">
          <div className="flex items-center gap-2.5">
            <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0" />
            <div>
              <strong className="text-amber-100">Preview Mode — In-Memory General Journal</strong>
              <p className="text-amber-300/80 mt-0.5">
                Voucher drafting, posting, and reversals operate in-memory and update all financial reports with double-entry consistency without persisting to PostgreSQL.
              </p>
            </div>
          </div>
          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-900/60 border border-amber-700/60 text-amber-300 self-start sm:self-auto shrink-0">
            In-Memory Simulation
          </span>
        </div>
      )}

      {/* Messages */}
      {!isCreateModalOpen && errorMessage && (
        <div className="bg-red-950/60 border border-red-800/60 rounded-xl p-3.5 text-xs text-red-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button onClick={() => setErrorMessage(null)} className="text-red-400 hover:text-red-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMessage && (
        <div className="bg-emerald-950/60 border border-emerald-800/60 rounded-xl p-3.5 text-xs text-emerald-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button onClick={() => setSuccessMessage(null)} className="text-emerald-400 hover:text-emerald-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Controls & Filter Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {(['ALL', 'DRAFT', 'POSTED', 'REVERSED'] as const).map((s) => (
            <button
              key={s}
              onClick={() => setStatusFilter(s)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                statusFilter === s
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-800 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
              }`}
            >
              {s === 'ALL' ? 'All Vouchers' : s}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              placeholder="Search voucher, reference, or narration..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9 pr-3 py-1.5 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 placeholder-slate-400 focus:outline-none focus:border-indigo-500 w-48 sm:w-56"
            />
          </div>

          <select
            aria-label="Filter by source module"
            value={sourceModuleFilter}
            onChange={(e) => setSourceModuleFilter(e.target.value as JournalSourceModule | 'ALL')}
            className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
          >
            <option value="ALL">All Sources</option>
            <option value="MANUAL">Manual</option>
            <option value="CONTRA">Contra</option>
            <option value="INVOICE">Invoice</option>
            <option value="RECEIPT">Receipt</option>
            <option value="PAYMENT_VOUCHER">Payment Voucher</option>
            <option value="EXPENSE_CLAIM">Expense Claim</option>
            <option value="PAYROLL">Payroll</option>
          </select>

          <select
            aria-label="Filter by ledger"
            value={ledgerFilter}
            onChange={(e) => setLedgerFilter(e.target.value)}
            className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500 max-w-[200px]"
          >
            <option value="">All Ledgers</option>
            {ledgers.map((l) => (
              <option key={l.id} value={l.id}>
                {l.code ? `[${l.code}] ` : ''}
                {l.name}
              </option>
            ))}
          </select>

          <input
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            title="From Date"
          />
          <span className="text-slate-400 text-xs">to</span>
          <input
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            title="To Date"
          />
          {(fromDate || toDate || search || ledgerFilter || sourceModuleFilter !== 'ALL') && (
            <button
              type="button"
              onClick={() => {
                setFromDate('');
                setToDate('');
                setSearch('');
                setLedgerFilter('');
                setSourceModuleFilter('ALL');
              }}
              className="text-[11px] text-slate-400 hover:text-slate-200 px-2 py-1 cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Journal Vouchers Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="bg-slate-950/80 text-[11px] font-semibold text-slate-400 uppercase tracking-wider border-b border-slate-800">
              <tr>
                <th className="py-3 px-4">Voucher No</th>
                <th className="py-3 px-4">Date</th>
                <th className="py-3 px-4">Narration</th>
                <th className="py-3 px-4 text-right">Debit</th>
                <th className="py-3 px-4 text-right">Credit</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Created By</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-sans">
              {isLoading ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    Loading journals...
                  </td>
                </tr>
              ) : journals.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    No journal vouchers found matching current criteria.
                  </td>
                </tr>
              ) : (
                journals.map((j) => {
                  const sourceModule = resolveJournalSourceModule(j);
                  const isContraVoucher =
                    sourceModule === 'CONTRA' || j.voucherNumber.startsWith('CV-');
                  const isEditableDraft = isEditableManualDraftJournal(j);
                  const canEditRow = isEditableDraft && canEditAccounting;
                  const canDeleteRow = isEditableDraft && canDeleteAccounting;
                  const canPostRow =
                    j.status === 'DRAFT' && canApproveAccounting && !isContraVoucher;
                  const isDirectlyReversible =
                    j.isReversibleDirectly !== undefined
                      ? j.isReversibleDirectly
                      : sourceModule === 'MANUAL' && !j.reversalOfId;
                  const canReverseRow =
                    j.status === 'POSTED' &&
                    canApproveAccounting &&
                    !j.reversalOfId &&
                    isDirectlyReversible;

                  return (
                  <tr key={j.id} className="hover:bg-slate-800/40 transition">
                    <td className="py-3 px-4 font-mono font-medium text-slate-100">
                      <div className="flex items-center gap-1.5">
                        <span>{j.voucherNumber}</span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-slate-800 text-slate-300 border border-slate-700">
                          {SOURCE_MODULE_LABELS[sourceModule]}
                        </span>
                      </div>
                      {j.reference && (
                        <div className="text-[10px] text-slate-400 font-sans">Ref: {j.reference}</div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-300 whitespace-nowrap">{j.entryDate}</td>
                    <td className="py-3 px-4 text-slate-300 max-w-xs truncate" title={j.narration}>
                      {j.narration}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-medium text-emerald-400 tabular-nums">
                      {formatMoney(j.totalDebit, baseCurrency, { decimals: roundingPrecision })}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-medium text-emerald-400 tabular-nums">
                      {formatMoney(j.totalCredit, baseCurrency, { decimals: roundingPrecision })}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">{getStatusBadge(j.status)}</td>
                    <td className="py-3 px-4 text-slate-400 whitespace-nowrap">
                      {j.createdByUserName || 'System'}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenViewJournal(j)}
                          className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] font-medium transition cursor-pointer"
                          title="View Lines"
                          aria-label={`View Journal Voucher ${j.voucherNumber}`}
                        >
                          <Eye className="w-3.5 h-3.5 inline mr-1" />
                          View
                        </button>

                        <button
                          type="button"
                          disabled={loadingPrintJournalId === j.id}
                          onClick={() => openPrintPreview(j)}
                          className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                          title="Print Journal Voucher"
                          aria-label={`Print Journal Voucher ${j.voucherNumber}`}
                        >
                          <Printer className="w-3.5 h-3.5 inline mr-1" />
                          {loadingPrintJournalId === j.id ? 'Loading...' : 'Print'}
                        </button>

                        {canEditRow && (
                          <button
                            type="button"
                            data-testid={`edit-journal-btn-${j.voucherNumber}`}
                            aria-label={`Edit Draft Journal Voucher ${j.voucherNumber}`}
                            disabled={actionLoadingId === j.id}
                            onClick={() => handleOpenEditJournal(j)}
                            className="px-2 py-1 bg-amber-950/70 hover:bg-amber-900/80 border border-amber-700/60 text-amber-200 rounded text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                            title="Edit Draft Journal Voucher"
                          >
                            <Pencil className="w-3.5 h-3.5 inline mr-1" />
                            Edit
                          </button>
                        )}

                        {canDeleteRow && (
                          <button
                            type="button"
                            data-testid={`delete-journal-btn-${j.voucherNumber}`}
                            aria-label={`Delete Draft Journal Voucher ${j.voucherNumber}`}
                            disabled={actionLoadingId === j.id}
                            onClick={() => setDeletingJournal(j)}
                            className="px-2 py-1 bg-red-950/70 hover:bg-red-900/80 border border-red-800/60 text-red-300 rounded text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                            title="Delete Draft Journal Voucher"
                          >
                            <Trash2 className="w-3.5 h-3.5 inline mr-1" />
                            Delete
                          </button>
                        )}

                        {canPostRow && (
                          <button
                            onClick={() => handlePostJournal(j)}
                            disabled={actionLoadingId === j.id}
                            className="px-2 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded text-[11px] font-medium transition cursor-pointer"
                            title="Post Journal"
                          >
                            <Send className="w-3.5 h-3.5 inline mr-1" />
                            Post
                          </button>
                        )}

                        {canReverseRow && (
                          <button
                            onClick={() => {
                              setReversingJournal(j);
                              setReversalReason('');
                            }}
                            className="px-2 py-1 bg-purple-950/80 hover:bg-purple-900 border border-purple-800/80 text-purple-300 rounded text-[11px] font-medium transition cursor-pointer"
                            title="Reverse Voucher"
                          >
                            <RotateCcw className="w-3.5 h-3.5 inline mr-1" />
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

      {/* 1. Create Journal Voucher Modal (Shared Tally-Style Voucher Shell) */}
      {(() => {
        const previewLines: TallyVoucherPreviewLine[] = draftLines
          .filter((line) => {
            const deb = parseFloat(line.debit) || 0;
            const cred = parseFloat(line.credit) || 0;
            return Boolean(line.ledgerId) || deb > 0 || cred > 0;
          })
          .map((line, idx) => {
            const ledger = ledgers.find((l) => l.id === line.ledgerId);
            const deb = parseFloat(line.debit) || 0;
            const cred = parseFloat(line.credit) || 0;
            const side: 'DR' | 'CR' = cred > 0 && deb === 0 ? 'CR' : 'DR';
            const amt = side === 'DR' ? deb : cred;
            return {
              id: `jv-preview-${line.clientId}`,
              side,
              accountLabel: ledger
                ? `${ledger.code ? `[${ledger.code}] ` : ''}${ledger.name} (${ledger.rootType})`
                : `Line ${idx + 1} — Select Account Ledger`,
              detail: line.description.trim() || undefined,
              formattedAmount: formatMoney(amt, baseCurrency, { decimals: 4 }),
            };
          });

        const journalAccountingPreview: TallyVoucherAccountingPreview = {
          heading: 'Live Double-Entry Preview (Manual Journal Voucher)',
          postingNote: canApproveAccounting
            ? 'Save as Draft or Post Immediately (Decimal(18,4))'
            : 'Saves as DRAFT pending ACCOUNTING:APPROVE posting',
          layout: 'compact',
          lines: previewLines,
          totalLabel: isBalanced ? 'Total (Balanced Entry)' : 'Total (Out of Balance)',
          totalDebitFormatted: formatMoney(totalDebitModal, baseCurrency, { decimals: 4 }),
          totalCreditFormatted: formatMoney(totalCreditModal, baseCurrency, { decimals: 4 }),
          metrics: [
            {
              label: 'Status',
              value: isBalanced ? 'Balanced' : 'Out of Balance',
              tone: isBalanced ? 'positive' : 'warning',
            },
            {
              label: 'Difference',
              value: formatMoney(difference, baseCurrency, { decimals: 4 }),
              tone: isBalanced ? 'positive' : 'warning',
            },
            {
              label: 'Lines',
              value: String(draftLines.length),
              tone: 'default',
            },
          ],
        };

        return (
          <TallyVoucherEntryModal
            isOpen={isCreateModalOpen}
            mode="JOURNAL"
            title={
              editingJournal
                ? `Edit Draft Journal Voucher ${editingJournal.voucherNumber}`
                : 'Create Double-Entry Journal Voucher'
            }
            subtitle={
              editingJournal
                ? 'Unposted DRAFT editing — full double-entry balance and fiscal period checks apply on save'
                : 'Postings are strictly balanced at database level with Decimal(18,4) precision'
            }
            voucherTypeLabel="Journal Voucher"
            voucherNumberDisplay={editingJournal ? editingJournal.voucherNumber : 'Auto-generated'}
            statusBadge={
              editingJournal
                ? 'DRAFT · Editing'
                : canApproveAccounting
                ? 'Manual · Draft or Post'
                : 'Manual · Draft Only'
            }
            closeAriaLabel={
              editingJournal
                ? `Close Edit Draft Journal Voucher ${editingJournal.voucherNumber} Modal`
                : 'Close Create Double-Entry Journal Voucher Modal'
            }
            onClose={handleCloseCreateModal}
            onSubmit={handleCreateVoucher}
            maxWidthClass="max-w-4xl"
            feedbackRegion={
              errorMessage ? (
                <div
                  role="alert"
                  className="bg-red-950/60 border border-red-800/60 rounded-xl p-3 text-xs text-red-200 flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                    <span>{errorMessage}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setErrorMessage(null)}
                    className="text-red-400 hover:text-red-200 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ) : undefined
            }
            dateControl={
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  Entry Date <span className="text-red-400">*</span>
                </label>
                <input
                  type="date"
                  required
                  value={entryDate}
                  onChange={(e) => setEntryDate(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>
            }
            accountHeader={
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Reference / Bill No
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. INV-10492"
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 placeholder-slate-400 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="flex flex-col justify-end">
                  <div className="px-3 py-2 rounded-xl bg-slate-900/70 border border-slate-800 text-[11px] text-slate-400">
                    Currency: <span className="font-mono font-semibold text-slate-200">{baseCurrency}</span> • Minimum 2 balanced debit/credit lines required
                  </div>
                </div>
              </div>
            }
            particularsHeading="Posting Lines (Minimum 2 required)"
            particularsMeta={
              <button
                type="button"
                onClick={handleAddLine}
                className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-indigo-400" />
                <span>Add Line</span>
              </button>
            }
            particularsBody={
              <div className="space-y-3" ref={journalGridRef}>
                <div className="border border-slate-800 rounded-xl overflow-visible">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-950 text-slate-400 text-[11px] uppercase tracking-wider border-b border-slate-800">
                      <tr>
                        <th className="py-2.5 px-3 w-10 rounded-tl-xl">#</th>
                        <th className="py-2.5 px-3 w-[38%]">Account Ledger</th>
                        <th className="py-2.5 px-3">Line Description</th>
                        <th className="py-2.5 px-3 w-32 text-right">Debit ({currencySymbol})</th>
                        <th className="py-2.5 px-3 w-32 text-right">Credit ({currencySymbol})</th>
                        <th className="py-2.5 px-3 w-10 rounded-tr-xl"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800 bg-slate-900/40">
                      {draftLines.map((line, idx) => (
                        <tr key={line.clientId}>
                          <td className="py-2 px-3 text-slate-400 font-mono text-center">
                            {idx + 1}
                          </td>
                          <td className="py-2 px-3">
                            <VoucherLedgerCombobox
                              required
                              inputTestId={`journal-line-ledger-${idx}`}
                              ariaLabel={`Line ${idx + 1} account ledger`}
                              value={line.ledgerId}
                              options={journalLedgerOptions}
                              onChange={(nextId) => handleLineChange(idx, 'ledgerId', nextId)}
                              placeholder="Search ledger by name, code, or group..."
                              noResultsText="No matching ledgers found."
                              gridRow={idx}
                              gridCol={0}
                              accentColor="violet"
                            />
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="text"
                              placeholder="Optional item detail"
                              data-grid-row={idx}
                              data-grid-col={1}
                              value={line.description}
                              onChange={(e) =>
                                handleLineChange(idx, 'description', e.target.value)
                              }
                              className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-200 placeholder-slate-400 focus:outline-none focus:border-indigo-500"
                            />
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="number"
                              step="0.0001"
                              min="0"
                              placeholder="0.0000"
                              data-grid-row={idx}
                              data-grid-col={2}
                              value={line.debit}
                              onChange={(e) => handleLineChange(idx, 'debit', e.target.value)}
                              className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-200 text-right font-mono focus:outline-none focus:border-indigo-500"
                            />
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="number"
                              step="0.0001"
                              min="0"
                              placeholder="0.0000"
                              data-grid-row={idx}
                              data-grid-col={3}
                              value={line.credit}
                              onChange={(e) => handleLineChange(idx, 'credit', e.target.value)}
                              className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-200 text-right font-mono focus:outline-none focus:border-indigo-500"
                            />
                          </td>
                          <td className="py-2 px-3 text-center">
                            {draftLines.length > 2 && (
                              <button
                                type="button"
                                aria-label={`Remove posting line ${idx + 1}`}
                                onClick={() => handleRemoveLine(idx)}
                                className="text-slate-400 hover:text-red-400 cursor-pointer p-1"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="bg-slate-950 font-mono text-xs border-t border-slate-800">
                      <tr>
                        <td
                          colSpan={3}
                          className="py-3 px-3 text-right font-semibold text-slate-300 rounded-bl-xl"
                        >
                          Total:
                        </td>
                        <td className="py-3 px-3 text-right font-bold text-emerald-400 tabular-nums">
                          {formatMoney(totalDebitModal, baseCurrency, { decimals: 4 })}
                        </td>
                        <td className="py-3 px-3 text-right font-bold text-emerald-400 tabular-nums">
                          {formatMoney(totalCreditModal, baseCurrency, { decimals: 4 })}
                        </td>
                        <td className="rounded-br-xl"></td>
                      </tr>
                    </tfoot>
                  </table>
                </div>

                {/* Optional Click-Only Balancing Remainder Helper */}
                {balancingSide && (
                  <div
                    data-testid="journal-balance-helper"
                    className="px-3.5 py-2.5 rounded-xl bg-amber-950/40 border border-amber-800/60 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200"
                  >
                    <div className="flex items-center gap-2">
                      <Scale className="w-4 h-4 text-amber-400 shrink-0" />
                      <span>
                        Out of balance by{' '}
                        <strong className="font-mono text-amber-100">
                          {formatMoney(difference, baseCurrency, { decimals: 4 })}
                        </strong>{' '}
                        — {balancingSide === 'credit' ? 'Credit' : 'Debit'} remainder needed.
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid="journal-auto-balance-btn"
                      onClick={handleApplyBalancingRemainder}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-100 text-[11px] font-semibold transition cursor-pointer"
                    >
                      <Scale className="w-3.5 h-3.5" />
                      <span>
                        Fill Balancing {balancingSide === 'credit' ? 'Credit' : 'Debit'} (
                        {formatMoney(difference, baseCurrency, { decimals: 4 })})
                      </span>
                    </button>
                  </div>
                )}
              </div>
            }
            accountingPreview={journalAccountingPreview}
            narrationArea={
              <div>
                <label
                  htmlFor="journal-narration"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Narration / Description <span className="text-red-400">*</span>
                </label>
                <textarea
                  id="journal-narration"
                  rows={2}
                  required
                  placeholder="e.g. Office supplies purchase"
                  value={narration}
                  onChange={(e) => setNarration(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 placeholder-slate-400 focus:outline-none focus:border-indigo-500 resize-y"
                />
              </div>
            }
            cancelDisabled={isSubmitting}
            submitLabel={editingJournal ? 'Update Draft Voucher' : 'Save as Draft Voucher'}
            submittingLabel={editingJournal ? 'Updating Draft...' : 'Saving Voucher...'}
            isSubmitting={isSubmitting}
            submitDisabled={!isBalanced}
            canSubmit={editingJournal ? canEditAccounting : canCreateAccounting}
            submitButtonClassName="px-5 py-2 bg-slate-800 hover:bg-slate-700 border border-indigo-700/60 disabled:opacity-50 disabled:cursor-not-allowed text-indigo-200 rounded-xl text-xs font-semibold transition cursor-pointer"
            footerExtraActions={
              !editingJournal && canApproveAccounting ? (
                <button
                  type="button"
                  onClick={() => submitVoucher(true)}
                  disabled={isSubmitting || !isBalanced}
                  className="inline-flex items-center gap-1.5 px-5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl text-xs font-semibold shadow-md transition cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{isSubmitting ? 'Posting Voucher...' : 'Save & Post Immediately'}</span>
                </button>
              ) : undefined
            }
          />
        );
      })()}

      {/* 2. View Journal Voucher Lines Modal */}
      {viewingJournal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-3xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-base font-bold text-slate-100 font-mono">
                    {viewingJournal.voucherNumber}
                  </h3>
                  {getStatusBadge(viewingJournal.status)}
                  {isLoadingViewJournal && (
                    <span className="text-[10px] text-slate-400">Refreshing...</span>
                  )}
                </div>
                <p className="text-xs text-slate-400 mt-0.5 whitespace-pre-wrap">
                  Date: {viewingJournal.entryDate} • Narration: {viewingJournal.narration}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Journal Voucher Details"
                onClick={handleCloseViewJournal}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="border border-slate-800 rounded-xl overflow-hidden">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-950 text-slate-400 text-[11px] uppercase tracking-wider border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3 w-10">#</th>
                    <th className="py-2.5 px-3">Ledger Code &amp; Name</th>
                    <th className="py-2.5 px-3">Line Memo</th>
                    <th className="py-2.5 px-3 text-right">Debit</th>
                    <th className="py-2.5 px-3 text-right">Credit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 font-sans">
                  {viewingJournal.lines.map((l) => (
                    <tr key={l.id} className="hover:bg-slate-800/40">
                      <td className="py-2.5 px-3 font-mono text-slate-400">{l.lineNumber}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-200">
                        {l.ledgerCode ? `[${l.ledgerCode}] ` : ''}
                        {l.ledgerName}
                      </td>
                      <td className="py-2.5 px-3 text-slate-400">{l.description || '—'}</td>
                      <td className="py-2.5 px-3 text-right font-mono text-emerald-400 font-medium tabular-nums">
                        {parseFloat(l.debit) > 0
                          ? formatMoney(l.debit, baseCurrency, { decimals: roundingPrecision })
                          : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-emerald-400 font-medium tabular-nums">
                        {parseFloat(l.credit) > 0
                          ? formatMoney(l.credit, baseCurrency, { decimals: roundingPrecision })
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-slate-950 font-mono text-xs border-t border-slate-800 tabular-nums">
                  <tr>
                    <td colSpan={3} className="py-3 px-3 text-right font-semibold text-slate-300">
                      Total:
                    </td>
                    <td className="py-3 px-3 text-right font-bold text-emerald-400">
                      {formatMoney(viewingJournal.totalDebit, baseCurrency, { decimals: roundingPrecision })}
                    </td>
                    <td className="py-3 px-3 text-right font-bold text-emerald-400">
                      {formatMoney(viewingJournal.totalCredit, baseCurrency, { decimals: roundingPrecision })}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            <div className="text-[11px] text-slate-400 space-y-1 bg-slate-950/60 p-3 rounded-xl border border-slate-800">
              <div>
                Source:{' '}
                <span className="text-slate-300 font-medium">
                  {SOURCE_MODULE_LABELS[resolveJournalSourceModule(viewingJournal)]}
                </span>
                {viewingJournal.reference && (
                  <>
                    {' '}• Reference:{' '}
                    <span className="text-slate-300 font-mono">{viewingJournal.reference}</span>
                  </>
                )}
              </div>
              <div>Created by: <span className="text-slate-300 font-medium">{viewingJournal.createdByUserName || 'System'}</span></div>
              {viewingJournal.postedByUserName && (
                <div title={viewingJournal.postedAt ? `UTC: ${formatUtcTimestamp(viewingJournal.postedAt)}` : undefined}>
                  Posted by: <span className="text-slate-300 font-medium">{viewingJournal.postedByUserName}</span> at{' '}
                  {formatDateTimeInTimezone(viewingJournal.postedAt, timezone, { includeSeconds: true, includeZoneAbbr: true })}
                </div>
              )}
              {viewingJournal.reversedByUserName && (
                <div title={viewingJournal.reversedAt ? `UTC: ${formatUtcTimestamp(viewingJournal.reversedAt)}` : undefined}>
                  Reversed by: <span className="text-slate-300 font-medium">{viewingJournal.reversedByUserName}</span> at{' '}
                  {formatDateTimeInTimezone(viewingJournal.reversedAt, timezone, { includeSeconds: true, includeZoneAbbr: true })}
                </div>
              )}
              {viewingJournal.reversalOfVoucherNumber && (
                <div className="text-amber-300">
                  Reversal of:{' '}
                  <span className="font-mono font-semibold">{viewingJournal.reversalOfVoucherNumber}</span>
                </div>
              )}
              {viewingJournal.reversedByVoucherNumber && (
                <div className="text-purple-300">
                  Reversed by:{' '}
                  <span className="font-mono font-semibold">{viewingJournal.reversedByVoucherNumber}</span>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              {isEditableManualDraftJournal(viewingJournal) && canEditAccounting && (
                <button
                  type="button"
                  onClick={() => handleOpenEditJournal(viewingJournal)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-amber-950/80 hover:bg-amber-900 border border-amber-700/60 text-amber-200 rounded-xl text-xs font-semibold cursor-pointer transition"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  <span>Edit Draft</span>
                </button>
              )}
              {isEditableManualDraftJournal(viewingJournal) && canDeleteAccounting && (
                <button
                  type="button"
                  onClick={() => setDeletingJournal(viewingJournal)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-red-950/80 hover:bg-red-900 border border-red-800/60 text-red-200 rounded-xl text-xs font-semibold cursor-pointer transition"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete Draft</span>
                </button>
              )}
              <button
                type="button"
                disabled={loadingPrintJournalId === viewingJournal.id}
                onClick={() => openPrintPreview(viewingJournal)}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold cursor-pointer transition disabled:opacity-50"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>{loadingPrintJournalId === viewingJournal.id ? 'Loading...' : 'Print Voucher'}</span>
              </button>
              <button
                type="button"
                onClick={handleCloseViewJournal}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2b. Delete Draft Confirmation Modal (In-App — Never window.confirm) */}
      {deletingJournal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Delete Draft Journal Voucher"
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
                <Trash2 className="w-5 h-5 text-red-400" />
                Delete Draft Journal Voucher
              </h3>
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeletingJournal(null)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2 text-xs text-slate-300">
              <p>
                Are you sure you want to permanently delete draft voucher{' '}
                <span className="font-mono font-bold text-red-300">
                  {deletingJournal.voucherNumber}
                </span>{' '}
                dated <span className="font-mono">{deletingJournal.entryDate}</span> (
                {formatMoney(deletingJournal.totalDebit, baseCurrency, {
                  decimals: roundingPrecision,
                })}
                )?
              </p>
              <p className="text-[11px] text-slate-400 bg-slate-950/70 border border-slate-800 rounded-xl p-2.5">
                Only unposted manual DRAFT vouchers may be deleted. Posted or reversed vouchers are
                immutable and can never be deleted. This deletion is permanently recorded in the
                audit log.
              </p>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeletingJournal(null)}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-delete-journal-btn"
                disabled={isDeleting}
                onClick={handleConfirmDeleteJournal}
                className="px-5 py-2 bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold shadow-md transition cursor-pointer"
              >
                {isDeleting ? 'Deleting...' : 'Confirm Delete Draft'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. Reversal Reason Modal */}
      {reversingJournal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
                <RotateCcw className="w-5 h-5 text-purple-400" />
                Reverse Journal Voucher
              </h3>
              <button
                onClick={() => setReversingJournal(null)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleReverseJournal} className="space-y-4">
              <div className="text-xs text-slate-300">
                You are about to reverse voucher{' '}
                <span className="font-mono font-bold text-purple-400">{reversingJournal.voucherNumber}</span>.
                This creates an immutable inverse posting voucher and marks the original as REVERSED.
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  Reversal Reason <span className="text-red-400">*</span>
                </label>
                <textarea
                  required
                  rows={3}
                  placeholder="Specify audit reason for reversal..."
                  value={reversalReason}
                  onChange={(e) => setReversalReason(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 placeholder-slate-400 focus:outline-none focus:border-purple-500"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setReversingJournal(null)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isReversing || !reversalReason.trim()}
                  className="px-5 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold shadow-md transition cursor-pointer"
                >
                  {isReversing ? 'Reversing...' : 'Confirm Reversal'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {printingJournal && (
        <Suspense fallback={null}>
          <PrintableDocumentView
            document={{ type: 'JOURNAL', data: printingJournal }}
            companyProfile={companyProfile || null}
            currentUser={currentUser}
            onClose={() => {
              printFetchSeqRef.current += 1;
              setPrintingJournal(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
