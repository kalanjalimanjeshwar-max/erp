import { prisma } from '../db/client.js';
import {
  AccountRootType,
  AuthUser,
  ContraEligibleLedgerItem,
  ContraEligibleLedgersResponse,
  ContraEntryItem,
  CreateContraEntryRequest,
  ContraTransferType,
  JournalStatus,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import { JournalService } from './journal.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import { PermissionService } from './permission.service.js';
import { WorkPolicyService, getLocalCalendarDateStr } from './work-policy.service.js';
import {
  isPgUniqueViolation,
  lockAccountingRowForShare,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

export class ContraService {
  /**
   * Generates a concurrency-safe sequential contra voucher number (e.g. CV-2026-0001)
   * scoped to the company and its configured fiscalYearStartMonth via DocumentSequenceService.
   */
  static async generateVoucherNumber(companyId: string, date: Date, tx?: any): Promise<string> {
    const seq = await DocumentSequenceService.allocateNextNumber(companyId, 'CONTRA_VOUCHER', {
      date,
      prefix: 'CV',
      paddingZeros: 4,
      tx,
    });
    return seq.formattedNumber;
  }

  /**
   * Loads tenant-scoped authoritative Contra eligibility context:
   * - Active same-company CompanyBankAccount.ledgerId mappings (sole authoritative source for BANK)
   * - Same-company Customer.receivableLedgerId links (hard exclusion)
   */
  static async loadContraEligibilityContext(
    companyId: string,
    txClient: any = prisma
  ): Promise<{
    mappedBankLedgerIds: Set<string>;
    bankAccountByLedgerId: Map<
      string,
      {
        id: string;
        bankName: string;
        accountHolderName: string;
        accountType: string | null;
      }
    >;
    customerReceivableLedgerIds: Set<string>;
  }> {
    const [bankAccounts, customers] = await Promise.all([
      typeof txClient.companyBankAccount?.findMany === 'function'
        ? txClient.companyBankAccount.findMany({
            where: {
              companyId,
              isActive: true,
              ledgerId: { not: null },
            },
            select: {
              id: true,
              ledgerId: true,
              bankName: true,
              accountHolderName: true,
              accountType: true,
            },
          })
        : Promise.resolve([]),
      typeof txClient.customer?.findMany === 'function'
        ? txClient.customer.findMany({
            where: {
              companyId,
              receivableLedgerId: { not: null },
            },
            select: {
              receivableLedgerId: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const mappedBankLedgerIds = new Set<string>();
    const bankAccountByLedgerId = new Map<
      string,
      {
        id: string;
        bankName: string;
        accountHolderName: string;
        accountType: string | null;
      }
    >();

    for (const acc of bankAccounts || []) {
      if (acc?.ledgerId) {
        mappedBankLedgerIds.add(acc.ledgerId);
        if (!bankAccountByLedgerId.has(acc.ledgerId)) {
          bankAccountByLedgerId.set(acc.ledgerId, {
            id: acc.id,
            bankName: acc.bankName,
            accountHolderName: acc.accountHolderName,
            accountType: acc.accountType ?? null,
          });
        }
      }
    }

    const customerReceivableLedgerIds = new Set<string>();
    for (const c of customers || []) {
      if (c?.receivableLedgerId) {
        customerReceivableLedgerIds.add(c.receivableLedgerId);
      }
    }

    return {
      mappedBankLedgerIds,
      bankAccountByLedgerId,
      customerReceivableLedgerIds,
    };
  }

  /**
   * Strict Contra account classification:
   * - BANK: ONLY when backed by an active, same-company CompanyBankAccount.ledgerId mapping
   *   (and not a payment-classified/customer-receivable ledger). Unmapped bank-named ledgers
   *   are NOT treated as BANK.
   * - CASH: ONLY when passing strict asset exclusions and matching the approved Cash name/group
   *   allowlist (`cash|vault|till|drawer|petty`).
   * - Everything else returns `OTHER_ASSET` and is rejected for Contra.
   */
  static classifyAccountType(
    ledgerName: string,
    groupName?: string,
    options?: {
      isMappedActiveBank?: boolean;
      paymentClassification?: string | null;
      isCustomerReceivable?: boolean;
    }
  ): 'CASH' | 'BANK' | 'OTHER_ASSET' {
    if (options?.paymentClassification != null) {
      return 'OTHER_ASSET';
    }

    if (options?.isCustomerReceivable) {
      return 'OTHER_ASSET';
    }

    const text = `${ledgerName} ${groupName || ''}`.toLowerCase();

    // Receivables / debtors can never be Contra Cash or Bank accounts
    if (/\b(receivables?|debtors?)\b/i.test(text)) {
      return 'OTHER_ASSET';
    }

    // Strict Bank rule: active, same-company CompanyBankAccount.ledgerId mapping ONLY
    if (options?.isMappedActiveBank === true) {
      return 'BANK';
    }

    // Strict restricted asset exclusions for non-bank-mapped ledgers (singular and plural forms)
    if (
      /\b(inventories|inventory|stocks?|prepaids?|advances?|security\s*deposits?|deposits?|equipment|machinery|buildings?|furniture|vehicles?|asset\s*clearing|fixed\s*assets?|clearing|suspense|intangibles?|investments?|loans?|tax(?:es)?|tds|gst|vat)\b/i.test(
        text
      )
    ) {
      return 'OTHER_ASSET';
    }

    // Approved Cash name/group allowlist
    if (/\b(cash|vault|till|drawer|petty)\b/i.test(text)) {
      return 'CASH';
    }

    return 'OTHER_ASSET';
  }

  /**
   * Returns all tenant-scoped active ASSET ledgers eligible for Contra transfers:
   * - Strictly mapped active Bank accounts (via active same-company CompanyBankAccount.ledgerId)
   * - Eligible active Cash ledgers (via approved Cash allowlist + strict asset exclusions)
   */
  static async getEligibleLedgers(companyId: string): Promise<ContraEligibleLedgersResponse> {
    const [eligibilityCtx, activeAssetLedgers] = await Promise.all([
      this.loadContraEligibilityContext(companyId, prisma),
      prisma.accountLedger.findMany({
        where: {
          companyId,
          isActive: true,
          group: {
            rootType: 'ASSET',
          },
        },
        include: {
          group: {
            select: {
              id: true,
              name: true,
              rootType: true,
            },
          },
        },
        orderBy: [{ code: 'asc' }, { name: 'asc' }],
      }),
    ]);

    const ledgers: ContraEligibleLedgerItem[] = [];
    const cashLedgers: ContraEligibleLedgerItem[] = [];
    const bankLedgers: ContraEligibleLedgerItem[] = [];

    for (const ledger of activeAssetLedgers) {
      if (!ledger.isActive || ledger.companyId !== companyId || ledger.group?.rootType !== 'ASSET') {
        continue;
      }

      const isMappedActiveBank = eligibilityCtx.mappedBankLedgerIds.has(ledger.id);
      const isCustomerReceivable = eligibilityCtx.customerReceivableLedgerIds.has(ledger.id);
      const category = this.classifyAccountType(ledger.name, ledger.group?.name, {
        isMappedActiveBank,
        paymentClassification: ledger.paymentClassification ?? null,
        isCustomerReceivable,
      });

      if (category === 'OTHER_ASSET') {
        continue;
      }

      const bankMeta = isMappedActiveBank
        ? eligibilityCtx.bankAccountByLedgerId.get(ledger.id)
        : undefined;

      const item: ContraEligibleLedgerItem = {
        id: ledger.id,
        code: ledger.code ?? null,
        name: ledger.name,
        groupId: ledger.groupId,
        groupName: ledger.group.name,
        rootType: ledger.group.rootType as AccountRootType,
        category,
        bankAccountId: bankMeta?.id ?? null,
        bankName: bankMeta?.bankName ?? null,
        accountHolderName: bankMeta?.accountHolderName ?? null,
        accountType: bankMeta?.accountType ?? null,
      };

      ledgers.push(item);
      if (category === 'CASH') {
        cashLedgers.push(item);
      } else {
        bankLedgers.push(item);
      }
    }

    return {
      ledgers,
      cashLedgers,
      bankLedgers,
    };
  }

  /**
   * Determines Contra Transfer Type from source and destination ledger classifications
   */
  static determineContraType(
    sourceType: 'CASH' | 'BANK' | 'OTHER_ASSET',
    destType: 'CASH' | 'BANK' | 'OTHER_ASSET'
  ): ContraTransferType {
    if (sourceType === 'CASH' && destType === 'BANK') return 'CASH_TO_BANK';
    if (sourceType === 'BANK' && destType === 'CASH') return 'BANK_TO_CASH';
    if (sourceType === 'BANK' && destType === 'BANK') return 'BANK_TO_BANK';
    if (sourceType === 'CASH' && destType === 'CASH') return 'CASH_TO_CASH';
    return 'INTERNAL_TRANSFER';
  }

  /**
   * Resolves linked original and reversal voucher numbers for Contra entries (tenant-scoped).
   */
  private static async hydrateContraLineageMaps(
    companyId: string,
    entries: Array<{ id: string; status: string; reversalOfId?: string | null }>,
    client: any = prisma
  ): Promise<{
    reversalOfVoucherById: Map<string, string>;
    reversedByVoucherByOriginalId: Map<string, string>;
  }> {
    const reversalOfVoucherById = new Map<string, string>();
    const reversedByVoucherByOriginalId = new Map<string, string>();

    if (!entries.length || typeof client?.journalEntry?.findMany !== 'function') {
      return { reversalOfVoucherById, reversedByVoucherByOriginalId };
    }

    const originalIds = Array.from(
      new Set(entries.map((e) => e.reversalOfId).filter((id): id is string => Boolean(id)))
    );
    const reversedEntryIds = Array.from(
      new Set(entries.filter((e) => e.status === 'REVERSED').map((e) => e.id))
    );

    const [originals, reversals] = await Promise.all([
      originalIds.length > 0
        ? client.journalEntry.findMany({
            where: { companyId, id: { in: originalIds } },
            select: { id: true, voucherNumber: true },
          })
        : Promise.resolve([]),
      reversedEntryIds.length > 0
        ? client.journalEntry.findMany({
            where: { companyId, reversalOfId: { in: reversedEntryIds } },
            select: { reversalOfId: true, voucherNumber: true },
          })
        : Promise.resolve([]),
    ]);

    for (const orig of originals || []) {
      if (orig?.id && orig?.voucherNumber) {
        reversalOfVoucherById.set(orig.id, orig.voucherNumber);
      }
    }
    for (const rev of reversals || []) {
      if (rev?.reversalOfId && rev?.voucherNumber) {
        reversedByVoucherByOriginalId.set(rev.reversalOfId, rev.voucherNumber);
      }
    }

    return { reversalOfVoucherById, reversedByVoucherByOriginalId };
  }

  /**
   * Maps a database JournalEntry to ContraEntryItem
   */
  private static mapToContraItem(
    j: any,
    mappedBankLedgerIds?: Set<string>,
    lineage?: {
      reversalOfVoucherNumber?: string | null;
      reversedByVoucherNumber?: string | null;
    }
  ): ContraEntryItem {
    // In a contra voucher:
    // Destination account is Debited (debit > 0)
    // Source account is Credited (credit > 0)
    const debitLine = j.lines.find((l: any) => AccountingMath.gt(AccountingMath.from(l.debit), 0));
    const creditLine = j.lines.find((l: any) => AccountingMath.gt(AccountingMath.from(l.credit), 0));

    const sourceLedgerId = creditLine ? creditLine.ledgerId : '';
    const sourceLedgerName = creditLine?.ledger?.name || 'Unknown Source';
    const sourceLedgerCode = creditLine?.ledger?.code || null;

    const destinationLedgerId = debitLine ? debitLine.ledgerId : '';
    const destinationLedgerName = debitLine?.ledger?.name || 'Unknown Destination';
    const destinationLedgerCode = debitLine?.ledger?.code || null;

    const sourceType = this.classifyAccountType(
      sourceLedgerName,
      creditLine?.ledger?.group?.name,
      { isMappedActiveBank: mappedBankLedgerIds?.has(sourceLedgerId) }
    );
    const destType = this.classifyAccountType(
      destinationLedgerName,
      debitLine?.ledger?.group?.name,
      { isMappedActiveBank: mappedBankLedgerIds?.has(destinationLedgerId) }
    );
    const contraType = this.determineContraType(sourceType, destType);

    const amount = debitLine
      ? AccountingMath.format(debitLine.debit)
      : AccountingMath.format(j.totalDebit);

    return {
      id: j.id,
      companyId: j.companyId,
      voucherNumber: j.voucherNumber,
      idempotencyKey: j.idempotencyKey,
      entryDate: j.entryDate.toISOString().split('T')[0],
      fiscalPeriodId: j.fiscalPeriodId,
      contraType,
      sourceLedgerId,
      sourceLedgerName,
      sourceLedgerCode,
      destinationLedgerId,
      destinationLedgerName,
      destinationLedgerCode,
      amount,
      reference: j.reference,
      narration: j.narration,
      status: j.status as JournalStatus,
      totalDebit: AccountingMath.format(j.totalDebit),
      totalCredit: AccountingMath.format(j.totalCredit),
      postedAt: j.postedAt ? j.postedAt.toISOString() : null,
      postedByUserName: j.postedByUser?.fullName || null,
      reversedAt: j.reversedAt ? j.reversedAt.toISOString() : null,
      reversedByUserName: j.reversedByUser?.fullName || null,
      reversalOfId: j.reversalOfId,
      reversalOfVoucherNumber: lineage?.reversalOfVoucherNumber ?? null,
      reversedByVoucherNumber: lineage?.reversedByVoucherNumber ?? null,
      createdByUserName: j.createdByUser?.fullName || null,
      createdAt: j.createdAt.toISOString(),
      lines: (j.lines || []).map((l: any) => ({
        id: l.id,
        ledgerId: l.ledgerId,
        ledgerCode: l.ledger?.code || null,
        ledgerName: l.ledger?.name || '',
        lineNumber: l.lineNumber,
        debit: AccountingMath.format(l.debit),
        credit: AccountingMath.format(l.credit),
        description: l.description,
      })),
    };
  }

  /**
   * Lists Contra Entries for the authenticated company
   */
  static async listContraEntries(
    companyId: string,
    filters?: {
      status?: JournalStatus;
      fromDate?: string;
      toDate?: string;
      search?: string;
    }
  ): Promise<ContraEntryItem[]> {
    const where: any = {
      companyId,
      voucherNumber: { startsWith: 'CV-' },
    };

    if (filters?.status) {
      where.status = filters.status;
    }

    if (filters?.fromDate || filters?.toDate) {
      where.entryDate = {};
      const parsedFrom = filters.fromDate ? parseCalendarDate(filters.fromDate, 'fromDate') : null;
      const parsedTo = filters.toDate ? parseCalendarDate(filters.toDate, 'toDate') : null;
      if (parsedFrom && parsedTo && parsedFrom.startOfDayUtc.getTime() > parsedTo.startOfDayUtc.getTime()) {
        const err = new Error(
          `Invalid date range: fromDate (${parsedFrom.dateStr}) cannot be after toDate (${parsedTo.dateStr}).`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (parsedFrom) where.entryDate.gte = parsedFrom.startOfDayUtc;
      if (parsedTo) where.entryDate.lt = parsedTo.nextDayUtc;
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      where.OR = [
        { voucherNumber: { contains: term, mode: 'insensitive' } },
        { narration: { contains: term, mode: 'insensitive' } },
        { reference: { contains: term, mode: 'insensitive' } },
      ];
    }

    const [eligibilityCtx, entries] = await Promise.all([
      this.loadContraEligibilityContext(companyId, prisma),
      prisma.journalEntry.findMany({
        where,
        orderBy: [{ entryDate: 'desc' }, { voucherNumber: 'desc' }],
        include: {
          createdByUser: { select: { fullName: true } },
          postedByUser: { select: { fullName: true } },
          reversedByUser: { select: { fullName: true } },
          lines: {
            include: {
              ledger: {
                select: {
                  code: true,
                  name: true,
                  group: { select: { name: true } },
                },
              },
            },
            orderBy: { lineNumber: 'asc' },
          },
        },
      }),
    ]);

    const lineageMaps = await this.hydrateContraLineageMaps(companyId, entries, prisma);

    return entries.map((entry) =>
      this.mapToContraItem(entry, eligibilityCtx.mappedBankLedgerIds, {
        reversalOfVoucherNumber: entry.reversalOfId
          ? lineageMaps.reversalOfVoucherById.get(entry.reversalOfId) ?? null
          : null,
        reversedByVoucherNumber: lineageMaps.reversedByVoucherByOriginalId.get(entry.id) ?? null,
      })
    );
  }

  /**
   * Retrieves single Contra Entry by ID
   */
  static async getContraEntryById(companyId: string, id: string, tx?: any): Promise<ContraEntryItem> {
    const client = (tx || prisma) as typeof prisma;
    const [eligibilityCtx, j] = await Promise.all([
      this.loadContraEligibilityContext(companyId, client),
      client.journalEntry.findUnique({
        where: { id },
        include: {
          createdByUser: { select: { fullName: true } },
          postedByUser: { select: { fullName: true } },
          reversedByUser: { select: { fullName: true } },
          lines: {
            include: {
              ledger: {
                select: {
                  code: true,
                  name: true,
                  group: { select: { name: true } },
                },
              },
            },
            orderBy: { lineNumber: 'asc' },
          },
        },
      }),
    ]);

    if (!j || j.companyId !== companyId) {
      const err = new Error('Contra voucher not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (!j.voucherNumber.startsWith('CV-')) {
      const err = new Error('The requested journal is not a contra entry voucher.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const lineageMaps = await this.hydrateContraLineageMaps(companyId, [j], client);

    return this.mapToContraItem(j, eligibilityCtx.mappedBankLedgerIds, {
      reversalOfVoucherNumber: j.reversalOfId
        ? lineageMaps.reversalOfVoucherById.get(j.reversalOfId) ?? null
        : null,
      reversedByVoucherNumber: lineageMaps.reversedByVoucherByOriginalId.get(j.id) ?? null,
    });
  }

  private static normalizeOptionalText(value?: string | null): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Verifies that an existing journal returned for a Contra idempotency key is a Contra Voucher
   * whose canonical accounting payload (entryDate, source/destination ledgers, amount, canonical
   * fiscalPeriodId, autoPost posting status, reference, and narration) matches the incoming request.
   * Throws HTTP 409 IDEMPOTENCY_KEY_CONFLICT on mismatch.
   */
  private static assertContraIdempotentPayloadMatches(
    existing: any,
    expected: {
      entryDateStr: string;
      sourceLedgerId: string;
      destinationLedgerId: string;
      amount: Decimal;
      fiscalPeriodId?: string | null;
      ambiguousFiscalPeriod?: boolean;
      autoPost: boolean;
      reference?: string | null;
      narration?: string | null;
    },
    mappedBankLedgerIds?: Set<string>
  ): void {
    const isContra =
      typeof existing?.voucherNumber === 'string' && existing.voucherNumber.startsWith('CV-');
    const existingDateStr =
      existing?.entryDate instanceof Date
        ? existing.entryDate.toISOString().split('T')[0]
        : String(existing?.entryDate || '').slice(0, 10);
    const sameDate = existingDateStr === expected.entryDateStr;
    const samePeriod =
      !expected.ambiguousFiscalPeriod &&
      (existing?.fiscalPeriodId ?? null) === (expected.fiscalPeriodId ?? null);
    const samePostingIntent = expected.autoPost
      ? existing?.status !== 'DRAFT'
      : existing?.status === 'DRAFT';

    const lines = Array.isArray(existing?.lines) ? existing.lines : [];
    const debitLine = lines.find((l: any) => AccountingMath.gt(AccountingMath.from(l.debit || 0), 0));
    const creditLine = lines.find((l: any) => AccountingMath.gt(AccountingMath.from(l.credit || 0), 0));

    const sameLedgers =
      lines.length === 2 &&
      debitLine?.ledgerId === expected.destinationLedgerId &&
      creditLine?.ledgerId === expected.sourceLedgerId;
    const sameAmount =
      AccountingMath.equals(AccountingMath.from(existing?.totalDebit || 0), expected.amount) &&
      AccountingMath.equals(AccountingMath.from(existing?.totalCredit || 0), expected.amount);

    const sameReference =
      this.normalizeOptionalText(existing?.reference) ===
      this.normalizeOptionalText(expected.reference);

    const existingNarration = this.normalizeOptionalText(existing?.narration);
    const expectedNarration = this.normalizeOptionalText(expected.narration);
    let sameNarration: boolean;
    if (expectedNarration !== null) {
      sameNarration = existingNarration === expectedNarration;
    } else if (existingNarration === null) {
      sameNarration = true;
    } else {
      const sourceName = creditLine?.ledger?.name || '';
      const sourceGroupName = creditLine?.ledger?.group?.name;
      const destName = debitLine?.ledger?.name || '';
      const destGroupName = debitLine?.ledger?.group?.name;
      const contraType = this.determineContraType(
        this.classifyAccountType(sourceName, sourceGroupName, {
          isMappedActiveBank: mappedBankLedgerIds?.has(creditLine?.ledgerId),
        }),
        this.classifyAccountType(destName, destGroupName, {
          isMappedActiveBank: mappedBankLedgerIds?.has(debitLine?.ledgerId),
        })
      );
      const canonicalDefaultNarration = `Internal Contra Transfer (${contraType.replace(/_/g, ' ')}): ${sourceName} to ${destName}`;
      sameNarration = existingNarration === canonicalDefaultNarration;
    }

    if (
      !isContra ||
      !sameDate ||
      !samePeriod ||
      !samePostingIntent ||
      !sameLedgers ||
      !sameAmount ||
      !sameReference ||
      !sameNarration
    ) {
      const err = new Error(
        'Idempotency key has already been used with a different contra voucher payload.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'IDEMPOTENCY_KEY_CONFLICT';
      throw err;
    }
  }

  /**
   * Creates a new Contra Entry (Draft or Auto-Posted)
   * Validates accounts, positive amount, different accounts, period status, and atomicity
   */
  static async createContraEntry(
    actor: AuthUser,
    input: CreateContraEntryRequest,
    correlationId?: string,
    txClient?: any
  ): Promise<ContraEntryItem> {
    const idempotencyKey =
      typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    const shouldAutoPost = Boolean(input.autoPost);

    // 0. Enforce ACCOUNTING:APPROVE for manual Contra auto-post attempts
    if (shouldAutoPost) {
      const canApprove = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'ACCOUNTING',
        'APPROVE'
      );
      if (!canApprove) {
        const err = new Error(
          'Forbidden: ACCOUNTING:APPROVE permission is required to auto-post contra entries.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 403;
        (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
        throw err;
      }
    }

    // 1. Validate accounts are different (pure input checks before DB transaction)
    if (!input.sourceLedgerId || !input.destinationLedgerId) {
      const err = new Error('Both source and destination accounts are required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (input.sourceLedgerId === input.destinationLedgerId) {
      const err = new Error('Source and destination accounts must be different for a contra transfer.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // 2. Validate positive decimal amount
    const transferAmount = AccountingMath.from(input.amount || '0');
    if (!AccountingMath.gt(transferAmount, 0)) {
      const err = new Error('Transfer amount must be strictly greater than zero.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // 3. Validate entry date
    const parsedEntryDate = parseCalendarDate(input.entryDate, 'entryDate');
    const entryDate = parsedEntryDate.startOfDayUtc;
    const entryDateStr = parsedEntryDate.dateStr;

    const actorUserId = actor.id || actor.userId;
    const now = new Date();
    const amountStr = AccountingMath.format(transferAmount);

    const expectedIdempotentPayload = {
      entryDateStr,
      sourceLedgerId: input.sourceLedgerId,
      destinationLedgerId: input.destinationLedgerId,
      amount: transferAmount,
      fiscalPeriodId: input.fiscalPeriodId ?? null,
      autoPost: shouldAutoPost,
      reference: input.reference?.trim() || null,
      narration: input.narration?.trim() || null,
    };

    const contraInclude = {
      createdByUser: { select: { fullName: true } },
      postedByUser: { select: { fullName: true } },
      reversedByUser: { select: { fullName: true } },
      lines: {
        include: {
          ledger: {
            select: {
              code: true,
              name: true,
              group: { select: { name: true } },
            },
          },
        },
        orderBy: { lineNumber: 'asc' as const },
      },
    };

    // 4. Atomic Double-Entry Transaction (idempotency check + ledger validation + sequence + insert)
    const executeTx = async (tx: any) => {
      const eligibilityCtx = await this.loadContraEligibilityContext(actor.companyId, tx);

      // 4a. Idempotency check INSIDE the transaction with strict payload verification
      if (idempotencyKey) {
        const existing = await tx.journalEntry.findUnique({
          where: {
            companyId_idempotencyKey: {
              companyId: actor.companyId,
              idempotencyKey,
            },
          },
          include: contraInclude,
        });

        if (existing) {
          // MEDIUM-B: Parity with JournalService.createJournal — when participating in a
          // caller-owned financial transaction (`txClient`), NEVER silently reuse an
          // already-committed Contra record from a concurrent transaction. Abort so the
          // caller rolls back cleanly and handles idempotent recovery outside the aborted tx.
          if (txClient) {
            const err = new Error(
              `Contra voucher with idempotency key "${idempotencyKey}" already exists in this company.`
            );
            (err as { statusCode?: number; code?: string; existingJournalId?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string; existingJournalId?: string }).code =
              'IDEMPOTENCY_JOURNAL_EXISTS';
            (err as { statusCode?: number; code?: string; existingJournalId?: string }).existingJournalId =
              existing.id;
            throw err;
          }

          const canonicalPeriod = await JournalService.resolveCanonicalFiscalPeriodIdForReplay(
            actor.companyId,
            entryDate,
            input.fiscalPeriodId,
            tx
          );
          this.assertContraIdempotentPayloadMatches(
            existing,
            {
              ...expectedIdempotentPayload,
              fiscalPeriodId: canonicalPeriod.fiscalPeriodId,
              ambiguousFiscalPeriod: canonicalPeriod.ambiguous,
            },
            eligibilityCtx.mappedBankLedgerIds
          );
          return { journal: existing, mappedBankLedgerIds: eligibilityCtx.mappedBankLedgerIds };
        }
      }

      // BR-7: Enforce opt-in Contra four-eyes and date-window controls
      if (shouldAutoPost) {
        const controls = await CompanyService.getFinancialControls(actor.companyId, tx);
        if (controls.contraFourEyesEnabled) {
          const err = new Error(
            'Four-eyes posting control is enabled for contra vouchers. Save as DRAFT and have a different authorized user post the entry.'
          );
          (err as { statusCode?: number; code?: string }).statusCode = 403;
          (err as { statusCode?: number; code?: string }).code = 'FOUR_EYES_AUTO_POST_FORBIDDEN';
          throw err;
        }
      }

      const dateWindowOverride = await JournalService.enforcePostingDateWindow(
        actor,
        entryDateStr,
        input.dateOverrideReason,
        tx
      );

      // 4b. Lock both AccountLedger rows FOR SHARE in deterministic sorted UUID order
      //     before re-loading eligibility context and validating active/mapped status (eliminates TOCTOU)
      const sortedContraLedgerIds = Array.from(
        new Set([input.sourceLedgerId, input.destinationLedgerId])
      ).sort();
      for (const lid of sortedContraLedgerIds) {
        await lockAccountingRowForShare(tx, 'AccountLedger', actor.companyId, lid);
      }

      const lockedEligibilityCtx = await this.loadContraEligibilityContext(actor.companyId, tx);

      // 4c. Query and validate both ledgers INSIDE the transaction under FOR SHARE locks
      const [sourceLedger, destLedger] = await Promise.all([
        tx.accountLedger.findUnique({
          where: { id: input.sourceLedgerId },
          include: { group: true },
        }),
        tx.accountLedger.findUnique({
          where: { id: input.destinationLedgerId },
          include: { group: true },
        }),
      ]);

      if (!sourceLedger || sourceLedger.companyId !== actor.companyId) {
        const err = new Error('Source account ledger not found in this company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (!destLedger || destLedger.companyId !== actor.companyId) {
        const err = new Error('Destination account ledger not found in this company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (!sourceLedger.isActive) {
        const err = new Error(
          `Source account "${sourceLedger.name}" is inactive. Inactive accounts cannot accept contra postings.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (!destLedger.isActive) {
        const err = new Error(
          `Destination account "${destLedger.name}" is inactive. Inactive accounts cannot accept contra postings.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 4c. Enforce rootType ASSET (Cash and Bank accounts only)
      if (sourceLedger.group.rootType !== 'ASSET') {
        const err = new Error(
          `Contra entries are restricted to liquid Asset accounts (Cash and Bank). "${sourceLedger.name}" is a ${sourceLedger.group.rootType} account.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (destLedger.group.rootType !== 'ASSET') {
        const err = new Error(
          `Contra entries are restricted to liquid Asset accounts (Cash and Bank). "${destLedger.name}" is a ${destLedger.group.rootType} account.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 4d. Strict eligibility verification: Cash (allowlist + exclusions) or active mapped Bank only
      const sourceType = this.classifyAccountType(sourceLedger.name, sourceLedger.group.name, {
        isMappedActiveBank: lockedEligibilityCtx.mappedBankLedgerIds.has(sourceLedger.id),
        paymentClassification: sourceLedger.paymentClassification ?? null,
        isCustomerReceivable: lockedEligibilityCtx.customerReceivableLedgerIds.has(sourceLedger.id),
      });
      const destType = this.classifyAccountType(destLedger.name, destLedger.group.name, {
        isMappedActiveBank: lockedEligibilityCtx.mappedBankLedgerIds.has(destLedger.id),
        paymentClassification: destLedger.paymentClassification ?? null,
        isCustomerReceivable: lockedEligibilityCtx.customerReceivableLedgerIds.has(destLedger.id),
      });

      if (sourceType === 'OTHER_ASSET') {
        const err = new Error(
          `Source account "${sourceLedger.name}" is not an eligible Cash or active mapped Bank account for Contra transfers.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (destType === 'OTHER_ASSET') {
        const err = new Error(
          `Destination account "${destLedger.name}" is not an eligible Cash or active mapped Bank account for Contra transfers.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 4e. Compute default narration if not provided
      const contraType = this.determineContraType(sourceType, destType);
      const defaultNarration =
        input.narration?.trim() ||
        `Internal Contra Transfer (${contraType.replace(/_/g, ' ')}): ${sourceLedger.name} to ${destLedger.name}`;

      // 4f. Fiscal period validation (by explicit ID and by entryDate coverage/locks/overlaps)
      const resolvedFiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
        actor.companyId,
        entryDate,
        input.fiscalPeriodId,
        tx
      );

      const voucherNumber = await this.generateVoucherNumber(actor.companyId, entryDate, tx);

      // Debit Destination Account (cash/bank receiving funds)
      // Credit Source Account (cash/bank releasing funds)
      const journal = await tx.journalEntry.create({
        data: {
          companyId: actor.companyId,
          voucherNumber,
          idempotencyKey: idempotencyKey || null,
          entryDate,
          fiscalPeriodId: resolvedFiscalPeriodId,
          narration: defaultNarration,
          reference: input.reference?.trim() || null,
          status: shouldAutoPost ? 'POSTED' : 'DRAFT',
          totalDebit: amountStr,
          totalCredit: amountStr,
          createdByUserId: actorUserId,
          postedAt: shouldAutoPost ? now : null,
          postedByUserId: shouldAutoPost ? actorUserId : null,
          lines: {
            create: [
              {
                companyId: actor.companyId,
                ledgerId: destLedger.id,
                lineNumber: 1,
                debit: amountStr,
                credit: '0.0000',
                description: `Contra Transfer To: ${destLedger.name}`,
              },
              {
                companyId: actor.companyId,
                ledgerId: sourceLedger.id,
                lineNumber: 2,
                debit: '0.0000',
                credit: amountStr,
                description: `Contra Transfer From: ${sourceLedger.name}`,
              },
            ],
          },
        },
        include: contraInclude,
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: shouldAutoPost ? 'CONTRA_VOUCHER_POSTED' : 'CONTRA_VOUCHER_DRAFT_CREATED',
          entity: 'JournalEntry',
          entityId: journal.id,
          severity: 'INFO',
          correlationId,
          metadata: {
            voucherNumber: journal.voucherNumber,
            amount: amountStr,
            sourceLedger: sourceLedger.name,
            destinationLedger: destLedger.name,
            status: journal.status,
          },
        },
        tx
      );

      if (dateWindowOverride.overridden) {
        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'DATE_WINDOW_OVERRIDE_USED',
            entity: 'JournalEntry',
            entityId: journal.id,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: journal.voucherNumber,
              entryDate: entryDateStr,
              companyToday: dateWindowOverride.companyToday,
              diffDays: dateWindowOverride.diffDays,
              violationType: dateWindowOverride.violationType,
              reason: dateWindowOverride.reason,
              context: shouldAutoPost ? 'CONTRA_AUTO_POST' : 'CONTRA_DRAFT',
            },
          },
          tx
        );
      }

      return { journal, mappedBankLedgerIds: eligibilityCtx.mappedBankLedgerIds };
    };

    if (txClient) {
      const result = await executeTx(txClient);
      return this.mapToContraItem(result.journal, result.mappedBankLedgerIds);
    }

    try {
      const result = await runWithPgTransactionRetry(() =>
        prisma.$transaction(executeTx)
      );
      return this.mapToContraItem(result.journal, result.mappedBankLedgerIds);
    } catch (err: any) {
      if (isPgUniqueViolation(err) && idempotencyKey) {
        const existing = await prisma.journalEntry.findUnique({
          where: {
            companyId_idempotencyKey: {
              companyId: actor.companyId,
              idempotencyKey,
            },
          },
          include: contraInclude,
        });
        if (existing) {
          const [eligibilityCtx, canonicalPeriod] = await Promise.all([
            this.loadContraEligibilityContext(actor.companyId, prisma),
            JournalService.resolveCanonicalFiscalPeriodIdForReplay(
              actor.companyId,
              entryDate,
              input.fiscalPeriodId,
              prisma
            ),
          ]);
          this.assertContraIdempotentPayloadMatches(
            existing,
            {
              ...expectedIdempotentPayload,
              fiscalPeriodId: canonicalPeriod.fiscalPeriodId,
              ambiguousFiscalPeriod: canonicalPeriod.ambiguous,
            },
            eligibilityCtx.mappedBankLedgerIds
          );
          return this.mapToContraItem(existing, eligibilityCtx.mappedBankLedgerIds);
        }
      }
      throw err;
    }
  }

  /**
   * Posts an existing draft Contra Entry atomically with row lock, line re-summation,
   * active liquid ASSET ledger revalidation, fiscal period validation, conditional update,
   * and transactional audit logging.
   */
  static async postContraEntry(
    actor: AuthUser,
    id: string,
    correlationId?: string,
    txClient?: any,
    options?: { dateOverrideReason?: string | null }
  ): Promise<ContraEntryItem> {
    const actorUserId = actor.id || actor.userId;

    // Enforce ACCOUNTING:APPROVE at service boundary (fail-closed)
    const canApprove = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      'ACCOUNTING',
      'APPROVE'
    );
    if (!canApprove) {
      const err = new Error(
        'Forbidden: ACCOUNTING:APPROVE permission is required to post contra entries.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const executeTx = async (tx: any): Promise<ContraEntryItem> => {
      const now = new Date();
      await JournalService.lockJournalRowForUpdate(tx, actor.companyId, id);

      const journal = await tx.journalEntry.findUnique({
        where: { id },
        include: {
          lines: {
            include: { ledger: { select: { code: true, name: true } } },
          },
        },
      });

      if (!journal || journal.companyId !== actor.companyId) {
        const err = new Error('Contra voucher not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (!journal.voucherNumber.startsWith('CV-')) {
        const err = new Error('The specified voucher is not a contra entry.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (journal.status !== 'DRAFT') {
        const err = new Error(`Only draft contra entries can be posted. Current status: ${journal.status}.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // BR-7: Four-eyes maker-checker control & date-window control on contra posting
      const controls = await CompanyService.getFinancialControls(actor.companyId, tx);
      if (
        controls.contraFourEyesEnabled &&
        journal.createdByUserId &&
        journal.createdByUserId === actorUserId
      ) {
        const err = new Error(
          'Four-eyes posting control is enabled: the creator of a contra voucher cannot post their own draft.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 403;
        (err as { statusCode?: number; code?: string }).code = 'FOUR_EYES_SELF_POST_FORBIDDEN';
        throw err;
      }

      const journalEntryDateStr =
        journal.entryDate instanceof Date
          ? journal.entryDate.toISOString().split('T')[0]
          : String(journal.entryDate).slice(0, 10);
      const dateWindowOverride = await JournalService.enforcePostingDateWindow(
        actor,
        journalEntryDateStr,
        options?.dateOverrideReason,
        tx
      );

      // Re-sum lines and verify balance
      if (!journal.lines || journal.lines.length < 2) {
        const err = new Error('Cannot post contra entry with fewer than two posting lines.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      let sumDebit = new Decimal(0);
      let sumCredit = new Decimal(0);
      for (const line of journal.lines) {
        const debit = AccountingMath.from(line.debit);
        const credit = AccountingMath.from(line.credit);
        if (AccountingMath.lt(debit, 0) || AccountingMath.lt(credit, 0)) {
          const err = new Error('Cannot post contra entry with negative line amounts.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        const hasDebit = AccountingMath.gt(debit, 0);
        const hasCredit = AccountingMath.gt(credit, 0);
        if ((hasDebit && hasCredit) || (!hasDebit && !hasCredit)) {
          const err = new Error('Cannot post contra entry with invalid debit/credit line.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        sumDebit = sumDebit.plus(debit);
        sumCredit = sumCredit.plus(credit);
      }

      if (
        !AccountingMath.gt(sumDebit, 0) ||
        !AccountingMath.equals(sumDebit, sumCredit) ||
        !AccountingMath.equals(sumDebit, journal.totalDebit) ||
        !AccountingMath.equals(sumCredit, journal.totalCredit)
      ) {
        const err = new Error('Cannot post unbalanced contra entry.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Lock referenced AccountLedger rows FOR SHARE in deterministic sorted UUID order
      // (after JournalEntry FOR UPDATE) before revalidating active & Cash/Bank mapping status
      const uniqueLedgerIds: string[] = Array.from(
        new Set<string>(journal.lines.map((l: { ledgerId: string }) => l.ledgerId))
      ).sort();
      for (const lid of uniqueLedgerIds) {
        await lockAccountingRowForShare(tx, 'AccountLedger', actor.companyId, lid);
      }

      const [eligibilityCtx, ledgers] = await Promise.all([
        this.loadContraEligibilityContext(actor.companyId, tx),
        tx.accountLedger.findMany({
          where: {
            id: { in: uniqueLedgerIds },
            companyId: actor.companyId,
          },
          include: { group: true },
        }),
      ]);
      const ledgerMap = new Map<string, any>(ledgers.map((l: any) => [l.id, l]));

      for (const line of journal.lines) {
        const ledger = ledgerMap.get(line.ledgerId);
        if (!ledger) {
          const err = new Error(
            `Contra line ${line.lineNumber} references missing or cross-company ledger (${line.ledgerId}).`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (!ledger.isActive) {
          const err = new Error(
            `Cannot post contra entry: account "${ledger.name}" is inactive.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (ledger.group?.rootType !== 'ASSET') {
          const err = new Error(
            `Contra entries are restricted to liquid Asset accounts (Cash and Bank). "${ledger.name}" is a ${ledger.group?.rootType || 'non-ASSET'} account.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        const acctType = this.classifyAccountType(ledger.name, ledger.group?.name, {
          isMappedActiveBank: eligibilityCtx.mappedBankLedgerIds.has(ledger.id),
          paymentClassification: ledger.paymentClassification ?? null,
          isCustomerReceivable: eligibilityCtx.customerReceivableLedgerIds.has(ledger.id),
        });
        if (acctType === 'OTHER_ASSET') {
          const err = new Error(
            `Account "${ledger.name}" is not an eligible Cash or active mapped Bank account for Contra transfers.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
      }

      // Validate fiscal period by explicit ID and entryDate coverage/locks/overlaps
      const resolvedFiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
        actor.companyId,
        journal.entryDate,
        journal.fiscalPeriodId,
        tx
      );

      const updateData: any = {
        status: 'POSTED',
        postedAt: now,
        postedByUserId: actorUserId,
      };
      if (resolvedFiscalPeriodId && !journal.fiscalPeriodId) {
        updateData.fiscalPeriodId = resolvedFiscalPeriodId;
      }

      const updated = await tx.journalEntry.updateMany({
        where: {
          id,
          companyId: actor.companyId,
          status: 'DRAFT',
        },
        data: updateData,
      });

      if (updated.count !== 1) {
        const err = new Error('Contra voucher was already posted or modified by another request.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: 'CONTRA_VOUCHER_POSTED',
          entity: 'JournalEntry',
          entityId: id,
          severity: 'INFO',
          correlationId,
          metadata: {
            voucherNumber: journal.voucherNumber,
            totalDebit: AccountingMath.format(sumDebit),
            totalCredit: AccountingMath.format(sumCredit),
          },
        },
        tx
      );

      if (dateWindowOverride.overridden) {
        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'DATE_WINDOW_OVERRIDE_USED',
            entity: 'JournalEntry',
            entityId: id,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: journal.voucherNumber,
              entryDate: journalEntryDateStr,
              companyToday: dateWindowOverride.companyToday,
              diffDays: dateWindowOverride.diffDays,
              violationType: dateWindowOverride.violationType,
              reason: dateWindowOverride.reason,
              context: 'CONTRA_POST',
            },
          },
          tx
        );
      }

      return this.getContraEntryById(actor.companyId, id, tx);
    };

    if (txClient) {
      return executeTx(txClient);
    }

    return runWithPgTransactionRetry(() => prisma.$transaction(executeTx));
  }

  /**
   * Reverses a posted Contra Entry atomically with row lock, reversal fiscal period validation,
   * deterministic idempotency key, conditional POSTED -> REVERSED update, and transactional audit logging.
   */
  static async reverseContraEntry(
    actor: AuthUser,
    id: string,
    reason: string,
    correlationId?: string
  ): Promise<{ original: ContraEntryItem; reversal: ContraEntryItem }> {
    const actorUserId = actor.id || actor.userId;

    // Enforce ACCOUNTING:APPROVE at service boundary (fail-closed)
    const canApprove = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      'ACCOUNTING',
      'APPROVE'
    );
    if (!canApprove) {
      const err = new Error(
        'Forbidden: ACCOUNTING:APPROVE permission is required to reverse contra entries.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const now = new Date();

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // 1. Lock original journal row
      await JournalService.lockJournalRowForUpdate(tx, actor.companyId, id);

      const original = await tx.journalEntry.findUnique({
        where: { id },
        include: {
          lines: {
            include: { ledger: { select: { code: true, name: true } } },
            orderBy: { lineNumber: 'asc' },
          },
        },
      });

      if (!original || original.companyId !== actor.companyId) {
        const err = new Error('Contra voucher not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (!original.voucherNumber.startsWith('CV-')) {
        const err = new Error('The specified voucher is not a contra entry.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (original.status !== 'POSTED') {
        const err = new Error(
          `Only posted contra entries can be reversed. Current status: ${original.status}.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const idemKey = typeof original.idempotencyKey === 'string' ? original.idempotencyKey : '';
      if (original.reversalOfId || idemKey.startsWith('JOURNAL_REV:')) {
        const err = new Error(
          `Contra voucher ${original.voucherNumber} is a reversal entry and cannot be reversed again. Create a new contra transfer instead.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'REVERSAL_JOURNAL_CANNOT_BE_REVERSED';
        throw err;
      }

      // 2. Resolve reversal accounting calendar date in company timezone
      const companyTimezone = await WorkPolicyService.resolveCompanyTimezone(actor.companyId, tx);
      const reversalDate = parseCalendarDate(
        getLocalCalendarDateStr(companyTimezone, now),
        'entryDate'
      );

      // 3. Validate fiscal period for the reversal date
      const reversalFiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
        actor.companyId,
        reversalDate.startOfDayUtc,
        null,
        tx
      );

      // 4. Conditional atomic POSTED -> REVERSED transition
      const updated = await tx.journalEntry.updateMany({
        where: {
          id: original.id,
          companyId: actor.companyId,
          status: 'POSTED',
        },
        data: {
          status: 'REVERSED',
          reversedAt: now,
          reversedByUserId: actorUserId,
        },
      });

      if (updated.count !== 1) {
        const err = new Error('Contra voucher was already reversed by another request.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // 5. Generate reversal voucher number
      const reversalVoucherNumber = await this.generateVoucherNumber(
        actor.companyId,
        reversalDate.startOfDayUtc,
        tx
      );

      // 6. Invert lines: original debit becomes credit; original credit becomes debit
      const reversalLines = original.lines.map((line: any, idx: number) => ({
        companyId: actor.companyId,
        ledgerId: line.ledgerId,
        lineNumber: idx + 1,
        debit: line.credit.toString(),
        credit: line.debit.toString(),
        description: `Reversal of ${original.voucherNumber} line ${line.lineNumber}: ${line.description || ''}`,
      }));

      // 7. Create reversing journal entry with deterministic idempotency key
      const reversalJournal = await tx.journalEntry.create({
        data: {
          companyId: actor.companyId,
          voucherNumber: reversalVoucherNumber,
          idempotencyKey: `JOURNAL_REV:${original.id}`,
          entryDate: reversalDate.startOfDayUtc,
          fiscalPeriodId: reversalFiscalPeriodId,
          narration: `Reversal of Contra Voucher ${original.voucherNumber}. Reason: ${reason}`,
          reference: `REV-${original.voucherNumber}`,
          status: 'POSTED',
          totalDebit: original.totalCredit.toString(),
          totalCredit: original.totalDebit.toString(),
          createdByUserId: actorUserId,
          postedAt: now,
          postedByUserId: actorUserId,
          reversalOfId: original.id,
          lines: {
            create: reversalLines,
          },
        },
        include: {
          createdByUser: { select: { fullName: true } },
          postedByUser: { select: { fullName: true } },
          reversedByUser: { select: { fullName: true } },
          lines: {
            include: {
              ledger: {
                select: {
                  code: true,
                  name: true,
                  group: { select: { name: true } },
                },
              },
            },
            orderBy: { lineNumber: 'asc' },
          },
        },
      });

      // 8. Atomic audit logging inside the same transaction
      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: 'CONTRA_VOUCHER_REVERSED',
          entity: 'JournalEntry',
          entityId: original.id,
          severity: 'WARN',
          correlationId,
          metadata: {
            originalVoucherNumber: original.voucherNumber,
            reversalVoucherNumber: reversalJournal.voucherNumber,
            reason,
          },
        },
        tx
      );

      const [eligibilityCtx, originalItem] = await Promise.all([
        this.loadContraEligibilityContext(actor.companyId, tx),
        this.getContraEntryById(actor.companyId, original.id, tx),
      ]);

      return {
        original: originalItem,
        reversal: this.mapToContraItem(reversalJournal, eligibilityCtx.mappedBankLedgerIds),
      };
      })
    );
  }
}
