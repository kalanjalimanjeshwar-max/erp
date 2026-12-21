import React, { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import Decimal from 'decimal.js';
import {
  ArrowLeftRight,
  Plus,
  Search,
  CheckCircle2,
  AlertCircle,
  Clock,
  RotateCcw,
  Send,
  Eye,
  Printer,
  X,
  FileSpreadsheet,
  ArrowRight,
  ShieldCheck,
  Building2,
  Wallet,
  Landmark,
  ArrowDownLeft,
  ArrowUpRight,
  RefreshCw,
  Pencil,
  Trash2,
  Scale,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import {
  AccountLedgerItem,
  ContraEligibleLedgerItem,
  ContraEntryItem,
  ContraTransferType,
  JournalStatus,
  AuthUser,
  CreateContraEntryRequest,
  UpdateContraEntryRequest,
  CompanyProfile,
} from '../../shared/types.ts';
import { formatMoney, formatNumberForCurrency } from '../../shared/currency.ts';
import {
  previewStore,
  PREVIEW_ACCOUNT_LEDGERS,
} from '../services/previewStore.ts';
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

function generateClientIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

interface ContraEntriesPageProps {
  currentUser: AuthUser | null;
  companyProfile?: CompanyProfile | null;
  onNavigateToLedger?: (ledgerId: string) => void;
}

/**
 * Preview-mode eligible ledger filter aligned with production ContraService.classifyAccountType
 * singular & plural non-cash exclusions (strict Cash allowlist + explicit Bank keywords; no default-to-BANK).
 */
export function filterPreviewContraEligibleLedgers(
  ledgers: AccountLedgerItem[]
): ContraEligibleLedgerItem[] {
  const previewEligible: ContraEligibleLedgerItem[] = [];
  for (const l of ledgers) {
    if (!l.isActive || l.rootType !== 'ASSET') continue;
    if (l.paymentClassification != null) continue;
    const text = `${l.name} ${l.groupName || ''}`.toLowerCase();
    if (
      /\b(receivables?|debtors?|inventories|inventory|stocks?|prepaids?|advances?|security\s*deposits?|deposits?|equipment|machinery|buildings?|furniture|vehicles?|asset\s*clearing|fixed\s*assets?|clearing|suspense|intangibles?|investments?|loans?|tax(?:es)?|tds|gst|vat)\b/i.test(
        text
      )
    ) {
      continue;
    }
    if (/\b(cash|vault|till|drawer|petty)\b/i.test(text)) {
      previewEligible.push({
        id: l.id,
        code: l.code ?? null,
        name: l.name,
        groupId: l.groupId,
        groupName: l.groupName || 'Assets',
        rootType: l.rootType,
        category: 'CASH',
      });
    } else if (/\b(bank|checking|savings|current account|treasury)\b/i.test(text)) {
      previewEligible.push({
        id: l.id,
        code: l.code ?? null,
        name: l.name,
        groupId: l.groupId,
        groupName: l.groupName || 'Assets',
        rootType: l.rootType,
        category: 'BANK',
      });
    }
  }
  return previewEligible;
}

export const ContraEntriesPage: React.FC<ContraEntriesPageProps> = ({
  currentUser,
  companyProfile,
  onNavigateToLedger,
}) => {
  const [contraEntries, setContraEntries] = useState<ContraEntryItem[]>([]);
  const [eligibleLedgers, setEligibleLedgers] = useState<ContraEligibleLedgerItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Filters
  const [statusFilter, setStatusFilter] = useState<JournalStatus | 'ALL'>('ALL');
  const [search, setSearch] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // Modals
  const [viewingEntry, setViewingEntry] = useState<ContraEntryItem | null>(null);
  const [isLoadingViewEntry, setIsLoadingViewEntry] = useState(false);
  const viewFetchSeqRef = useRef(0);
  const [printingEntry, setPrintingEntry] = useState<ContraEntryItem | null>(null);
  const [loadingPrintEntryId, setLoadingPrintEntryId] = useState<string | null>(null);
  const printFetchSeqRef = useRef(0);
  useEffect(() => () => {
    printFetchSeqRef.current += 1;
    viewFetchSeqRef.current += 1;
  }, []);
  const [reversingEntry, setReversingEntry] = useState<ContraEntryItem | null>(null);
  const [reversalReason, setReversalReason] = useState('');
  const [isReversing, setIsReversing] = useState(false);

  // Delete Draft Confirmation Modal (in-app, never window.confirm)
  const [deletingEntry, setDeletingEntry] = useState<ContraEntryItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Create / Edit Draft Contra Modal
  interface ContraLineDraft {
    key: string;
    ledgerId: string;
    side: 'DEBIT' | 'CREDIT';
    amount: string;
    description: string;
  }
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<ContraEntryItem | null>(null);
  const [isMultiLineMode, setIsMultiLineMode] = useState(false);
  const [contraType, setContraType] = useState<ContraTransferType>('CASH_TO_BANK');
  const [entryDate, setEntryDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [sourceLedgerId, setSourceLedgerId] = useState('');
  const [destinationLedgerId, setDestinationLedgerId] = useState('');
  const [sourceLineDescription, setSourceLineDescription] = useState('');
  const [destinationLineDescription, setDestinationLineDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [multiLines, setMultiLines] = useState<ContraLineDraft[]>([
    { key: 'cl-1', ledgerId: '', side: 'DEBIT', amount: '', description: '' },
    { key: 'cl-2', ledgerId: '', side: 'CREDIT', amount: '', description: '' },
  ]);
  const [reference, setReference] = useState('');
  const [narration, setNarration] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const submissionIdempotencyKeyRef = useRef<{ key: string; autoPost: boolean } | null>(null);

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
      (currentUser?.effectivePermissions === undefined && currentUser?.role === 'ADMIN')
  );
  const canDeleteAccounting = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.ACCOUNTING?.DELETE === true ||
      currentUser?.effectivePermissions?.ACCOUNTING?.EDIT === true ||
      (currentUser?.effectivePermissions === undefined && currentUser?.role === 'ADMIN')
  );
  const canApproveAccounting = Boolean(
    isPreview ||
      currentUser?.role === 'SUPER_ADMIN' ||
      currentUser?.effectivePermissions?.ACCOUNTING?.APPROVE === true ||
      (currentUser?.effectivePermissions === undefined && currentUser?.role === 'ADMIN')
  );

  const cashAccounts = useMemo(
    () => eligibleLedgers.filter((l) => l.category === 'CASH'),
    [eligibleLedgers]
  );
  const bankAccounts = useMemo(
    () => eligibleLedgers.filter((l) => l.category === 'BANK'),
    [eligibleLedgers]
  );

  const sourceAccountCategory: 'CASH' | 'BANK' =
    contraType === 'CASH_TO_BANK' || contraType === 'CASH_TO_CASH' ? 'CASH' : 'BANK';
  const destinationAccountCategory: 'CASH' | 'BANK' =
    contraType === 'CASH_TO_BANK' || contraType === 'BANK_TO_BANK' ? 'BANK' : 'CASH';

  const filteredSourceLedgers = useMemo(
    () => (sourceAccountCategory === 'CASH' ? cashAccounts : bankAccounts),
    [sourceAccountCategory, cashAccounts, bankAccounts]
  );
  const filteredDestinationLedgers = useMemo(
    () => (destinationAccountCategory === 'CASH' ? cashAccounts : bankAccounts),
    [destinationAccountCategory, cashAccounts, bankAccounts]
  );

  const sourceComboboxOptions = useMemo<VoucherComboboxOption[]>(
    () =>
      filteredSourceLedgers.map((l) => ({
        id: l.id,
        label: l.name,
        code: l.code || null,
        group: l.groupName || 'Assets',
        sublabel: l.bankName ? `Bank: ${l.bankName}` : null,
        badge: l.category,
        badgeTone: l.category === 'CASH' ? 'positive' : 'info',
        keywords: `${l.category} ${l.bankName || ''} ${l.groupName || ''} ${l.rootType}`,
      })),
    [filteredSourceLedgers]
  );

  const destinationComboboxOptions = useMemo<VoucherComboboxOption[]>(
    () =>
      filteredDestinationLedgers.map((l) => ({
        id: l.id,
        label: l.name,
        code: l.code || null,
        group: l.groupName || 'Assets',
        sublabel: l.bankName ? `Bank: ${l.bankName}` : null,
        badge: l.category,
        badgeTone: l.category === 'CASH' ? 'positive' : 'info',
        keywords: `${l.category} ${l.bankName || ''} ${l.groupName || ''} ${l.rootType}`,
      })),
    [filteredDestinationLedgers]
  );

  const hasInsufficientModalityAccounts = useMemo(() => {
    if (sourceAccountCategory === destinationAccountCategory) {
      return filteredSourceLedgers.length < 2;
    }
    return filteredSourceLedgers.length < 1 || filteredDestinationLedgers.length < 1;
  }, [
    sourceAccountCategory,
    destinationAccountCategory,
    filteredSourceLedgers.length,
    filteredDestinationLedgers.length,
  ]);

  const allEligibleComboboxOptions = useMemo<VoucherComboboxOption[]>(
    () =>
      eligibleLedgers.map((l) => ({
        id: l.id,
        label: l.name,
        code: l.code || null,
        group: l.groupName || 'Assets',
        sublabel: l.bankName ? `Bank: ${l.bankName}` : null,
        badge: l.category,
        badgeTone: l.category === 'CASH' ? 'positive' : 'info',
        keywords: `${l.category} ${l.bankName || ''} ${l.groupName || ''} ${l.rootType}`,
      })),
    [eligibleLedgers]
  );

  const eligibleLedgerIds = useMemo(
    () => new Set(eligibleLedgers.map((l) => l.id)),
    [eligibleLedgers]
  );

  const eligibleLedgerById = useMemo(() => {
    const map = new Map<string, ContraEligibleLedgerItem>();
    for (const l of eligibleLedgers) map.set(l.id, l);
    return map;
  }, [eligibleLedgers]);

  const multiLineTotals = useMemo(() => {
    let debitSum = new Decimal(0);
    let creditSum = new Decimal(0);
    const debitIds = new Set<string>();
    const creditIds = new Set<string>();
    for (const line of multiLines) {
      const parsed = (() => {
        try {
          return new Decimal(line.amount || '0');
        } catch {
          return new Decimal(0);
        }
      })();
      if (parsed.gt(0)) {
        if (line.side === 'DEBIT') {
          debitSum = debitSum.plus(parsed);
          if (line.ledgerId) debitIds.add(line.ledgerId);
        } else {
          creditSum = creditSum.plus(parsed);
          if (line.ledgerId) creditIds.add(line.ledgerId);
        }
      }
    }
    let hasSameLedgerBothSides = false;
    for (const lid of debitIds) {
      if (creditIds.has(lid)) {
        hasSameLedgerBothSides = true;
        break;
      }
    }
    const difference = debitSum.minus(creditSum).abs();
    const isBalanced = debitSum.gt(0) && debitSum.equals(creditSum);
    return {
      debitSum,
      creditSum,
      difference,
      isBalanced,
      hasSameLedgerBothSides,
      hasBothSides: debitIds.size > 0 && creditIds.size > 0,
    };
  }, [multiLines]);

  // Pre-select accounts when transfer type preset changes
  const handleTransferTypeChange = (type: ContraTransferType) => {
    setContraType(type);
    if (type === 'CASH_TO_BANK') {
      setSourceLedgerId(cashAccounts[0]?.id || '');
      setDestinationLedgerId(bankAccounts[0]?.id || '');
    } else if (type === 'BANK_TO_CASH') {
      setSourceLedgerId(bankAccounts[0]?.id || '');
      setDestinationLedgerId(cashAccounts[0]?.id || '');
    } else if (type === 'BANK_TO_BANK') {
      setSourceLedgerId(bankAccounts[0]?.id || '');
      setDestinationLedgerId(bankAccounts[1]?.id || '');
    } else if (type === 'CASH_TO_CASH') {
      setSourceLedgerId(cashAccounts[0]?.id || '');
      setDestinationLedgerId(cashAccounts[1]?.id || '');
    }
  };

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);

    // Preview Mode handling (strict Cash / explicit Bank classification; no default-to-BANK)
    if (isPreview) {
      const filtered = previewStore.getContraEntries({
        status: statusFilter,
        search,
        fromDate,
        toDate,
      });
      const previewEligible = filterPreviewContraEligibleLedgers(PREVIEW_ACCOUNT_LEDGERS);
      setContraEntries(filtered);
      setEligibleLedgers(previewEligible);
      setIsLoading(false);
      return;
    }

    try {
      const [entriesData, eligibleData] = await Promise.all([
        api.getContraEntries({
          status: statusFilter === 'ALL' ? undefined : statusFilter,
          search: search.trim() || undefined,
          fromDate: fromDate || undefined,
          toDate: toDate || undefined,
        }),
        api.getContraEligibleLedgers(),
      ]);
      setContraEntries(entriesData);
      setEligibleLedgers(eligibleData.ledgers);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to load contra entries.');
      }
    } finally {
      setIsLoading(false);
    }
  }, [isPreview, statusFilter, search, fromDate, toDate]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (!viewingEntry || printingEntry) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        viewFetchSeqRef.current += 1;
        setViewingEntry(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [viewingEntry, printingEntry]);

  useEffect(() => {
    if (!reversingEntry || isReversing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setReversingEntry(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [reversingEntry, isReversing]);

  const handleCloseViewEntry = () => {
    viewFetchSeqRef.current += 1;
    setIsLoadingViewEntry(false);
    setViewingEntry(null);
  };

  const handleOpenViewEntry = async (entry: ContraEntryItem) => {
    const seq = ++viewFetchSeqRef.current;
    setErrorMessage(null);
    if (isPreview) {
      const fresh =
        previewStore.getContraEntries({}).find((item) => item.id === entry.id) || entry;
      setViewingEntry(fresh);
      setIsLoadingViewEntry(false);
      return;
    }
    setViewingEntry(entry);
    setIsLoadingViewEntry(true);
    try {
      const fresh = await api.getContraEntry(entry.id);
      if (viewFetchSeqRef.current !== seq) return;
      setViewingEntry(fresh);
    } catch (err: unknown) {
      if (viewFetchSeqRef.current !== seq) return;
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : `Failed to refresh latest details for Contra Voucher ${entry.voucherNumber}.`
      );
    } finally {
      if (viewFetchSeqRef.current === seq) {
        setIsLoadingViewEntry(false);
      }
    }
  };

  const handleCloseCreateModal = () => {
    submissionIdempotencyKeyRef.current = null;
    setEditingEntry(null);
    setIsCreateModalOpen(false);
  };

  const handleOpenCreateModal = () => {
    if (!canCreateAccounting) return;
    submissionIdempotencyKeyRef.current = null;
    setEditingEntry(null);
    setIsMultiLineMode(false);
    setErrorMessage(null);
    setSuccessMessage(null);
    setEntryDate(new Date().toISOString().split('T')[0]);
    setAmount('');
    setSourceLineDescription('');
    setDestinationLineDescription('');
    setReference('');
    setNarration('');
    handleTransferTypeChange('CASH_TO_BANK');
    setMultiLines([
      {
        key: `cl-${Date.now()}-1`,
        ledgerId: bankAccounts[0]?.id || eligibleLedgers[0]?.id || '',
        side: 'DEBIT',
        amount: '',
        description: '',
      },
      {
        key: `cl-${Date.now()}-2`,
        ledgerId: cashAccounts[0]?.id || eligibleLedgers[1]?.id || '',
        side: 'CREDIT',
        amount: '',
        description: '',
      },
    ]);
    setIsCreateModalOpen(true);
  };

  const handleOpenEditModal = async (entry: ContraEntryItem) => {
    if (entry.status !== 'DRAFT' || !canEditAccounting) return;
    setErrorMessage(null);
    setSuccessMessage(null);

    let authoritative = entry;
    if (!isPreview) {
      try {
        authoritative = await api.getContraEntry(entry.id);
      } catch (err: unknown) {
        setErrorMessage(
          err instanceof ApiError
            ? err.message
            : `Failed to load latest draft for ${entry.voucherNumber}.`
        );
        return;
      }
    } else {
      authoritative = previewStore.getContraEntryById(entry.id) || entry;
    }

    if (authoritative.status !== 'DRAFT') {
      setErrorMessage(
        `Voucher ${authoritative.voucherNumber} is ${authoritative.status} and can no longer be edited.`
      );
      await loadData();
      return;
    }

    submissionIdempotencyKeyRef.current = null;
    setEditingEntry(authoritative);
    setEntryDate(authoritative.entryDate);
    setReference(authoritative.reference || '');
    setNarration(authoritative.narration || '');
    setContraType(authoritative.contraType);

    const debitLines = authoritative.lines.filter((l) => parseFloat(l.debit) > 0);
    const creditLines = authoritative.lines.filter((l) => parseFloat(l.credit) > 0);
    const useMultiLine =
      authoritative.lines.length > 2 ||
      debitLines.length !== 1 ||
      creditLines.length !== 1 ||
      authoritative.contraType === 'INTERNAL_TRANSFER';

    if (useMultiLine) {
      setIsMultiLineMode(true);
      setMultiLines(
        authoritative.lines.map((l, idx) => {
          const isDebit = parseFloat(l.debit) > 0;
          return {
            key: l.id || `cl-edit-${idx + 1}`,
            ledgerId: l.ledgerId,
            side: isDebit ? 'DEBIT' : 'CREDIT',
            amount: isDebit ? l.debit : l.credit,
            description: l.description || '',
          };
        })
      );
    } else {
      setIsMultiLineMode(false);
      const dLine = debitLines[0];
      const cLine = creditLines[0];
      setDestinationLedgerId(dLine?.ledgerId || authoritative.destinationLedgerId);
      setSourceLedgerId(cLine?.ledgerId || authoritative.sourceLedgerId);
      setAmount(dLine?.debit || authoritative.amount);
      setDestinationLineDescription(dLine?.description || '');
      setSourceLineDescription(cLine?.description || '');
      setMultiLines([
        {
          key: dLine?.id || 'cl-edit-1',
          ledgerId: dLine?.ledgerId || authoritative.destinationLedgerId,
          side: 'DEBIT',
          amount: dLine?.debit || authoritative.amount,
          description: dLine?.description || '',
        },
        {
          key: cLine?.id || 'cl-edit-2',
          ledgerId: cLine?.ledgerId || authoritative.sourceLedgerId,
          side: 'CREDIT',
          amount: cLine?.credit || authoritative.amount,
          description: cLine?.description || '',
        },
      ]);
    }

    setIsCreateModalOpen(true);
  };

  const handleToggleMultiLineMode = (enableMulti: boolean) => {
    setErrorMessage(null);
    if (enableMulti && !isMultiLineMode) {
      const cleanAmt = amount.trim();
      setMultiLines([
        {
          key: `cl-${Date.now()}-1`,
          ledgerId: destinationLedgerId || bankAccounts[0]?.id || '',
          side: 'DEBIT',
          amount: cleanAmt,
          description: destinationLineDescription,
        },
        {
          key: `cl-${Date.now()}-2`,
          ledgerId: sourceLedgerId || cashAccounts[0]?.id || '',
          side: 'CREDIT',
          amount: cleanAmt,
          description: sourceLineDescription,
        },
      ]);
      setIsMultiLineMode(true);
    } else if (!enableMulti && isMultiLineMode) {
      const firstDebit = multiLines.find((l) => l.side === 'DEBIT');
      const firstCredit = multiLines.find((l) => l.side === 'CREDIT');
      if (firstDebit?.ledgerId) setDestinationLedgerId(firstDebit.ledgerId);
      if (firstCredit?.ledgerId) setSourceLedgerId(firstCredit.ledgerId);
      if (firstDebit?.amount) setAmount(firstDebit.amount);
      setDestinationLineDescription(firstDebit?.description || '');
      setSourceLineDescription(firstCredit?.description || '');
      setIsMultiLineMode(false);
    }
  };

  const handleAddContraLine = (side: 'DEBIT' | 'CREDIT') => {
    setMultiLines((prev) => [
      ...prev,
      {
        key: `cl-${Date.now()}-${prev.length + 1}`,
        ledgerId: '',
        side,
        amount: '',
        description: '',
      },
    ]);
  };

  const handleRemoveContraLine = (key: string) => {
    setMultiLines((prev) => (prev.length > 2 ? prev.filter((l) => l.key !== key) : prev));
  };

  const handleUpdateContraLine = (
    key: string,
    field: keyof Omit<ContraLineDraft, 'key'>,
    value: string
  ) => {
    setMultiLines((prev) =>
      prev.map((l) => (l.key === key ? { ...l, [field]: value } : l))
    );
  };

  // Explicit click-only balance helper: fills the last empty line on the deficient side
  const handleAutoBalanceContra = () => {
    const diff = multiLineTotals.debitSum.minus(multiLineTotals.creditSum);
    if (diff.eq(0)) return;
    const neededSide: 'DEBIT' | 'CREDIT' = diff.gt(0) ? 'CREDIT' : 'DEBIT';
    const absDiffStr = diff.abs().toFixed(roundingPrecision);
    setMultiLines((prev) => {
      const targetIdx = [...prev]
        .reverse()
        .findIndex(
          (l) => l.side === neededSide && (!l.amount.trim() || parseFloat(l.amount) === 0)
        );
      if (targetIdx !== -1) {
        const realIdx = prev.length - 1 - targetIdx;
        return prev.map((l, idx) => (idx === realIdx ? { ...l, amount: absDiffStr } : l));
      }
      return [
        ...prev,
        {
          key: `cl-bal-${Date.now()}`,
          ledgerId: '',
          side: neededSide,
          amount: absDiffStr,
          description: '',
        },
      ];
    });
  };

  const handleSubmitContra = async (autoPost: boolean) => {
    setErrorMessage(null);
    setSuccessMessage(null);

    const isEditMode = Boolean(editingEntry);

    if (isEditMode && !canEditAccounting) {
      setErrorMessage('You do not have ACCOUNTING:EDIT permission to edit draft contra entries.');
      return;
    }

    if (!isEditMode && !canCreateAccounting) {
      setErrorMessage('You do not have ACCOUNTING:CREATE permission to record contra entries.');
      return;
    }

    if (!isEditMode && autoPost && !canApproveAccounting) {
      setErrorMessage(
        'You do not have ACCOUNTING:APPROVE permission to auto-post contra entries. Save as Draft instead.'
      );
      return;
    }

    let requestLines: CreateContraEntryRequest['lines'] | undefined;
    let payloadSourceLedgerId: string | undefined;
    let payloadDestLedgerId: string | undefined;
    let payloadAmount: string | undefined;

    if (isMultiLineMode) {
      if (multiLines.length < 2) {
        setErrorMessage('At least two Contra lines (one Destination Debit and one Source Credit) are required.');
        return;
      }

      for (let i = 0; i < multiLines.length; i++) {
        const line = multiLines[i];
        if (!line.ledgerId) {
          setErrorMessage(`Line ${i + 1}: Please select an eligible Cash or Bank ledger.`);
          return;
        }
        if (!eligibleLedgerIds.has(line.ledgerId)) {
          setErrorMessage(
            `Line ${i + 1}: Only active Cash ledgers and active mapped Company Bank Account ledgers are eligible for Contra transfers.`
          );
          return;
        }
        const amtNum = parseFloat(line.amount);
        if (isNaN(amtNum) || amtNum <= 0) {
          setErrorMessage(`Line ${i + 1}: Please enter an amount greater than 0.00.`);
          return;
        }
      }

      if (!multiLineTotals.hasBothSides) {
        setErrorMessage(
          'Contra voucher must include at least one Destination (Debit) line and one Source (Credit) line.'
        );
        return;
      }

      if (multiLineTotals.hasSameLedgerBothSides) {
        setErrorMessage(
          'Source and destination accounts must be different: the same ledger cannot appear on both sides.'
        );
        return;
      }

      if (!multiLineTotals.isBalanced) {
        setErrorMessage(
          `Contra voucher is out of balance. Total Debit (${multiLineTotals.debitSum.toFixed(
            roundingPrecision
          )}) must equal Total Credit (${multiLineTotals.creditSum.toFixed(roundingPrecision)}).`
        );
        return;
      }

      requestLines = multiLines.map((l) => {
        const amtStr = new Decimal(l.amount).toFixed(4);
        return {
          ledgerId: l.ledgerId,
          debit: l.side === 'DEBIT' ? amtStr : '0.0000',
          credit: l.side === 'CREDIT' ? amtStr : '0.0000',
          description: l.description.trim() || null,
        };
      });
    } else {
      if (!sourceLedgerId || !destinationLedgerId) {
        setErrorMessage('Please select both a source and destination account.');
        return;
      }

      if (!eligibleLedgerIds.has(sourceLedgerId) || !eligibleLedgerIds.has(destinationLedgerId)) {
        setErrorMessage(
          'Only active Cash ledgers and active mapped Company Bank Account ledgers are eligible for Contra transfers.'
        );
        return;
      }

      if (sourceLedgerId === destinationLedgerId) {
        setErrorMessage('Source and destination accounts must be different accounts.');
        return;
      }

      const amountNum = parseFloat(amount);
      if (isNaN(amountNum) || amountNum <= 0) {
        setErrorMessage('Please enter a valid transfer amount greater than 0.00.');
        return;
      }

      payloadSourceLedgerId = sourceLedgerId;
      payloadDestLedgerId = destinationLedgerId;
      payloadAmount = amountNum.toFixed(4);
    }

    setIsSubmitting(true);

    try {
      if (isEditMode && editingEntry) {
        const updatePayload: UpdateContraEntryRequest = {
          entryDate,
          ...(isMultiLineMode
            ? { lines: requestLines }
            : {
                sourceLedgerId: payloadSourceLedgerId,
                destinationLedgerId: payloadDestLedgerId,
                amount: payloadAmount,
                sourceDescription: sourceLineDescription.trim() || null,
                destinationDescription: destinationLineDescription.trim() || null,
                contraType,
              }),
          reference: reference.trim() || null,
          narration: narration.trim() || null,
        };

        if (isPreview) {
          const updated = previewStore.updateContraDraft(editingEntry.id, updatePayload);
          setSuccessMessage(`Demo contra draft ${updated.voucherNumber} updated in preview memory.`);
        } else {
          const updated = await api.updateContraEntry(editingEntry.id, updatePayload);
          setSuccessMessage(`Contra draft ${updated.voucherNumber} updated successfully.`);
        }
        setEditingEntry(null);
        setIsCreateModalOpen(false);
        await loadData();
      } else {
        if (
          !submissionIdempotencyKeyRef.current ||
          submissionIdempotencyKeyRef.current.autoPost !== autoPost
        ) {
          submissionIdempotencyKeyRef.current = {
            key: generateClientIdempotencyKey('cv'),
            autoPost,
          };
        }

        const payload: CreateContraEntryRequest = {
          entryDate,
          ...(isMultiLineMode
            ? { lines: requestLines }
            : {
                sourceLedgerId: payloadSourceLedgerId,
                destinationLedgerId: payloadDestLedgerId,
                amount: payloadAmount,
                ...(sourceLineDescription.trim()
                  ? { sourceDescription: sourceLineDescription.trim() }
                  : {}),
                ...(destinationLineDescription.trim()
                  ? { destinationDescription: destinationLineDescription.trim() }
                  : {}),
                contraType,
              }),
          reference: reference.trim() || null,
          narration: narration.trim() || null,
          autoPost,
          idempotencyKey: submissionIdempotencyKeyRef.current.key,
        };

        if (isPreview) {
          const created = previewStore.createContraEntry(payload, currentUser);
          setSuccessMessage(
            `Demo contra voucher ${created.voucherNumber} ${
              autoPost ? 'posted' : 'saved as draft'
            } in preview memory.`
          );
        } else {
          const created = await api.createContraEntry(payload);
          setSuccessMessage(
            `Contra voucher ${created.voucherNumber} ${
              autoPost ? 'posted successfully' : 'saved as draft'
            }.`
          );
        }
        submissionIdempotencyKeyRef.current = null;
        setIsCreateModalOpen(false);
        await loadData();
      }
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else if (err instanceof Error) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(isEditMode ? 'Failed to update contra draft.' : 'Failed to create contra voucher.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmDeleteDraft = async () => {
    if (!deletingEntry) return;
    setIsDeleting(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      if (isPreview) {
        const res = previewStore.deleteContraDraft(deletingEntry.id);
        setSuccessMessage(`Demo contra draft ${res.voucherNumber} deleted from preview memory.`);
      } else {
        const res = await api.deleteContraEntry(deletingEntry.id);
        setSuccessMessage(`Draft contra voucher ${res.voucherNumber} deleted permanently.`);
      }
      if (viewingEntry?.id === deletingEntry.id) {
        setViewingEntry(null);
      }
      setDeletingEntry(null);
      await loadData();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else if (err instanceof Error) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(`Failed to delete draft ${deletingEntry.voucherNumber}.`);
      }
    } finally {
      setIsDeleting(false);
    }
  };

  const openPrintPreview = async (entry: ContraEntryItem) => {
    const seq = ++printFetchSeqRef.current;
    setErrorMessage(null);
    if (isPreview) {
      setPrintingEntry(entry);
      return;
    }
    setLoadingPrintEntryId(entry.id);
    try {
      const fresh = await api.getContraEntry(entry.id);
      if (printFetchSeqRef.current !== seq) return;
      setPrintingEntry(fresh);
    } catch (err: unknown) {
      if (printFetchSeqRef.current !== seq) return;
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : `Failed to load latest details for Contra Voucher ${entry.voucherNumber}.`
      );
    } finally {
      if (printFetchSeqRef.current === seq) {
        setLoadingPrintEntryId(null);
      }
    }
  };

  const handlePostEntry = async (entry: ContraEntryItem) => {
    if (entry.status !== 'DRAFT') return;
    setActionLoadingId(entry.id);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      if (isPreview) {
        previewStore.postContraEntry(entry.id, currentUser);
        setSuccessMessage(`Demo voucher ${entry.voucherNumber} posted in preview memory.`);
      } else {
        await api.postContraEntry(entry.id);
        setSuccessMessage(`Contra voucher ${entry.voucherNumber} posted to General Ledger.`);
      }
      await loadData();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(`Failed to post voucher ${entry.voucherNumber}.`);
      }
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleConfirmReversal = async () => {
    if (!reversingEntry) return;
    if (!reversalReason.trim()) {
      setErrorMessage('Reason for reversal is required.');
      return;
    }

    setIsReversing(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      if (isPreview) {
        const res = previewStore.reverseContraEntry(
          reversingEntry.id,
          reversalReason.trim(),
          currentUser
        );
        if (res) {
          setSuccessMessage(
            `Demo voucher ${reversingEntry.voucherNumber} reversed. Reversal voucher ${res.reversal.voucherNumber} recorded.`
          );
        }
      } else {
        const res = await api.reverseContraEntry(reversingEntry.id, reversalReason.trim());
        setSuccessMessage(
          `Voucher ${reversingEntry.voucherNumber} reversed. Reversal voucher ${res.reversal.voucherNumber} created.`
        );
      }
      setReversingEntry(null);
      setReversalReason('');
      await loadData();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(`Failed to reverse voucher ${reversingEntry.voucherNumber}.`);
      }
    } finally {
      setIsReversing(false);
    }
  };

  // Selected ledger objects for create modal
  const selectedSource = useMemo(
    () => eligibleLedgers.find((l) => l.id === sourceLedgerId),
    [eligibleLedgers, sourceLedgerId]
  );
  const selectedDest = useMemo(
    () => eligibleLedgers.find((l) => l.id === destinationLedgerId),
    [eligibleLedgers, destinationLedgerId]
  );

  const getContraTypeBadge = (type: ContraTransferType) => {
    switch (type) {
      case 'CASH_TO_BANK':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
            <ArrowUpRight className="w-3 h-3" /> Cash to Bank
          </span>
        );
      case 'BANK_TO_CASH':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20">
            <ArrowDownLeft className="w-3 h-3" /> Bank to Cash
          </span>
        );
      case 'BANK_TO_BANK':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
            <Landmark className="w-3 h-3" /> Bank to Bank
          </span>
        );
      case 'CASH_TO_CASH':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-violet-500/10 text-violet-400 border border-violet-500/20">
            <Wallet className="w-3 h-3" /> Cash to Cash
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-slate-800 text-slate-300 border border-slate-700">
            <ArrowLeftRight className="w-3 h-3" /> Internal Transfer
          </span>
        );
    }
  };

  const getStatusBadge = (status: JournalStatus) => {
    switch (status) {
      case 'POSTED':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
            <CheckCircle2 className="w-3.5 h-3.5" /> Posted
          </span>
        );
      case 'DRAFT':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-400 border border-amber-500/30">
            <Clock className="w-3.5 h-3.5" /> Draft
          </span>
        );
      case 'REVERSED':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-500/15 text-rose-400 border border-rose-500/30">
            <RotateCcw className="w-3.5 h-3.5" /> Reversed
          </span>
        );
      default:
        return null;
    }
  };

  const currencyCode = companyProfile?.currency || 'USD';
  const roundingPrecision = companyProfile?.roundingPrecision ?? 2;

  return (
    <div className="space-y-6">
      {/* Top Banner for Preview Exploration Mode */}
      {isPreview && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 text-amber-400" />
            <span>
              <strong>Preview Exploration Mode:</strong> Contra vouchers are tracked in temporary browser memory.
              No unauthenticated live API calls or persistent database changes occur.
            </span>
          </div>
          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-950/80 border border-amber-800">
            In-Memory Mock
          </span>
        </div>
      )}

      {/* Page Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-600/20 text-indigo-400 flex items-center justify-center border border-indigo-500/30">
              <ArrowLeftRight className="w-4 h-4" />
            </div>
            <h1 className="text-xl font-bold text-slate-100">Contra Entries</h1>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Record internal cash and bank transfers (Cash to Bank, Bank to Cash, Bank to Bank, Cash to Cash) with double-entry General Ledger balancing.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => loadData()}
            title="Refresh list"
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>

          {canCreateAccounting && (
            <button
              onClick={handleOpenCreateModal}
              className="flex items-center gap-2 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-md shadow-indigo-600/20 transition cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>New Contra Entry</span>
            </button>
          )}
        </div>
      </div>

      {/* Notifications */}
      {!isCreateModalOpen && errorMessage && (
        <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
            <span>{errorMessage}</span>
          </div>
          <button onClick={() => setErrorMessage(null)} className="cursor-pointer text-rose-400 hover:text-rose-200">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMessage && (
        <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            <span>{successMessage}</span>
          </div>
          <button onClick={() => setSuccessMessage(null)} className="cursor-pointer text-emerald-400 hover:text-emerald-200">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Quick Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
          <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
            <ArrowUpRight className="w-3.5 h-3.5 text-emerald-400" /> Cash to Bank
          </div>
          <div className="text-lg font-bold text-slate-100 mt-1 font-mono">
            {contraEntries.filter((c) => c.contraType === 'CASH_TO_BANK').length}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">Cash deposits into bank</div>
        </div>

        <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
          <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
            <ArrowDownLeft className="w-3.5 h-3.5 text-amber-400" /> Bank to Cash
          </div>
          <div className="text-lg font-bold text-slate-100 mt-1 font-mono">
            {contraEntries.filter((c) => c.contraType === 'BANK_TO_CASH').length}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">Withdrawals & petty cash</div>
        </div>

        <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
          <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
            <Landmark className="w-3.5 h-3.5 text-indigo-400" /> Bank to Bank
          </div>
          <div className="text-lg font-bold text-slate-100 mt-1 font-mono">
            {contraEntries.filter((c) => c.contraType === 'BANK_TO_BANK').length}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">Internal account transfers</div>
        </div>

        <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
          <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
            <Wallet className="w-3.5 h-3.5 text-violet-400" /> Cash to Cash
          </div>
          <div className="text-lg font-bold text-slate-100 mt-1 font-mono">
            {contraEntries.filter((c) => c.contraType === 'CASH_TO_CASH').length}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">Vault to till replenishment</div>
        </div>
      </div>

      {/* Filters Bar */}
      <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
        <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
          {/* Status Tabs */}
          <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800">
            {(['ALL', 'POSTED', 'DRAFT', 'REVERSED'] as const).map((st) => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
                  statusFilter === st
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                }`}
              >
                {st === 'ALL' ? 'All Vouchers' : st.charAt(0) + st.slice(1).toLowerCase()}
              </button>
            ))}
          </div>

          {/* Search Input */}
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              placeholder="Search by CV- voucher number, reference, or narration..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-9 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Date range inputs */}
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 focus:outline-none focus:border-indigo-500"
              title="From Date"
            />
            <span className="text-slate-600 text-xs">to</span>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 focus:outline-none focus:border-indigo-500"
              title="To Date"
            />
            {(fromDate || toDate || search) && (
              <button
                onClick={() => {
                  setFromDate('');
                  setToDate('');
                  setSearch('');
                }}
                className="text-[11px] text-slate-400 hover:text-slate-200 px-2 py-1 cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Contra Entries Table */}
      <div className="border border-slate-800 rounded-xl bg-slate-900 overflow-hidden shadow-sm">
        {isLoading ? (
          <div className="p-12 text-center text-xs text-slate-400">Loading contra entries...</div>
        ) : contraEntries.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <ArrowLeftRight className="w-8 h-8 text-slate-600 mx-auto" />
            <div className="text-sm font-semibold text-slate-300">No Contra Entries Found</div>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {statusFilter !== 'ALL' || search || fromDate || toDate
                ? 'No contra vouchers match the current filters.'
                : 'No contra transfers have been recorded yet. Click "New Contra Entry" to create a deposit, withdrawal, or internal account transfer.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-300">
              <thead className="bg-slate-950/70 border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                <tr>
                  <th className="py-3 px-4">Voucher No.</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4">Source Account (Cr)</th>
                  <th className="py-3 px-4"></th>
                  <th className="py-3 px-4">Destination Account (Dr)</th>
                  <th className="py-3 px-4 text-right">Amount</th>
                  <th className="py-3 px-4 text-center">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono text-xs">
                {contraEntries.map((entry) => (
                  <tr key={entry.id} className="hover:bg-slate-800/40 transition">
                    <td className="py-3 px-4 font-bold text-indigo-400 whitespace-nowrap">
                      {entry.voucherNumber}
                      {entry.reference && (
                        <span className="block text-[10px] font-normal text-slate-500 font-sans">
                          Ref: {entry.reference}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-400 whitespace-nowrap">{entry.entryDate}</td>
                    <td className="py-3 px-4 whitespace-nowrap">{getContraTypeBadge(entry.contraType)}</td>
                    <td className="py-3 px-4 font-sans font-medium text-slate-200">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-400"></span>
                        {onNavigateToLedger && entry.sourceLedgerId ? (
                          <button
                            type="button"
                            onClick={() => onNavigateToLedger(entry.sourceLedgerId)}
                            className="text-left text-slate-200 hover:text-indigo-300 hover:underline transition cursor-pointer"
                            title={`Open ledger statement for ${entry.sourceLedgerName}`}
                          >
                            {entry.sourceLedgerName}
                          </button>
                        ) : (
                          <span>{entry.sourceLedgerName}</span>
                        )}
                        {(entry.sourceLineCount ?? 1) > 1 && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-indigo-300 border border-slate-700">
                            +{(entry.sourceLineCount ?? 1) - 1} more
                          </span>
                        )}
                      </div>
                      {entry.sourceLedgerCode && (
                        <span className="text-[10px] text-slate-500 font-mono">
                          [{entry.sourceLedgerCode}]
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-2 text-slate-500 text-center">
                      <ArrowRight className="w-3.5 h-3.5 text-slate-600 inline" />
                    </td>
                    <td className="py-3 px-4 font-sans font-medium text-slate-200">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                        {onNavigateToLedger && entry.destinationLedgerId ? (
                          <button
                            type="button"
                            onClick={() => onNavigateToLedger(entry.destinationLedgerId)}
                            className="text-left text-slate-200 hover:text-indigo-300 hover:underline transition cursor-pointer"
                            title={`Open ledger statement for ${entry.destinationLedgerName}`}
                          >
                            {entry.destinationLedgerName}
                          </button>
                        ) : (
                          <span>{entry.destinationLedgerName}</span>
                        )}
                        {(entry.destinationLineCount ?? 1) > 1 && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-emerald-300 border border-slate-700">
                            +{(entry.destinationLineCount ?? 1) - 1} more
                          </span>
                        )}
                      </div>
                      {entry.destinationLedgerCode && (
                        <span className="text-[10px] text-slate-500 font-mono">
                          [{entry.destinationLedgerCode}]
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right font-bold text-slate-100 whitespace-nowrap font-mono tabular-nums">
                      {formatMoney(entry.amount, currencyCode, { decimals: roundingPrecision })}
                    </td>
                    <td className="py-3 px-4 text-center whitespace-nowrap">{getStatusBadge(entry.status)}</td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenViewEntry(entry)}
                          title="View Voucher Details"
                          aria-label={`View Contra Voucher ${entry.voucherNumber}`}
                          className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition cursor-pointer"
                        >
                          <Eye className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          disabled={loadingPrintEntryId === entry.id}
                          onClick={() => openPrintPreview(entry)}
                          title="Print Contra Voucher"
                          aria-label={`Print Contra Voucher ${entry.voucherNumber}`}
                          className="p-1.5 rounded hover:bg-slate-800 text-slate-400 hover:text-indigo-300 transition cursor-pointer disabled:opacity-50"
                        >
                          <Printer className="w-4 h-4" />
                        </button>

                        {entry.status === 'DRAFT' && canEditAccounting && (
                          <button
                            type="button"
                            onClick={() => handleOpenEditModal(entry)}
                            title="Edit Draft Contra Voucher"
                            aria-label={`Edit Draft Contra Voucher ${entry.voucherNumber}`}
                            className="p-1.5 rounded bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 transition cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {entry.status === 'DRAFT' && canDeleteAccounting && (
                          <button
                            type="button"
                            onClick={() => setDeletingEntry(entry)}
                            title="Delete Draft Contra Voucher"
                            aria-label={`Delete Draft Contra Voucher ${entry.voucherNumber}`}
                            className="p-1.5 rounded bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 transition cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {entry.status === 'DRAFT' && canApproveAccounting && (
                          <button
                            onClick={() => handlePostEntry(entry)}
                            disabled={actionLoadingId === entry.id}
                            title="Post to General Ledger"
                            aria-label={`Post Contra Voucher ${entry.voucherNumber}`}
                            className="p-1.5 rounded bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 transition cursor-pointer disabled:opacity-50"
                          >
                            <Send className="w-4 h-4" />
                          </button>
                        )}

                        {entry.status === 'POSTED' && canApproveAccounting && !entry.reversalOfId && (
                          <button
                            onClick={() => {
                              setReversingEntry(entry);
                              setReversalReason('');
                            }}
                            title="Reverse Contra Voucher"
                            aria-label={`Reverse Contra Voucher ${entry.voucherNumber}`}
                            className="p-1.5 rounded bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 transition cursor-pointer"
                          >
                            <RotateCcw className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ======================================================== */}
      {/* CREATE / EDIT DRAFT CONTRA ENTRY MODAL (Shared Tally-Style Voucher Shell) */}
      {/* ======================================================== */}
      {(() => {
        const isEditMode = Boolean(editingEntry);
        const parsedTransferAmount = parseFloat(amount);
        const safeTransferAmount =
          Number.isFinite(parsedTransferAmount) && parsedTransferAmount > 0
            ? parsedTransferAmount
            : 0;
        const formattedTransferAmount = formatMoney(safeTransferAmount, currencyCode, {
          decimals: roundingPrecision,
        });
        const isSameAccountSelected = isMultiLineMode
          ? multiLineTotals.hasSameLedgerBothSides
          : Boolean(sourceLedgerId && destinationLedgerId && sourceLedgerId === destinationLedgerId);

        const contraTypeLabel = isMultiLineMode
          ? 'Multi-Line Transfer'
          : contraType === 'CASH_TO_BANK'
          ? 'Cash to Bank'
          : contraType === 'BANK_TO_CASH'
          ? 'Bank to Cash'
          : contraType === 'BANK_TO_BANK'
          ? 'Bank to Bank'
          : 'Cash to Cash';

        const previewLines: TallyVoucherAccountingPreview['lines'] = isMultiLineMode
          ? multiLines.map((line, idx) => {
              const ledger = eligibleLedgerById.get(line.ledgerId);
              const parsedAmt = parseFloat(line.amount);
              const safeAmt = Number.isFinite(parsedAmt) && parsedAmt > 0 ? parsedAmt : 0;
              return {
                id: line.key,
                side: line.side === 'DEBIT' ? 'DR' : 'CR',
                accountLabel: ledger
                  ? `${ledger.code ? `[${ledger.code}] ` : ''}${ledger.name}`
                  : `Line ${idx + 1}: Select Cash/Bank ledger`,
                detail:
                  line.description.trim() ||
                  (line.side === 'DEBIT'
                    ? 'Destination Account (Inflow — Funds In)'
                    : 'Source Account (Outflow — Funds Out)'),
                formattedAmount: formatMoney(safeAmt, currencyCode, {
                  decimals: roundingPrecision,
                }),
              };
            })
          : [
              {
                id: 'contra-dr-dest',
                side: 'DR',
                accountLabel: selectedDest
                  ? `${selectedDest.code ? `[${selectedDest.code}] ` : ''}${selectedDest.name}`
                  : 'Select destination Cash/Bank ledger',
                detail:
                  destinationLineDescription.trim() || 'Destination Account (Inflow — Funds In)',
                formattedAmount: formattedTransferAmount,
              },
              {
                id: 'contra-cr-source',
                side: 'CR',
                accountLabel: selectedSource
                  ? `${selectedSource.code ? `[${selectedSource.code}] ` : ''}${selectedSource.name}`
                  : 'Select source Cash/Bank ledger',
                detail: sourceLineDescription.trim() || 'Source Account (Outflow — Funds Out)',
                formattedAmount: formattedTransferAmount,
              },
            ];

        const totalDebitFormatted = isMultiLineMode
          ? formatMoney(multiLineTotals.debitSum.toFixed(4), currencyCode, {
              decimals: roundingPrecision,
            })
          : formattedTransferAmount;
        const totalCreditFormatted = isMultiLineMode
          ? formatMoney(multiLineTotals.creditSum.toFixed(4), currencyCode, {
              decimals: roundingPrecision,
            })
          : formattedTransferAmount;

        const contraAccountingPreview: TallyVoucherAccountingPreview = {
          heading: 'Live Double-Entry Preview (Contra Transfer)',
          postingNote: isEditMode
            ? `Updating DRAFT ${editingEntry?.voucherNumber} — Posting still requires explicit approval`
            : canApproveAccounting
            ? 'Save as Draft or Post Immediately (CV-YYYY-XXXX)'
            : 'Saves as DRAFT pending ACCOUNTING:APPROVE posting',
          lines: previewLines,
          totalLabel: isSameAccountSelected
            ? 'Invalid (Same Account on Both Sides)'
            : isMultiLineMode
            ? multiLineTotals.isBalanced
              ? 'Total (Balanced Multi-Line Entry)'
              : `Out of Balance (Diff: ${formatMoney(
                  multiLineTotals.difference.toFixed(4),
                  currencyCode,
                  { decimals: roundingPrecision }
                )})`
            : 'Total (Balanced Entry)',
          totalDebitFormatted,
          totalCreditFormatted,
          metrics: [
            { label: 'Modality', value: contraTypeLabel, tone: 'default' },
            {
              label: 'Validation',
              value: isSameAccountSelected
                ? 'Source & Destination Identical'
                : isMultiLineMode
                ? multiLineTotals.isBalanced && multiLineTotals.hasBothSides
                  ? 'Balanced Multi-Line'
                  : 'Unbalanced / Incomplete'
                : selectedSource && selectedDest && safeTransferAmount > 0
                ? 'Balanced Transfer'
                : 'Select Accounts & Amount',
              tone: isSameAccountSelected
                ? 'warning'
                : isMultiLineMode
                ? multiLineTotals.isBalanced && multiLineTotals.hasBothSides
                  ? 'positive'
                  : 'warning'
                : selectedSource && selectedDest && safeTransferAmount > 0
                ? 'positive'
                : 'default',
            },
          ],
        };

        const isContraActionDisabled = isMultiLineMode
          ? eligibleLedgers.length < 2 ||
            !multiLineTotals.isBalanced ||
            !multiLineTotals.hasBothSides ||
            multiLineTotals.hasSameLedgerBothSides ||
            multiLines.some((l) => !l.ledgerId || !l.amount || parseFloat(l.amount) <= 0)
          : eligibleLedgers.length < 2 ||
            hasInsufficientModalityAccounts ||
            !sourceLedgerId ||
            !destinationLedgerId ||
            sourceLedgerId === destinationLedgerId;

        return (
          <TallyVoucherEntryModal
            isOpen={isCreateModalOpen}
            mode="CONTRA"
            title={
              isEditMode && editingEntry
                ? `Edit Draft Contra Voucher ${editingEntry.voucherNumber}`
                : 'Record Internal Contra Transfer'
            }
            subtitle="Debit destination Cash/Bank account(s) & credit source Cash/Bank account(s) for equal totals (CV-YYYY-XXXX)."
            voucherTypeLabel="Contra Voucher"
            voucherNumberDisplay={isEditMode && editingEntry ? editingEntry.voucherNumber : 'Auto-generated'}
            statusBadge={isEditMode ? 'Editing Draft' : canApproveAccounting ? 'Draft or Post' : 'Draft Only'}
            closeAriaLabel="Close Record Internal Contra Transfer Modal"
            onClose={handleCloseCreateModal}
            onSubmit={(e) => {
              e.preventDefault();
              handleSubmitContra(false);
            }}
            maxWidthClass={isMultiLineMode ? 'max-w-4xl' : 'max-w-3xl'}
            feedbackRegion={
              errorMessage ||
              eligibleLedgers.length < 2 ||
              (!isMultiLineMode && hasInsufficientModalityAccounts) ||
              isSameAccountSelected ? (
                <div className="space-y-2">
                  {errorMessage && (
                    <div
                      role="alert"
                      className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2">
                        <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                        <span>{errorMessage}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setErrorMessage(null)}
                        className="cursor-pointer text-rose-400 hover:text-rose-200"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                  {eligibleLedgers.length < 2 && (
                    <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs">
                      At least two eligible accounts are required for Contra transfers. Bank accounts must be active and linked to a ledger in Company Bank Accounts, and Cash ledgers must be active Cash asset accounts.
                    </div>
                  )}
                  {!isMultiLineMode && eligibleLedgers.length >= 2 && hasInsufficientModalityAccounts && (
                    <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs">
                      {contraType === 'BANK_TO_BANK'
                        ? 'At least two active mapped Bank accounts are required for Bank to Bank transfers.'
                        : contraType === 'CASH_TO_CASH'
                        ? 'At least two active Cash ledgers are required for Cash to Cash transfers.'
                        : `Both an active Cash ledger and an active mapped Bank ledger are required for ${contraTypeLabel} transfers.`}
                    </div>
                  )}
                  {isSameAccountSelected && (
                    <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-medium">
                      Error: Source and destination accounts cannot be identical.
                    </div>
                  )}
                </div>
              ) : undefined
            }
            dateControl={
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  Posting Date <span className="text-rose-400">*</span>
                </label>
                <input
                  type="date"
                  required
                  value={entryDate}
                  onChange={(e) => setEntryDate(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>
            }
            accountHeader={
              <div className="space-y-3">
                {/* Mode Toggle: Simple 2-Account vs Multi-Line Split Transfer */}
                <div className="flex flex-wrap items-center justify-between gap-2 pb-1 border-b border-slate-800/70">
                  <span className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
                    Entry Mode
                  </span>
                  <div className="inline-flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800">
                    <button
                      type="button"
                      data-testid="contra-mode-simple-btn"
                      onClick={() => handleToggleMultiLineMode(false)}
                      className={`px-2.5 py-1 rounded text-[11px] font-semibold transition cursor-pointer ${
                        !isMultiLineMode
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Standard 2-Account
                    </button>
                    <button
                      type="button"
                      data-testid="contra-mode-multiline-btn"
                      onClick={() => handleToggleMultiLineMode(true)}
                      className={`px-2.5 py-1 rounded text-[11px] font-semibold transition cursor-pointer ${
                        isMultiLineMode
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Multi-Line Split Transfer
                    </button>
                  </div>
                </div>

                {/* Transfer Type Preset Selector (shown in Standard 2-Account mode) */}
                {!isMultiLineMode && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                      Transfer Modality Preset
                    </label>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <button
                        type="button"
                        onClick={() => handleTransferTypeChange('CASH_TO_BANK')}
                        className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                          contraType === 'CASH_TO_BANK'
                            ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                            : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 text-xs font-bold">
                          <ArrowUpRight className="w-3.5 h-3.5 text-emerald-400" /> Cash to Bank
                        </div>
                        <div className="text-[10px] opacity-75 mt-0.5">Cash Deposit</div>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleTransferTypeChange('BANK_TO_CASH')}
                        className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                          contraType === 'BANK_TO_CASH'
                            ? 'bg-amber-600/20 border-amber-500 text-amber-300'
                            : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 text-xs font-bold">
                          <ArrowDownLeft className="w-3.5 h-3.5 text-amber-400" /> Bank to Cash
                        </div>
                        <div className="text-[10px] opacity-75 mt-0.5">Withdrawal</div>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleTransferTypeChange('BANK_TO_BANK')}
                        className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                          contraType === 'BANK_TO_BANK'
                            ? 'bg-indigo-600/20 border-indigo-500 text-indigo-300'
                            : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 text-xs font-bold">
                          <Landmark className="w-3.5 h-3.5 text-indigo-400" /> Bank to Bank
                        </div>
                        <div className="text-[10px] opacity-75 mt-0.5">Account Transfer</div>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleTransferTypeChange('CASH_TO_CASH')}
                        className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                          contraType === 'CASH_TO_CASH'
                            ? 'bg-violet-600/20 border-violet-500 text-violet-300'
                            : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 text-xs font-bold">
                          <Wallet className="w-3.5 h-3.5 text-violet-400" /> Cash to Cash
                        </div>
                        <div className="text-[10px] opacity-75 mt-0.5">Till Replenish</div>
                      </button>
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Transaction Reference (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Deposit Slip #1234, Cheque #8891, Wire Ref"
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>
            }
            particularsHeading={
              isMultiLineMode
                ? 'Multi-Line Cash & Bank Allocations (Total Dr must equal Total Cr)'
                : 'Source & Destination Cash/Bank Accounts'
            }
            particularsBody={
              isMultiLineMode ? (
                <div className="space-y-3" data-testid="contra-multiline-grid">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="contra-add-dest-line-btn"
                        onClick={() => handleAddContraLine('DEBIT')}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[11px] font-semibold cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" /> Add Destination (Dr)
                      </button>
                      <button
                        type="button"
                        data-testid="contra-add-source-line-btn"
                        onClick={() => handleAddContraLine('CREDIT')}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[11px] font-semibold cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" /> Add Source (Cr)
                      </button>
                    </div>
                    {!multiLineTotals.isBalanced && multiLineTotals.difference.gt(0) && (
                      <button
                        type="button"
                        data-testid="contra-auto-balance-btn"
                        onClick={handleAutoBalanceContra}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 text-[11px] font-semibold cursor-pointer"
                      >
                        <Scale className="w-3.5 h-3.5" />
                        <span>
                          Balance Remaining (
                          {formatMoney(multiLineTotals.difference.toFixed(4), currencyCode, {
                            decimals: roundingPrecision,
                          })}
                          )
                        </span>
                      </button>
                    )}
                  </div>

                  <div className="space-y-2.5">
                    {multiLines.map((line, index) => (
                      <div
                        key={line.key}
                        data-testid={`contra-line-row-${index}`}
                        className="grid grid-cols-12 gap-2 items-start p-2.5 rounded-xl bg-slate-950/70 border border-slate-800"
                      >
                        <div className="col-span-12 sm:col-span-2">
                          <label className="block text-[10px] uppercase text-slate-400 mb-1">
                            Side *
                          </label>
                          <select
                            aria-label={`Contra Line ${index + 1} Side`}
                            value={line.side}
                            onChange={(e) =>
                              handleUpdateContraLine(
                                line.key,
                                'side',
                                e.target.value as 'DEBIT' | 'CREDIT'
                              )
                            }
                            className={`w-full bg-slate-900 border rounded-lg px-2 py-2 text-xs font-semibold focus:outline-none ${
                              line.side === 'DEBIT'
                                ? 'border-emerald-500/40 text-emerald-300'
                                : 'border-rose-500/40 text-rose-300'
                            }`}
                          >
                            <option value="DEBIT">Dr (Dest)</option>
                            <option value="CREDIT">Cr (Source)</option>
                          </select>
                        </div>

                        <div className="col-span-12 sm:col-span-4">
                          <label className="block text-[10px] uppercase text-slate-400 mb-1">
                            Cash / Bank Ledger *
                          </label>
                          <VoucherLedgerCombobox
                            id={`contra-line-ledger-${index}`}
                            required
                            value={line.ledgerId}
                            options={allEligibleComboboxOptions}
                            onChange={(nextId) =>
                              handleUpdateContraLine(line.key, 'ledgerId', nextId)
                            }
                            ariaLabel={`Contra Line ${index + 1} Cash or Bank Ledger`}
                            placeholder="Search Cash/Bank ledger..."
                            noResultsText="No eligible Cash or Bank ledgers found."
                            accentColor={line.side === 'DEBIT' ? 'emerald' : 'rose'}
                          />
                        </div>

                        <div className="col-span-6 sm:col-span-2">
                          <label className="block text-[10px] uppercase text-slate-400 mb-1">
                            Amount ({currencyCode}) *
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            required
                            aria-label={`Contra Line ${index + 1} Amount`}
                            placeholder="0.00"
                            value={line.amount}
                            onChange={(e) =>
                              handleUpdateContraLine(line.key, 'amount', e.target.value)
                            }
                            className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-slate-100 font-mono text-right focus:outline-none focus:border-indigo-500"
                          />
                        </div>

                        <div className="col-span-5 sm:col-span-3">
                          <label className="block text-[10px] uppercase text-slate-400 mb-1">
                            Line Narration
                          </label>
                          <input
                            type="text"
                            aria-label={`Contra Line ${index + 1} Narration`}
                            placeholder="Optional per-line memo..."
                            value={line.description}
                            onChange={(e) =>
                              handleUpdateContraLine(line.key, 'description', e.target.value)
                            }
                            className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                        </div>

                        <div className="col-span-1 flex items-end justify-end pt-5">
                          <button
                            type="button"
                            disabled={multiLines.length <= 2}
                            onClick={() => handleRemoveContraLine(line.key)}
                            aria-label={`Remove Contra Line ${index + 1}`}
                            title="Remove line"
                            className="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-30 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {/* Source Account (Credit) */}
                    <div>
                      <label
                        htmlFor="contra-source-ledger"
                        className="block text-xs font-medium text-rose-400 mb-1 flex items-center justify-between"
                      >
                        <span>Source Account (Credited — Funds Out) *</span>
                        <span className="text-[10px] text-slate-400 font-mono">
                          Cr · {sourceAccountCategory === 'CASH' ? 'Cash' : 'Bank'}
                        </span>
                      </label>
                      <VoucherLedgerCombobox
                        id="contra-source-ledger"
                        required
                        value={sourceLedgerId}
                        options={sourceComboboxOptions}
                        onChange={(nextId) => setSourceLedgerId(nextId)}
                        ariaLabel="Source Account (Credited — Funds Out)"
                        placeholder={
                          sourceAccountCategory === 'CASH'
                            ? 'Search source Cash ledger by name, code, or group...'
                            : 'Search source Bank ledger by name, code, or group...'
                        }
                        noResultsText={`No matching ${
                          sourceAccountCategory === 'CASH' ? 'Cash' : 'mapped Bank'
                        } ledgers found.`}
                        accentColor="rose"
                      />
                      <p className="text-[10px] text-slate-500 mt-1">
                        Showing {filteredSourceLedgers.length} eligible{' '}
                        {sourceAccountCategory === 'CASH' ? 'Cash' : 'mapped Bank'} ledger
                        {filteredSourceLedgers.length === 1 ? '' : 's'} for {contraTypeLabel}.
                      </p>
                      <input
                        type="text"
                        aria-label="Source Line Narration (Optional)"
                        placeholder="Source line narration (optional)"
                        value={sourceLineDescription}
                        onChange={(e) => setSourceLineDescription(e.target.value)}
                        className="mt-2 w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-200 focus:outline-none focus:border-rose-500"
                      />
                    </div>

                    {/* Destination Account (Debit) */}
                    <div>
                      <label
                        htmlFor="contra-destination-ledger"
                        className="block text-xs font-medium text-emerald-400 mb-1 flex items-center justify-between"
                      >
                        <span>Destination Account (Debited — Funds In) *</span>
                        <span className="text-[10px] text-slate-400 font-mono">
                          Dr · {destinationAccountCategory === 'CASH' ? 'Cash' : 'Bank'}
                        </span>
                      </label>
                      <VoucherLedgerCombobox
                        id="contra-destination-ledger"
                        required
                        value={destinationLedgerId}
                        options={destinationComboboxOptions}
                        onChange={(nextId) => setDestinationLedgerId(nextId)}
                        ariaLabel="Destination Account (Debited — Funds In)"
                        placeholder={
                          destinationAccountCategory === 'CASH'
                            ? 'Search destination Cash ledger by name, code, or group...'
                            : 'Search destination Bank ledger by name, code, or group...'
                        }
                        noResultsText={`No matching ${
                          destinationAccountCategory === 'CASH' ? 'Cash' : 'mapped Bank'
                        } ledgers found.`}
                        accentColor="emerald"
                      />
                      <p className="text-[10px] text-slate-500 mt-1">
                        Showing {filteredDestinationLedgers.length} eligible{' '}
                        {destinationAccountCategory === 'CASH' ? 'Cash' : 'mapped Bank'} ledger
                        {filteredDestinationLedgers.length === 1 ? '' : 's'} for {contraTypeLabel}.
                      </p>
                      <input
                        type="text"
                        aria-label="Destination Line Narration (Optional)"
                        placeholder="Destination line narration (optional)"
                        value={destinationLineDescription}
                        onChange={(e) => setDestinationLineDescription(e.target.value)}
                        className="mt-2 w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-200 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                  </div>

                  <div className="max-w-sm">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Transfer Amount ({currencyCode}) <span className="text-rose-400">*</span>
                    </label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-mono">
                        {currencyCode}
                      </span>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        required
                        placeholder="0.00"
                        value={amount}
                        onChange={(e) => setAmount(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-14 pr-3 py-2 text-xs text-slate-200 font-mono font-bold focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                  </div>
                </div>
              )
            }
            accountingPreview={contraAccountingPreview}
            narrationArea={
              <div>
                <label
                  htmlFor="contra-narration"
                  className="block text-xs font-medium text-slate-300 mb-1"
                >
                  Voucher Narration / Notes (Optional)
                </label>
                <textarea
                  id="contra-narration"
                  rows={2}
                  placeholder="e.g. Transfer vault cash to main checking account"
                  value={narration}
                  onChange={(e) => setNarration(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500 resize-y"
                />
              </div>
            }
            cancelDisabled={isSubmitting}
            submitLabel={isEditMode ? 'Update Draft' : 'Save as Draft'}
            submittingLabel={isEditMode ? 'Updating...' : 'Saving...'}
            isSubmitting={isSubmitting}
            submitDisabled={isContraActionDisabled}
            canSubmit={isEditMode ? canEditAccounting : canCreateAccounting}
            submitButtonClassName="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-indigo-300 border border-indigo-700/50 text-xs font-semibold transition cursor-pointer disabled:opacity-50"
            footerExtraActions={
              !isEditMode && canApproveAccounting ? (
                <button
                  type="button"
                  onClick={() => handleSubmitContra(true)}
                  disabled={isSubmitting || isContraActionDisabled}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-md shadow-indigo-600/20 transition cursor-pointer disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{isSubmitting ? 'Posting...' : 'Post Immediately'}</span>
                </button>
              ) : undefined
            }
          />
        );
      })()}

      {/* ======================================================== */}
      {/* VIEW VOUCHER MODAL */}
      {/* ======================================================== */}
      {viewingEntry && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
          <div className="w-full max-w-xl bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-100 font-mono">
                    {viewingEntry.voucherNumber}
                  </h3>
                  {getStatusBadge(viewingEntry.status)}
                  {isLoadingViewEntry && (
                    <span className="text-[10px] text-slate-400">Refreshing...</span>
                  )}
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Contra Transfer Voucher • {viewingEntry.entryDate}
                </div>
              </div>
              <button
                type="button"
                aria-label="Close Contra Voucher Details"
                onClick={handleCloseViewEntry}
                className="text-slate-400 hover:text-slate-200 cursor-pointer p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 p-3 rounded-xl bg-slate-950 border border-slate-800">
                <div>
                  <div className="text-slate-500 text-[10px] uppercase">Transfer Modality</div>
                  <div className="font-semibold text-slate-200 mt-0.5">
                    {getContraTypeBadge(viewingEntry.contraType)}
                  </div>
                </div>

                <div>
                  <div className="text-slate-500 text-[10px] uppercase">Total Transfer Amount</div>
                  <div className="font-mono font-bold text-slate-100 text-sm mt-0.5 tabular-nums">
                    {formatMoney(viewingEntry.amount, currencyCode, { decimals: roundingPrecision })}
                  </div>
                </div>

                {viewingEntry.reference && (
                  <div>
                    <div className="text-slate-500 text-[10px] uppercase">Reference</div>
                    <div className="text-slate-200 font-mono">{viewingEntry.reference}</div>
                  </div>
                )}

                <div>
                  <div className="text-slate-500 text-[10px] uppercase">Audit Trail</div>
                  <div className="text-slate-300 text-[11px]">
                    Created by {viewingEntry.createdByUserName || 'System'}
                  </div>
                </div>

                {(viewingEntry.reversalOfVoucherNumber || viewingEntry.reversedByVoucherNumber) && (
                  <div className="col-span-2 pt-2 border-t border-slate-800/80 space-y-1">
                    {viewingEntry.reversalOfVoucherNumber && (
                      <div className="text-[11px] text-amber-300">
                        Reversal of:{' '}
                        <span className="font-mono font-semibold">{viewingEntry.reversalOfVoucherNumber}</span>
                      </div>
                    )}
                    {viewingEntry.reversedByVoucherNumber && (
                      <div className="text-[11px] text-rose-300">
                        Reversed by:{' '}
                        <span className="font-mono font-semibold">{viewingEntry.reversedByVoucherNumber}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div>
                <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-1">
                  Narration
                </div>
                <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 whitespace-pre-wrap">
                  {viewingEntry.narration}
                </div>
              </div>

              {/* Double-entry posting lines */}
              <div>
                <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-2">
                  Double-Entry Ledger Postings
                </div>
                <div className="border border-slate-800 rounded-xl overflow-hidden">
                  <table className="w-full text-left text-xs text-slate-300">
                    <thead className="bg-slate-950 border-b border-slate-800 text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                      <tr>
                        <th className="py-2 px-3">#</th>
                        <th className="py-2 px-3">Account Ledger</th>
                        <th className="py-2 px-3">Line Narration</th>
                        <th className="py-2 px-3 text-right">Debit ({currencyCode})</th>
                        <th className="py-2 px-3 text-right">Credit ({currencyCode})</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono text-xs">
                      {viewingEntry.lines.map((l) => (
                        <tr key={l.id || l.lineNumber}>
                          <td className="py-2 px-3 text-slate-500">{l.lineNumber}</td>
                          <td className="py-2 px-3 font-sans">
                            {onNavigateToLedger && l.ledgerId ? (
                              <button
                                type="button"
                                onClick={() => {
                                  const targetLedgerId = l.ledgerId;
                                  setViewingEntry(null);
                                  onNavigateToLedger(targetLedgerId);
                                }}
                                className="font-medium text-indigo-300 hover:text-indigo-200 hover:underline transition cursor-pointer text-left"
                              >
                                {l.ledgerName}
                              </button>
                            ) : (
                              <span className="font-medium text-slate-200">{l.ledgerName}</span>
                            )}
                            {l.ledgerCode && (
                              <span className="text-[10px] text-slate-500 font-mono ml-1.5">
                                [{l.ledgerCode}]
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 font-sans text-slate-400">
                            {l.description || '—'}
                          </td>
                          <td className="py-2 px-3 text-right text-emerald-400 tabular-nums">
                            {parseFloat(l.debit) > 0 ? formatNumberForCurrency(l.debit, currencyCode, roundingPrecision) : '-'}
                          </td>
                          <td className="py-2 px-3 text-right text-rose-400 tabular-nums">
                            {parseFloat(l.credit) > 0 ? formatNumberForCurrency(l.credit, currencyCode, roundingPrecision) : '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="bg-slate-950/80 border-t border-slate-800 font-mono font-bold text-xs tabular-nums">
                      <tr>
                        <td colSpan={3} className="py-2 px-3 font-sans text-slate-400">
                          Total Equilibrium
                        </td>
                        <td className="py-2 px-3 text-right text-emerald-400">
                          {formatNumberForCurrency(viewingEntry.amount, currencyCode, roundingPrecision)}
                        </td>
                        <td className="py-2 px-3 text-right text-rose-400">
                          {formatNumberForCurrency(viewingEntry.amount, currencyCode, roundingPrecision)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-slate-800 flex items-center justify-end gap-2">
              {viewingEntry.status === 'DRAFT' && canEditAccounting && (
                <button
                  type="button"
                  onClick={() => {
                    const target = viewingEntry;
                    handleCloseViewEntry();
                    handleOpenEditModal(target);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-indigo-300 border border-indigo-700/50 text-xs font-semibold cursor-pointer transition"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  <span>Edit Draft</span>
                </button>
              )}
              {viewingEntry.status === 'DRAFT' && canDeleteAccounting && (
                <button
                  type="button"
                  onClick={() => setDeletingEntry(viewingEntry)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 text-xs font-semibold cursor-pointer transition"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete Draft</span>
                </button>
              )}
              <button
                type="button"
                disabled={loadingPrintEntryId === viewingEntry.id}
                onClick={() => openPrintPreview(viewingEntry)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer transition disabled:opacity-50"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>{loadingPrintEntryId === viewingEntry.id ? 'Loading...' : 'Print Voucher'}</span>
              </button>
              <button
                type="button"
                onClick={handleCloseViewEntry}
                className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* DELETE DRAFT CONFIRMATION MODAL */}
      {/* ======================================================== */}
      {deletingEntry && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Delete Draft Contra Voucher ${deletingEntry.voucherNumber}`}
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-5 space-y-4">
            <div className="flex items-center gap-2.5 text-rose-400">
              <Trash2 className="w-5 h-5 shrink-0" />
              <h3 className="text-sm font-bold text-slate-100">
                Delete Draft Contra Voucher {deletingEntry.voucherNumber}?
              </h3>
            </div>
            <p className="text-xs text-slate-400">
              This will permanently remove unposted draft{' '}
              <strong className="text-slate-200 font-mono">{deletingEntry.voucherNumber}</strong> (
              {formatMoney(deletingEntry.amount, currencyCode, { decimals: roundingPrecision })}) and record an audit log entry. Posted vouchers can never be deleted.
            </p>
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setDeletingEntry(null)}
                disabled={isDeleting}
                className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteDraft}
                disabled={isDeleting}
                className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50"
              >
                {isDeleting ? 'Deleting...' : 'Confirm Delete Draft'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* REVERSAL MODAL */}
      {/* ======================================================== */}
      {reversingEntry && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-5 space-y-4">
            <div className="flex items-center gap-2.5 text-rose-400">
              <RotateCcw className="w-5 h-5 shrink-0" />
              <h3 className="text-sm font-bold text-slate-100">
                Reverse Contra Voucher {reversingEntry.voucherNumber}
              </h3>
            </div>

            <p className="text-xs text-slate-400">
              Reversing this voucher will create an inverse double-entry transaction that debits{' '}
              <strong className="text-slate-200">{reversingEntry.sourceLedgerName}</strong> and credits{' '}
              <strong className="text-slate-200">{reversingEntry.destinationLedgerName}</strong> for{' '}
              <strong className="text-slate-200">{formatMoney(reversingEntry.amount, currencyCode, { decimals: roundingPrecision })}</strong>.
            </p>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                Reason for Reversal <span className="text-rose-400">*</span>
              </label>
              <textarea
                required
                rows={3}
                placeholder="e.g. Bank wire cancelled, wrong destination account selected, or duplicate entry"
                value={reversalReason}
                onChange={(e) => setReversalReason(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-rose-500"
              />
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setReversingEntry(null)}
                disabled={isReversing}
                className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium cursor-pointer"
              >
                Cancel
              </button>

              <button
                type="button"
                onClick={handleConfirmReversal}
                disabled={isReversing || !reversalReason.trim()}
                className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50"
              >
                {isReversing ? 'Reversing...' : 'Confirm Reversal'}
              </button>
            </div>
          </div>
        </div>
      )}
      {printingEntry && (
        <Suspense fallback={null}>
          <PrintableDocumentView
            document={{ type: 'CONTRA', data: printingEntry }}
            companyProfile={companyProfile || null}
            currentUser={currentUser}
            onClose={() => {
              printFetchSeqRef.current += 1;
              setPrintingEntry(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
