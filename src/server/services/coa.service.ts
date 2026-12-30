import crypto from 'crypto';
import { prisma } from '../db/client.js';
import {
  AccountRootType,
  BalanceType,
  AccountGroupItem,
  AccountLedgerItem,
  CreateAccountGroupRequest,
  CreateAccountLedgerRequest,
  UpdateAccountLedgerRequest,
  SuggestedLedgerCodeResponse,
  PaymentLedgerClassification,
  AuthUser,
} from '../../shared/types.js';
import { AccountingMath } from '../accounting/decimal-math.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import { getDefaultAccountNature } from '../../shared/account-nature.js';
import {
  isClassificationCompatibleWithRootType,
  isValidPaymentLedgerClassification,
  PAYMENT_LEDGER_CLASSIFICATION_MAP,
} from '../../shared/payment-classification.js';
import {
  AccountGroupCodeRef,
  getAllowedCodeRangeLabel,
  getDefaultRootCodeForType,
  suggestNextLedgerCode,
  validateLedgerCodeForGroup,
} from '../../shared/account-code.js';
import {
  executeInPgSavepoint,
  isPgUniqueViolation,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';
import { checkLedgerProtectedAsPayrollExpense } from '../accounting/payroll-ledger-guard.js';

const companyLedgerCreationLocks = new Map<string, Promise<unknown>>();

async function withCompanyLedgerLock<T>(companyId: string, fn: () => Promise<T>): Promise<T> {
  const prev = companyLedgerCreationLocks.get(companyId) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  companyLedgerCreationLocks.set(companyId, chained);

  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (companyLedgerCreationLocks.get(companyId) === chained) {
      companyLedgerCreationLocks.delete(companyId);
    }
  }
}

function isPrismaUniqueConstraintError(err: unknown): err is { code: string; meta?: { target?: unknown } } {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002');
}

function getUniqueConstraintTarget(err: { meta?: { target?: unknown } }): string[] {
  const target = err.meta?.target;
  if (Array.isArray(target)) return target.map((t) => String(t).toLowerCase());
  if (typeof target === 'string') return [target.toLowerCase()];
  return [];
}

function deriveDefaultCashLedgerLockKeys(companyId: string): [number, number] {
  const digest = crypto
    .createHash('sha256')
    .update(`coa:default-cash-ledger:${companyId}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

const RESTRICTED_CASH_GROUP_NAME_REGEX =
  /\b(receivables?|debtors?|customer|ar\b|inventories|inventory|stocks?|goods|prepaids?|advances?|security\s*deposits?|deposits?|fixed\s*assets?|fixed|equipment|machinery|furniture|vehicles?|buildings?|land|property|computer|software|intangibles?|goodwill|depreciation|tax(?:es)?|vat|gst|tds|input\s+tax|loans?|investments?|security|clearing|suspense)\b/i;

export class CoaService {
  /**
   * CompanySetting key storing the tenant's Default Cash Ledger ID (Phase 6).
   * Uses existing CompanySetting key-value infrastructure without requiring an extra table.
   */
  public static readonly DEFAULT_CASH_LEDGER_SETTING_KEY = 'DEFAULT_CASH_LEDGER_ID';
  public static readonly DEFAULT_CASH_LEDGER_NAME = 'Cash';

  /**
   * Standard system AccountGroup definitions shared across COA initialization and
   * Option A fresh-tenant fallback.
   */
  private static readonly DEFAULT_ROOT_GROUPS: ReadonlyArray<{
    code: string;
    name: string;
    rootType: AccountRootType;
  }> = [
    { code: '1000', name: 'Assets', rootType: 'ASSET' },
    { code: '2000', name: 'Liabilities', rootType: 'LIABILITY' },
    { code: '3000', name: 'Equity', rootType: 'EQUITY' },
    { code: '4000', name: 'Income', rootType: 'INCOME' },
    { code: '5000', name: 'Expenses', rootType: 'EXPENSE' },
  ];

  /**
   * Transaction-aware, idempotent initialization of standard root AccountGroups and the
   * system `2100 — Employees & Payroll` LIABILITY sub-group for a company.
   * Uses a savepoint when available so concurrent initialization P2002 races do not abort
   * an enclosing PostgreSQL transaction.
   */
  static async ensureDefaultGroupsTx(tx: any, companyId: string): Promise<void> {
    if (!companyId || typeof companyId !== 'string') {
      throw new Error('companyId is required to initialize default account groups.');
    }

    const groupDelegate = tx?.accountGroup;
    if (!groupDelegate || typeof groupDelegate.create !== 'function') {
      return;
    }

    let existingCount = 0;
    if (typeof groupDelegate.count === 'function') {
      existingCount = await groupDelegate.count({ where: { companyId } });
    } else if (typeof groupDelegate.findMany === 'function') {
      const existing = await groupDelegate.findMany({
        where: { companyId },
        take: 1,
      });
      existingCount = Array.isArray(existing) ? existing.length : 0;
    }

    if (existingCount > 0) return;

    const createAllDefaults = async () => {
      const createdGroups = new Map<string, string>();

      for (const g of this.DEFAULT_ROOT_GROUPS) {
        const created = await groupDelegate.create({
          data: {
            companyId,
            code: g.code,
            name: g.name,
            rootType: g.rootType,
            isSystem: true,
          },
        });
        createdGroups.set(g.name, created.id);
      }

      // Prepare Employees parent group under Liabilities (for employee main ledgers and payroll)
      const liabilitiesId = createdGroups.get('Liabilities');
      if (liabilitiesId) {
        await groupDelegate.create({
          data: {
            companyId,
            code: '2100',
            name: 'Employees & Payroll',
            rootType: 'LIABILITY',
            parentGroupId: liabilitiesId,
            isSystem: true,
          },
        });
      }
    };

    const outcome = await executeInPgSavepoint<void>(
      tx,
      'sp_coa_ensure_default_groups',
      createAllDefaults
    );

    if (!outcome.ok) {
      if (isPgUniqueViolation(outcome.error) && outcome.rolledBack) {
        // Concurrent request already initialized this company's default groups.
        return;
      }
      throw outcome.error;
    }
  }

  /**
   * Initializes standard root account groups for a company if they do not exist
   * Includes standard root types and the Employees parent group requested in Phase 4 Section 2
   */
  static async ensureDefaultGroups(companyId: string): Promise<void> {
    const existingCount = await prisma.accountGroup.count({
      where: { companyId },
    });

    if (existingCount > 0) return;

    await prisma.$transaction(async (tx) => {
      await this.ensureDefaultGroupsTx(tx, companyId);
    });
  }

  /**
   * Reads the configured company-wise Default Cash Ledger ID from CompanySetting.
   * Returns null if unconfigured or if the delegate is unavailable in minimal test mocks.
   */
  static async getDefaultCashLedgerId(companyId: string, txClient: any = prisma): Promise<string | null> {
    if (!companyId || typeof companyId !== 'string') return null;
    const settingDelegate = txClient?.companySetting;
    if (!settingDelegate) return null;

    let row: { value?: string | null } | null = null;
    if (typeof settingDelegate.findUnique === 'function') {
      row = await settingDelegate.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: this.DEFAULT_CASH_LEDGER_SETTING_KEY,
          },
        },
        select: { value: true },
      });
    } else if (typeof settingDelegate.findFirst === 'function') {
      row = await settingDelegate.findFirst({
        where: {
          companyId,
          key: this.DEFAULT_CASH_LEDGER_SETTING_KEY,
        },
        select: { value: true },
      });
    }

    const trimmed = typeof row?.value === 'string' ? row.value.trim() : '';
    return trimmed || null;
  }

  /**
   * Validates that a ledger row qualifies as a pure active Cash ASSET ledger
   * (same company, active, ASSET rootType, paymentClassification == null,
   * not mapped to a CompanyBankAccount, not a Customer receivable ledger,
   * and classified as Cash rather than Bank or non-cash asset).
   */
  private static async isEligibleDefaultCashCandidate(
    companyId: string,
    ledger: any,
    db: any
  ): Promise<boolean> {
    if (!ledger || ledger.companyId !== companyId || !ledger.isActive) return false;
    if (ledger.group?.rootType !== 'ASSET') return false;
    if (ledger.paymentClassification !== null && ledger.paymentClassification !== undefined) {
      return false;
    }

    const text = `${ledger.name || ''} ${ledger.group?.name || ''}`.toLowerCase();
    if (
      /\b(receivable|debtor|customer|ar\b|inventory|stock|goods|prepaid|advance|deposit|fixed|equipment|machinery|furniture|vehicle|building|land|property|computer|software|intangible|goodwill|depreciation|tax|vat|gst|tds|input\s+tax|loan|investment|security|clearing|suspense)\b/i.test(
        text
      )
    ) {
      return false;
    }
    if (!/\b(cash|vault|till|drawer|petty)\b/i.test(text)) {
      return false;
    }

    if (typeof db?.companyBankAccount?.findFirst === 'function') {
      const mappedBank = await db.companyBankAccount.findFirst({
        where: { companyId, ledgerId: ledger.id, isActive: true },
        select: { id: true },
      });
      if (mappedBank) return false;
    }

    if (typeof db?.customer?.findFirst === 'function') {
      const mappedCustomer = await db.customer.findFirst({
        where: { companyId, receivableLedgerId: ledger.id },
        select: { id: true },
      });
      if (mappedCustomer) return false;
    }

    return true;
  }

  private static async upsertDefaultCashSetting(
    companyId: string,
    ledgerId: string,
    db: any
  ): Promise<void> {
    if (typeof db?.companySetting?.upsert === 'function') {
      await db.companySetting.upsert({
        where: {
          companyId_key: {
            companyId,
            key: this.DEFAULT_CASH_LEDGER_SETTING_KEY,
          },
        },
        update: { value: ledgerId },
        create: {
          companyId,
          key: this.DEFAULT_CASH_LEDGER_SETTING_KEY,
          value: ledgerId,
        },
      });
    }
  }

  /**
   * Idempotently ensures the company-wise Default Cash Ledger named "Cash" exists
   * under an ASSET group and is stored in CompanySetting (`DEFAULT_CASH_LEDGER_ID`).
   *
   * - Multi-company isolated (strictly scoped by `companyId`).
   * - Concurrency-safe (in-process per-company lock + PostgreSQL savepoint + P2002 recovery).
   * - Preserves existing ledgers (e.g. `[1001] Cash in Hand` stays untouched and eligible).
   * - Gracefully returns null when running under minimal unit-test Prisma mocks lacking
   *   write/group delegates so unrelated unit tests are never disrupted.
   */
  static async ensureDefaultCashLedger(
    companyId: string,
    txClient?: any
  ): Promise<{
    id: string;
    code: string | null;
    name: string;
    groupId: string;
    groupName: string;
    currency: string;
    created: boolean;
  } | null> {
    if (!companyId || typeof companyId !== 'string') return null;
    const db = txClient || prisma;

    if (
      !db?.accountLedger ||
      (typeof db.accountLedger.findFirst !== 'function' &&
        typeof db.accountLedger.findUnique !== 'function')
    ) {
      return null;
    }

    const resolveExistingConfiguredOrNamed = async (
      client: any
    ): Promise<{
      id: string;
      code: string | null;
      name: string;
      groupId: string;
      groupName: string;
      currency: string;
      created: boolean;
    } | null> => {
      // 1. Check CompanySetting DEFAULT_CASH_LEDGER_ID
      const configuredId = await this.getDefaultCashLedgerId(companyId, client);
      if (configuredId) {
        const configuredLedger =
          typeof client.accountLedger.findUnique === 'function'
            ? await client.accountLedger.findUnique({
                where: { id: configuredId },
                include: { group: { select: { id: true, name: true, rootType: true } } },
              })
            : await client.accountLedger.findFirst({
                where: { id: configuredId, companyId },
                include: { group: { select: { id: true, name: true, rootType: true } } },
              });

        if (await this.isEligibleDefaultCashCandidate(companyId, configuredLedger, client)) {
          return {
            id: configuredLedger.id,
            code: configuredLedger.code ?? null,
            name: configuredLedger.name,
            groupId: configuredLedger.groupId,
            groupName: configuredLedger.group?.name || 'Assets',
            currency: configuredLedger.currency || 'USD',
            created: false,
          };
        }
      }

      // 2. Check for an existing active company ledger named "Cash" (case-insensitive)
      if (typeof client.accountLedger.findFirst === 'function') {
        const existingNamedCash = await client.accountLedger.findFirst({
          where: {
            companyId,
            name: { equals: this.DEFAULT_CASH_LEDGER_NAME, mode: 'insensitive' },
          },
          include: { group: { select: { id: true, name: true, rootType: true } } },
        });

        if (await this.isEligibleDefaultCashCandidate(companyId, existingNamedCash, client)) {
          await this.upsertDefaultCashSetting(companyId, existingNamedCash.id, client);
          return {
            id: existingNamedCash.id,
            code: existingNamedCash.code ?? null,
            name: existingNamedCash.name,
            groupId: existingNamedCash.groupId,
            groupName: existingNamedCash.group?.name || 'Assets',
            currency: existingNamedCash.currency || 'USD',
            created: false,
          };
        }
      }

      return null;
    };

    // Fast path without locking if already configured/present
    const fastExisting = await resolveExistingConfiguredOrNamed(db);
    if (fastExisting) return fastExisting;

    // If write delegates are not available (e.g., minimal unit-test Prisma mocks), return null safely
    if (
      typeof db?.accountLedger?.create !== 'function' ||
      typeof db?.accountGroup?.findMany !== 'function'
    ) {
      return null;
    }

    const executeCreation = async (
      activeTx: any,
      isInActiveTransaction: boolean
    ): Promise<{
      id: string;
      code: string | null;
      name: string;
      groupId: string;
      groupName: string;
      currency: string;
      created: boolean;
    } | null> => {
      // Acquire deterministic PostgreSQL transaction-scoped advisory lock per company so
      // concurrent multi-process / multi-request provisioning can never create duplicate Cash ledgers.
      if (isInActiveTransaction && typeof activeTx?.$executeRaw === 'function') {
        const [lockKey1, lockKey2] = deriveDefaultCashLedgerLockKeys(companyId);
        await activeTx.$executeRaw`
          SELECT pg_advisory_xact_lock(${lockKey1}::integer, ${lockKey2}::integer)
        `;
      }

      // Double-check inside lock & active transaction for strict idempotency
      const rechecked = await resolveExistingConfiguredOrNamed(activeTx);
      if (rechecked) return rechecked;

      await this.ensureDefaultGroupsTx(activeTx, companyId);

      const allGroupsRaw = await activeTx.accountGroup.findMany({
        where: { companyId },
        select: { id: true, code: true, name: true, rootType: true, parentGroupId: true },
        orderBy: [{ code: 'asc' }, { name: 'asc' }],
      });
      const allGroups: AccountGroupCodeRef[] = Array.isArray(allGroupsRaw) ? allGroupsRaw : [];
      const assetGroups = allGroups.filter((g) => g.rootType === 'ASSET');
      if (assetGroups.length === 0) return null;

      // Exclude ASSET groups whose names match restricted non-cash asset patterns (e.g. Deposits,
      // Advances, Receivables) so the provisioned "Cash" ledger is always eligible as a Cash source.
      const cleanAssetGroups = assetGroups.filter(
        (g) => !RESTRICTED_CASH_GROUP_NAME_REGEX.test(g.name || '')
      );
      const candidateGroups = cleanAssetGroups.length > 0 ? cleanAssetGroups : assetGroups;

      // Prefer a clean Cash-specific ASSET group, then root "Assets" (1000), then "Current Assets", then first clean ASSET group
      const targetGroup =
        candidateGroups.find((g) => /\bcash\b/i.test(g.name || '')) ||
        candidateGroups.find(
          (g) => g.code === '1000' || /^assets$/i.test((g.name || '').trim())
        ) ||
        candidateGroups.find((g) => /\bcurrent\s+assets?\b/i.test(g.name || '')) ||
        candidateGroups[0];

      const existingCodeRows =
        typeof activeTx.accountLedger.findMany === 'function'
          ? await activeTx.accountLedger.findMany({
              where: { companyId, code: { not: null } },
              select: { code: true },
            })
          : [];
      const existingCodes = Array.isArray(existingCodeRows)
        ? existingCodeRows
            .map((r: { code?: string | null }) => r.code)
            .filter((c): c is string => Boolean(c && c.trim()))
        : [];

      const currency = await CompanyService.getBaseCurrency(companyId, activeTx).catch(() => 'USD');

      // Retry code allocation up to 5 times in case of concurrent code collision
      let attemptCodes = [...existingCodes];
      for (let attempt = 0; attempt < 5; attempt++) {
        const suggestedCode = suggestNextLedgerCode({
          targetGroup,
          allGroups,
          existingLedgerCodes: attemptCodes,
        });
        const candidateCode = suggestedCode || null;

        const createOutcome = await executeInPgSavepoint<any>(
          activeTx,
          `sp_coa_default_cash_${attempt}`,
          async () =>
            activeTx.accountLedger.create({
              data: {
                companyId,
                groupId: targetGroup.id,
                code: candidateCode,
                name: this.DEFAULT_CASH_LEDGER_NAME,
                currency,
                openingBalance: '0.0000',
                openingBalanceType: 'DEBIT',
                isActive: true,
                paymentClassification: null,
              },
              include: { group: { select: { id: true, name: true, rootType: true } } },
            })
        );

        if (createOutcome.ok) {
          const created = createOutcome.value;
          await this.upsertDefaultCashSetting(companyId, created.id, activeTx);
          return {
            id: created.id,
            code: created.code ?? null,
            name: created.name,
            groupId: created.groupId,
            groupName: created.group?.name || targetGroup.name,
            currency: created.currency || currency,
            created: true,
          };
        }

        const err = createOutcome.error;
        if (isPrismaUniqueConstraintError(err) || isPgUniqueViolation(err)) {
          // Check if a concurrent request just created the "Cash" ledger
          const raced = await resolveExistingConfiguredOrNamed(activeTx);
          if (raced) return raced;

          // If unique conflict is on ledger name (e.g. an inactive/ineligible "Cash" already exists),
          // stop retrying rather than looping through codes.
          const targets = getUniqueConstraintTarget(err as { meta?: { target?: unknown } });
          if (targets.some((t) => t.includes('name'))) {
            return null;
          }

          // Otherwise a ledger code collision occurred; advance candidate code and retry
          if (candidateCode) {
            attemptCodes.push(candidateCode);
            continue;
          }
        }
        throw err;
      }

      return resolveExistingConfiguredOrNamed(activeTx);
    };

    if (txClient) {
      return executeCreation(txClient, true);
    }

    return withCompanyLedgerLock(companyId, async () => {
      if (typeof (prisma as any).$transaction === 'function') {
        return runWithPgTransactionRetry(() =>
          prisma.$transaction(async (tx: any) => executeCreation(tx, true))
        );
      }
      return executeCreation(prisma, false);
    });
  }

  /**
   * Lists all account groups for the authenticated company
   */
  static async listGroups(companyId: string): Promise<AccountGroupItem[]> {
    await this.ensureDefaultGroups(companyId);

    const groups = await prisma.accountGroup.findMany({
      where: { companyId },
      include: { parentGroup: { select: { name: true } } },
      orderBy: [{ rootType: 'asc' }, { code: 'asc' }],
    });

    return groups.map((g) => ({
      id: g.id,
      companyId: g.companyId,
      code: g.code,
      name: g.name,
      rootType: g.rootType,
      parentGroupId: g.parentGroupId,
      parentGroupName: g.parentGroup?.name || null,
      isSystem: g.isSystem,
      createdAt: g.createdAt.toISOString(),
    }));
  }

  /**
   * Creates a custom account group or sub-group
   */
  static async createGroup(
    actor: AuthUser,
    input: CreateAccountGroupRequest,
    correlationId?: string
  ): Promise<AccountGroupItem> {
    const code = input.code.trim();
    const name = input.name.trim();

    if (!code || !name) {
      const err = new Error('Group code and name are required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Check unique code & name within company
    const existing = await prisma.accountGroup.findFirst({
      where: {
        companyId: actor.companyId,
        OR: [{ code }, { name }],
      },
    });

    if (existing) {
      const err = new Error(`An account group with code "${code}" or name "${name}" already exists.`);
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    // If parent group specified, ensure it belongs to the same company and matches rootType
    if (input.parentGroupId) {
      const parent = await prisma.accountGroup.findUnique({
        where: { id: input.parentGroupId },
      });

      if (!parent || parent.companyId !== actor.companyId) {
        const err = new Error('Specified parent group not found in this company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (parent.rootType !== input.rootType) {
        const err = new Error(
          `Sub-group root type "${input.rootType}" must match parent group root type "${parent.rootType}".`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    const group = await prisma.accountGroup.create({
      data: {
        companyId: actor.companyId,
        code,
        name,
        rootType: input.rootType,
        parentGroupId: input.parentGroupId || null,
        isSystem: false,
      },
      include: { parentGroup: { select: { name: true } } },
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.id,
      action: 'ACCOUNT_GROUP_CREATED',
      entity: 'AccountGroup',
      entityId: group.id,
      severity: 'INFO',
      correlationId,
      metadata: { code: group.code, name: group.name, rootType: group.rootType },
    });

    return {
      id: group.id,
      companyId: group.companyId,
      code: group.code,
      name: group.name,
      rootType: group.rootType,
      parentGroupId: group.parentGroupId,
      parentGroupName: group.parentGroup?.name || null,
      isSystem: group.isSystem,
      createdAt: group.createdAt.toISOString(),
    };
  }

  /**
   * Lists all ledgers for a company with optional search, group filter, and active filter
   */
  static async listLedgers(
    companyId: string,
    filters?: { groupId?: string; rootType?: AccountRootType; isActive?: boolean; search?: string }
  ): Promise<AccountLedgerItem[]> {
    await this.ensureDefaultGroups(companyId);
    await this.ensureDefaultCashLedger(companyId).catch((err) => {
      if (process.env.NODE_ENV !== 'test') {
        console.warn('[COA] Failed to ensure default Cash ledger:', err);
      }
      return null;
    });

    const where: {
      companyId: string;
      groupId?: string;
      isActive?: boolean;
      group?: { rootType: AccountRootType };
      OR?: Array<{ name?: { contains: string; mode: 'insensitive' }; code?: { contains: string; mode: 'insensitive' } }>;
    } = {
      companyId,
    };

    if (filters?.groupId) where.groupId = filters.groupId;
    if (filters?.isActive !== undefined) where.isActive = filters.isActive;
    if (filters?.rootType) where.group = { rootType: filters.rootType };

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      where.OR = [
        { name: { contains: term, mode: 'insensitive' } },
        { code: { contains: term, mode: 'insensitive' } },
      ];
    }

    const ledgers = await prisma.accountLedger.findMany({
      where,
      include: {
        group: { select: { name: true, rootType: true } },
      },
      orderBy: [{ group: { rootType: 'asc' } }, { name: 'asc' }],
    });

    // BR-4: Compute openingBalanceLocked indicator for UI clarity
    let hasClosedOrLockedPeriod = false;
    if (typeof (prisma as any).fiscalPeriod?.count === 'function') {
      const closedCount = await (prisma as any).fiscalPeriod.count({
        where: {
          companyId,
          OR: [{ status: { in: ['CLOSED', 'LOCKED'] } }, { isLocked: true }],
        },
      });
      hasClosedOrLockedPeriod = closedCount > 0;
    }

    const postedLedgerIds = new Set<string>();
    if (
      !hasClosedOrLockedPeriod &&
      ledgers.length > 0 &&
      typeof (prisma as any).journalLine?.groupBy === 'function'
    ) {
      const grouped = await (prisma as any).journalLine.groupBy({
        by: ['ledgerId'],
        where: {
          companyId,
          ledgerId: { in: ledgers.map((l) => l.id) },
          journal: {
            companyId,
            status: { in: ['POSTED', 'REVERSED'] },
          },
        },
      });
      for (const row of grouped || []) {
        if (row?.ledgerId) postedLedgerIds.add(row.ledgerId);
      }
    }

    return ledgers.map((l) => {
      const hasPostedActivity = postedLedgerIds.has(l.id);
      const openingBalanceLocked = hasClosedOrLockedPeriod || hasPostedActivity;
      const openingBalanceLockReason = hasClosedOrLockedPeriod
        ? 'Opening balance and currency are locked because this company has a CLOSED or LOCKED fiscal period.'
        : hasPostedActivity
          ? 'Opening balance and currency are locked because this ledger already has posted or reversed journal lines.'
          : null;

      return {
        id: l.id,
        companyId: l.companyId,
        groupId: l.groupId,
        groupName: l.group.name,
        rootType: l.group.rootType,
        code: l.code,
        name: l.name,
        description: l.description,
        currency: l.currency,
        isActive: l.isActive,
        openingBalance: AccountingMath.format(l.openingBalance),
        openingBalanceType: l.openingBalanceType,
        employeeId: l.employeeId,
        paymentClassification: ((l as any).paymentClassification ?? null) as PaymentLedgerClassification | null,
        openingBalanceLocked,
        openingBalanceLockReason,
        createdAt: l.createdAt.toISOString(),
      };
    });
  }

  /**
   * Validates optional explicit PaymentLedgerClassification against the ledger's AccountRootType.
   */
  static validatePaymentClassification(
    rootType: AccountRootType,
    rawClassification: unknown
  ): PaymentLedgerClassification | null {
    if (
      rawClassification === undefined ||
      rawClassification === null ||
      String(rawClassification).trim() === ''
    ) {
      return null;
    }

    const normalized = String(rawClassification).trim().toUpperCase();
    if (!isValidPaymentLedgerClassification(normalized)) {
      const err = new Error(
        `Invalid payment classification "${String(rawClassification)}".`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!isClassificationCompatibleWithRootType(normalized, rootType)) {
      const meta = PAYMENT_LEDGER_CLASSIFICATION_MAP[normalized];
      const err = new Error(
        `Payment classification "${meta.label}" is only permitted for ${meta.allowedRootTypes.join('/')} ledgers (selected group is ${rootType}).`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    return normalized;
  }

  /**
   * Derives default account nature from the Account Group and rejects any client-submitted mismatch.
   */
  static resolveAndValidateLedgerNature(
    group: { code?: string | null; name: string; rootType: AccountRootType },
    submittedNature?: unknown
  ): BalanceType {
    const derivedNature = getDefaultAccountNature(group);

    if (
      submittedNature !== undefined &&
      submittedNature !== null &&
      String(submittedNature).trim() !== ''
    ) {
      const normalizedSubmitted = String(submittedNature).trim().toUpperCase();
      if (normalizedSubmitted !== 'DEBIT' && normalizedSubmitted !== 'CREDIT') {
        const err = new Error(
          `Invalid account nature "${String(submittedNature)}". Account nature for "${group.name}" is automatically derived as ${derivedNature}.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (normalizedSubmitted !== derivedNature) {
        const err = new Error(
          `Account nature "${normalizedSubmitted}" is not allowed for account group "${group.name}" (${group.rootType}). Default nature must be ${derivedNature}.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    return derivedNature;
  }

  /**
   * Queries all AccountGroups and existing ledger codes for a company safely
   */
  private static async getCompanyCodeContext(
    companyId: string,
    fallbackGroup: AccountGroupCodeRef
  ): Promise<{ allGroups: AccountGroupCodeRef[]; existingLedgerCodes: string[] }> {
    const rawGroups =
      typeof prisma.accountGroup?.findMany === 'function'
        ? await prisma.accountGroup.findMany({
            where: { companyId },
            select: { id: true, code: true, name: true, rootType: true, parentGroupId: true },
          })
        : null;
    const allGroups: AccountGroupCodeRef[] =
      Array.isArray(rawGroups) && rawGroups.length > 0 ? rawGroups : [fallbackGroup];

    const rawLedgers =
      typeof prisma.accountLedger?.findMany === 'function'
        ? await prisma.accountLedger.findMany({
            where: { companyId, code: { not: null } },
            select: { code: true },
          })
        : null;
    const existingLedgerCodes: string[] = Array.isArray(rawLedgers)
      ? rawLedgers
          .map((l) => l.code)
          .filter((c): c is string => Boolean(c && c.trim()))
      : [];

    return { allGroups, existingLedgerCodes };
  }

  /**
   * Suggests the next available ledger code for the given Account Group
   */
  static async suggestNextCode(
    companyId: string,
    groupId: string
  ): Promise<SuggestedLedgerCodeResponse> {
    if (!groupId || !groupId.trim()) {
      const err = new Error('Account group is required to suggest a ledger code.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    await this.ensureDefaultGroups(companyId);

    const group = await prisma.accountGroup.findUnique({
      where: { id: groupId },
    });

    if (!group || group.companyId !== companyId) {
      const err = new Error('Target account group not found in this company.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const { allGroups, existingLedgerCodes } = await this.getCompanyCodeContext(companyId, group);
    const suggestedCode = suggestNextLedgerCode({
      targetGroup: group,
      allGroups,
      existingLedgerCodes,
    });
    const allowedRangeLabel = getAllowedCodeRangeLabel(group, allGroups);

    return {
      groupId: group.id,
      groupCode: group.code || getDefaultRootCodeForType(group.rootType),
      groupName: group.name,
      suggestedCode,
      allowedRangeLabel,
    };
  }

  /**
   * Creates a new individual general ledger under an authorized AccountGroup
   * Supports unlimited practical ledgers per group, auto-suggested codes, manual code validation,
   * and concurrency-safe unique code allocation.
   */
  static async createLedger(
    actor: AuthUser,
    input: CreateAccountLedgerRequest,
    correlationId?: string
  ): Promise<AccountLedgerItem> {
    const name = input.name.trim();
    const rawCode = input.code ? input.code.trim() : '';
    const isAutoCode = !rawCode || input.codeSource === 'AUTO';

    if (!name) {
      const err = new Error('Ledger name is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.groupId || !String(input.groupId).trim()) {
      const err = new Error('Account group is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Verify parent group exists and belongs to actor's company
    const group = await prisma.accountGroup.findUnique({
      where: { id: input.groupId },
    });

    if (!group || group.companyId !== actor.companyId) {
      const err = new Error('Target account group not found in this company.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const openingBalance = AccountingMath.from(input.openingBalance || '0');
    const openingBalanceType = this.resolveAndValidateLedgerNature(group, input.openingBalanceType);
    const paymentClassification = this.validatePaymentClassification(
      group.rootType,
      input.paymentClassification
    );

    await this.assertPaymentClassificationGuardrails({
      companyId: actor.companyId,
      ledgerName: name,
      targetRootType: group.rootType,
      nextClassification: paymentClassification,
    });

    // AUDIT-2: Employee subledgers must be created and linked atomically via
    // EmployeeService.linkEmployeeLedger (POST /api/employees/:id/ledger) so tenant ownership,
    // 1-to-1 Employee.ledgerId <-> AccountLedger.employeeId consistency, and LIABILITY invariants hold.
    if (
      input.employeeId !== undefined &&
      input.employeeId !== null &&
      String(input.employeeId).trim() !== ''
    ) {
      const err = new Error(
        'Employee subledgers cannot be linked directly during general ledger creation. Create the ledger without employeeId or use POST /api/employees/:id/ledger to atomically link an Employee Payable ledger.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'DIRECT_EMPLOYEE_LEDGER_LINK_FORBIDDEN';
      throw err;
    }

    const currency =
      input.currency?.trim().toUpperCase() ||
      (await CompanyService.getBaseCurrency(actor.companyId));

    return withCompanyLedgerLock(actor.companyId, async () => {
      const MAX_AUTO_ATTEMPTS = isAutoCode ? 8 : 1;

      for (let attempt = 1; attempt <= MAX_AUTO_ATTEMPTS; attempt += 1) {
        const { allGroups, existingLedgerCodes } = await this.getCompanyCodeContext(
          actor.companyId,
          group
        );

        let resolvedCode: string;
        if (isAutoCode) {
          if (attempt === 1 && rawCode) {
            const validation = validateLedgerCodeForGroup({
              code: rawCode,
              targetGroup: group,
              allGroups,
            });
            if (!validation.valid) {
              const err = new Error(validation.error || 'Invalid ledger code for selected Account Group.');
              (err as { statusCode?: number }).statusCode = 400;
              throw err;
            }
            const usedSet = new Set(existingLedgerCodes.map((c) => c.toUpperCase()));
            resolvedCode = usedSet.has(validation.normalizedCode.toUpperCase())
              ? suggestNextLedgerCode({
                  targetGroup: group,
                  allGroups,
                  existingLedgerCodes,
                })
              : validation.normalizedCode;
          } else {
            resolvedCode = suggestNextLedgerCode({
              targetGroup: group,
              allGroups,
              existingLedgerCodes,
            });
          }
        } else {
          const validation = validateLedgerCodeForGroup({
            code: rawCode,
            targetGroup: group,
            allGroups,
          });
          if (!validation.valid) {
            const err = new Error(validation.error || 'Invalid ledger code for selected Account Group.');
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }
          resolvedCode = validation.normalizedCode;
        }

        // Pre-check duplicate name or code within company
        const existing = await prisma.accountLedger.findFirst({
          where: {
            companyId: actor.companyId,
            OR: [{ name }, { code: resolvedCode }],
          },
        });

        if (existing) {
          const existingCodeMatches =
            existing.code && existing.code.toUpperCase() === resolvedCode.toUpperCase();
          if (existingCodeMatches && isAutoCode && attempt < MAX_AUTO_ATTEMPTS && existing.name !== name) {
            continue;
          }
          if (existing.name === name) {
            const err = new Error(`A ledger with name "${name}" already exists in this company.`);
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }
          const err = new Error(
            `Ledger code "${resolvedCode}" already exists in this company. Please choose another code.`
          );
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        try {
          const ledger = await prisma.accountLedger.create({
            data: {
              companyId: actor.companyId,
              groupId: input.groupId,
              code: resolvedCode,
              name,
              description: input.description?.trim() || null,
              currency,
              openingBalance: openingBalance.toString(),
              openingBalanceType,
              employeeId: null,
              ...(paymentClassification !== null ? { paymentClassification } : {}),
              isActive: true,
            },
            include: { group: { select: { name: true, rootType: true } } },
          });

          await AuditService.log({
            companyId: actor.companyId,
            userId: actor.id,
            action: 'ACCOUNT_LEDGER_CREATED',
            entity: 'AccountLedger',
            entityId: ledger.id,
            severity: 'INFO',
            correlationId,
            metadata: {
              name: ledger.name,
              code: ledger.code,
              group: ledger.group.name,
              openingBalance: ledger.openingBalance.toString(),
              openingBalanceType: ledger.openingBalanceType,
              paymentClassification: (ledger as any).paymentClassification ?? null,
            },
          });

          return {
            id: ledger.id,
            companyId: ledger.companyId,
            groupId: ledger.groupId,
            groupName: ledger.group.name,
            rootType: ledger.group.rootType,
            code: ledger.code,
            name: ledger.name,
            description: ledger.description,
            currency: ledger.currency,
            isActive: ledger.isActive,
            openingBalance: AccountingMath.format(ledger.openingBalance),
            openingBalanceType: ledger.openingBalanceType,
            employeeId: ledger.employeeId,
            paymentClassification: ((ledger as any).paymentClassification ?? null) as PaymentLedgerClassification | null,
            createdAt: ledger.createdAt.toISOString(),
          };
        } catch (err) {
          if (isPrismaUniqueConstraintError(err)) {
            const target = getUniqueConstraintTarget(err);
            const isNameConflict = target.includes('name') && !target.includes('code');
            const isEmployeeConflict = target.includes('employeeid') || target.includes('employee_id');

            if (isEmployeeConflict) {
              const conflictErr = new Error('This employee is already linked to another accounting ledger.');
              (conflictErr as { statusCode?: number }).statusCode = 409;
              throw conflictErr;
            }

            if (isNameConflict) {
              const conflictErr = new Error(`A ledger with name "${name}" already exists in this company.`);
              (conflictErr as { statusCode?: number }).statusCode = 409;
              throw conflictErr;
            }

            if (isAutoCode && attempt < MAX_AUTO_ATTEMPTS) {
              // Verify name wasn't the colliding column when mock omits meta.target
              const nameExists = await prisma.accountLedger.findFirst({
                where: { companyId: actor.companyId, name },
              });
              if (nameExists) {
                const conflictErr = new Error(`A ledger with name "${name}" already exists in this company.`);
                (conflictErr as { statusCode?: number }).statusCode = 409;
                throw conflictErr;
              }
              continue;
            }

            const conflictErr = new Error(
              `Ledger code "${resolvedCode}" or name "${name}" already exists in this company.`
            );
            (conflictErr as { statusCode?: number }).statusCode = 409;
            throw conflictErr;
          }
          throw err;
        }
      }

      const exhaustErr = new Error(
        'Unable to allocate a unique ledger code due to concurrent ledger creation. Please try again.'
      );
      (exhaustErr as { statusCode?: number }).statusCode = 409;
      throw exhaustErr;
    });
  }

  /**
   * Executes an AccountLedger mutation inside a retry-safe database transaction when `$transaction`
   * is available (all real Prisma clients), preserving compatibility with lightweight unit-test mocks
   * that omit `$transaction`.
   */
  private static async runInLedgerMutationTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    if (typeof (prisma as any).$transaction === 'function') {
      return runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => fn(tx))
      );
    }
    if (process.env.NODE_ENV === 'test') {
      return fn(prisma);
    }
    const err = new Error('Transactional database client is unavailable for AccountLedger mutation.');
    (err as { statusCode?: number }).statusCode = 500;
    throw err;
  }

  /**
   * Updates an existing ledger atomically under an AccountLedger FOR UPDATE row lock (Defect 3C).
   */
  static async updateLedger(
    actor: AuthUser,
    ledgerId: string,
    input: UpdateAccountLedgerRequest,
    correlationId?: string
  ): Promise<AccountLedgerItem> {
    const updated = await this.runInLedgerMutationTx(async (tx: any) => {
      await lockAccountingRowForUpdate(tx, 'AccountLedger', actor.companyId, ledgerId);

      const ledgerClient =
        typeof tx.accountLedger?.findUnique === 'function' ? tx.accountLedger : prisma.accountLedger;
      const groupClient =
        typeof tx.accountGroup?.findUnique === 'function' ? tx.accountGroup : prisma.accountGroup;
      const journalLineClient =
        typeof tx.journalLine?.count === 'function' ? tx.journalLine : prisma.journalLine;

      const ledger = await ledgerClient.findUnique({
        where: { id: ledgerId },
        include: { group: true },
      });

      if (!ledger || ledger.companyId !== actor.companyId) {
        const err = new Error('Ledger not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      const updates: {
        name?: string;
        code?: string | null;
        description?: string | null;
        currency?: string;
        groupId?: string;
        openingBalance?: string;
        openingBalanceType?: BalanceType;
        paymentClassification?: PaymentLedgerClassification | null;
      } = {};

      if (input.name !== undefined) {
        const trimmedName = input.name.trim();
        if (!trimmedName) {
          const err = new Error('Ledger name cannot be empty.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        const findFirstLedger =
          typeof tx.accountLedger?.findFirst === 'function'
            ? tx.accountLedger.findFirst.bind(tx.accountLedger)
            : typeof prisma.accountLedger?.findFirst === 'function'
              ? prisma.accountLedger.findFirst.bind(prisma.accountLedger)
              : null;
        if (trimmedName !== ledger.name && findFirstLedger) {
          const duplicateName = await findFirstLedger({
            where: {
              companyId: actor.companyId,
              name: trimmedName,
              id: { not: ledgerId },
            },
          });
          if (duplicateName) {
            const err = new Error(`A ledger with name "${trimmedName}" already exists in this company.`);
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }
        }
        updates.name = trimmedName;
      }
      if (input.description !== undefined) updates.description = input.description?.trim() || null;

      // BR-4: Detect actual changes to openingBalance or currency and enforce lock rules
      const normalizedNewCurrency =
        typeof input.currency === 'string' && input.currency.trim()
          ? input.currency.trim().toUpperCase()
          : undefined;
      const currencyChanged = Boolean(
        normalizedNewCurrency &&
          normalizedNewCurrency !== (ledger.currency || '').trim().toUpperCase()
      );
      const openingBalanceChanged =
        input.openingBalance !== undefined &&
        !AccountingMath.equals(
          AccountingMath.from(input.openingBalance),
          AccountingMath.from(ledger.openingBalance)
        );
      const openingBalanceTypeChanged =
        input.openingBalanceType !== undefined &&
        input.openingBalanceType !== ledger.openingBalanceType;

      if (currencyChanged || openingBalanceChanged || openingBalanceTypeChanged) {
        const fiscalPeriodClient =
          typeof tx.fiscalPeriod?.count === 'function'
            ? tx.fiscalPeriod
            : (prisma as any).fiscalPeriod;

        let postedLineCount = 0;
        if (typeof journalLineClient?.count === 'function') {
          postedLineCount = await journalLineClient.count({
            where: {
              ledgerId,
              companyId: actor.companyId,
              journal: {
                companyId: actor.companyId,
                status: { in: ['POSTED', 'REVERSED'] },
              },
            },
          });
        }

        let closedOrLockedPeriodCount = 0;
        if (typeof fiscalPeriodClient?.count === 'function') {
          closedOrLockedPeriodCount = await fiscalPeriodClient.count({
            where: {
              companyId: actor.companyId,
              OR: [{ status: { in: ['CLOSED', 'LOCKED'] } }, { isLocked: true }],
            },
          });
        }

        if (postedLineCount > 0 || closedOrLockedPeriodCount > 0) {
          const reasonParts: string[] = [];
          if (postedLineCount > 0) {
            reasonParts.push(`${postedLineCount} posted/reversed journal line(s) exist on this ledger`);
          }
          if (closedOrLockedPeriodCount > 0) {
            reasonParts.push(
              `${closedOrLockedPeriodCount} CLOSED or LOCKED fiscal period(s) exist for this company`
            );
          }
          const err = new Error(
            `Cannot modify opening balance or currency for ledger "${ledger.name}" because ${reasonParts.join(' and ')}. Name, description, code, and payment classification remain editable.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code =
            'LEDGER_OPENING_BALANCE_OR_CURRENCY_LOCKED';
          throw err;
        }
      }

      if (normalizedNewCurrency) updates.currency = normalizedNewCurrency;
      if (input.openingBalance !== undefined) {
        updates.openingBalance = AccountingMath.from(input.openingBalance).toString();
      }

      let targetGroup = ledger.group;
      const groupChanged = Boolean(input.groupId && input.groupId !== ledger.groupId);
      if (groupChanged && input.groupId) {
        const foundGroup = await groupClient.findUnique({
          where: { id: input.groupId },
        });
        if (!foundGroup || foundGroup.companyId !== actor.companyId) {
          const err = new Error('Target group not found.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        targetGroup = foundGroup;
        updates.groupId = input.groupId;
      }

      // Validate explicitly provided ledger code change without silently renumbering existing ledgers
      if (input.code !== undefined) {
        const trimmedCode = input.code ? input.code.trim() : '';
        if (!trimmedCode) {
          if (ledger.code) {
            const err = new Error('Existing ledger code cannot be cleared.');
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }
        } else if (trimmedCode !== ledger.code) {
          const { allGroups } = await this.getCompanyCodeContext(actor.companyId, targetGroup);
          const validation = validateLedgerCodeForGroup({
            code: trimmedCode,
            targetGroup,
            allGroups,
          });
          if (!validation.valid) {
            const err = new Error(validation.error || 'Invalid ledger code for selected Account Group.');
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }
          const findFirstLedger =
            typeof tx.accountLedger?.findFirst === 'function'
              ? tx.accountLedger.findFirst.bind(tx.accountLedger)
              : typeof prisma.accountLedger?.findFirst === 'function'
                ? prisma.accountLedger.findFirst.bind(prisma.accountLedger)
                : null;
          if (findFirstLedger) {
            const duplicateCode = await findFirstLedger({
              where: {
                companyId: actor.companyId,
                code: validation.normalizedCode,
                id: { not: ledgerId },
              },
            });
            if (duplicateCode) {
              const err = new Error(
                `Ledger code "${validation.normalizedCode}" already exists in this company.`
              );
              (err as { statusCode?: number }).statusCode = 409;
              throw err;
            }
          }
          updates.code = validation.normalizedCode;
        }
      }

      // Validate any client-submitted nature against the effective Account Group default
      const derivedNature = this.resolveAndValidateLedgerNature(targetGroup, input.openingBalanceType);

      // Only update openingBalanceType when Account Group changes, and never disrupt existing transactions
      if (groupChanged) {
        if (
          derivedNature !== ledger.openingBalanceType &&
          typeof journalLineClient?.count === 'function'
        ) {
          const existingTxCount = await journalLineClient.count({
            where: { ledgerId },
          });
          if (existingTxCount > 0) {
            const err = new Error(
              `Cannot move ledger "${ledger.name}" to account group "${targetGroup.name}" because it has ${existingTxCount} existing accounting transaction(s) and changing nature from ${ledger.openingBalanceType} to ${derivedNature} would alter historical financial records.`
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }
        }
        updates.openingBalanceType = derivedNature;
      }

      // Validate paymentClassification when explicitly provided or when Account Group rootType changes
      const currentClassification =
        ((ledger as any).paymentClassification as PaymentLedgerClassification | null | undefined) ?? null;
      const effectiveClassification =
        input.paymentClassification !== undefined
          ? this.validatePaymentClassification(targetGroup.rootType, input.paymentClassification)
          : currentClassification;

      if (input.paymentClassification !== undefined) {
        updates.paymentClassification = effectiveClassification;
      } else if (groupChanged && effectiveClassification) {
        if (!isClassificationCompatibleWithRootType(effectiveClassification, targetGroup.rootType)) {
          const meta = PAYMENT_LEDGER_CLASSIFICATION_MAP[effectiveClassification];
          const err = new Error(
            `Cannot move ledger "${ledger.name}" to group "${targetGroup.name}" (${targetGroup.rootType}) while payment classification is "${meta.label}". Update or clear the payment classification first.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
      }

      const classificationChanged =
        input.paymentClassification !== undefined && effectiveClassification !== currentClassification;
      const rootTypeChanged = groupChanged && targetGroup.rootType !== ledger.group.rootType;
      const effectiveName = updates.name ?? ledger.name;

      // Build unified query client that prefers tx delegates when present and falls back to prisma
      // for legacy partial unit-test mocks
      const guardrailClient = {
        companySetting:
          typeof tx.companySetting?.findUnique === 'function'
            ? tx.companySetting
            : (prisma as any).companySetting,
        companyBankAccount:
          typeof tx.companyBankAccount?.findFirst === 'function'
            ? tx.companyBankAccount
            : (prisma as any).companyBankAccount,
        customer:
          typeof tx.customer?.findFirst === 'function' ? tx.customer : (prisma as any).customer,
        employee:
          typeof tx.employee?.findFirst === 'function' ? tx.employee : (prisma as any).employee,
        paymentVoucher:
          typeof tx.paymentVoucher?.count === 'function'
            ? tx.paymentVoucher
            : (prisma as any).paymentVoucher,
        journalLine:
          typeof tx.journalLine?.findFirst === 'function' ||
          typeof tx.journalLine?.findMany === 'function'
            ? tx.journalLine
            : (prisma as any).journalLine,
        payslip:
          typeof tx.payslip?.findMany === 'function' ? tx.payslip : (prisma as any).payslip,
      };

      // AUDIT-MED-2A: Independently protect bank-mapped and Customer AR-mapped ledgers from
      // moving out of the ASSET rootType, even when paymentClassification is null.
      if (rootTypeChanged && targetGroup.rootType !== 'ASSET') {
        if (typeof guardrailClient.companyBankAccount?.findFirst === 'function') {
          const mappedBank = await guardrailClient.companyBankAccount.findFirst({
            where: { companyId: actor.companyId, ledgerId },
            select: { id: true, bankName: true },
          });
          if (mappedBank) {
            const err = new Error(
              `Cannot move ledger "${ledger.name}" to group "${targetGroup.name}" (${targetGroup.rootType}) because it is mapped to Company Bank/Cash account "${mappedBank.bankName}". Unmap the bank account first.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'BANK_LEDGER_ROOT_TYPE_LOCKED';
            throw err;
          }
        }

        if (typeof guardrailClient.customer?.findFirst === 'function') {
          const mappedCustomer = await guardrailClient.customer.findFirst({
            where: { companyId: actor.companyId, receivableLedgerId: ledgerId },
            select: { id: true, name: true },
          });
          if (mappedCustomer) {
            const err = new Error(
              `Cannot move ledger "${ledger.name}" to group "${targetGroup.name}" (${targetGroup.rootType}) because it is linked as Customer Receivable ledger for "${mappedCustomer.name}".`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'CUSTOMER_AR_ROOT_TYPE_LOCKED';
            throw err;
          }
        }
      }

      // AUDIT-2: Independently protect employee-linked subledgers under AccountLedger FOR UPDATE:
      // 1. Block moving out of LIABILITY rootType (EMPLOYEE_LEDGER_ROOT_TYPE_LOCKED).
      // 2. Block incompatible paymentClassification reclassifications such as SUPPLIER_PAYABLE,
      //    PURCHASE_PAYABLE, OTHER_PAYABLE, or clearing EMPLOYEE_PAYABLE while linked
      //    (EMPLOYEE_LEDGER_CLASSIFICATION_LOCKED).
      // Checks both AccountLedger.employeeId and tenant-scoped Employee.ledgerId.
      const ledgerEmployeeId = (ledger as any).employeeId as string | null | undefined;
      const shouldCheckEmployeeLink =
        (rootTypeChanged && targetGroup.rootType !== 'LIABILITY') ||
        input.paymentClassification !== undefined ||
        (effectiveClassification !== null && effectiveClassification !== 'EMPLOYEE_PAYABLE');

      if (shouldCheckEmployeeLink) {
        let isEmployeeLinked = Boolean(ledgerEmployeeId);
        let linkedEmployeeLabel: string | null = null;

        if (typeof guardrailClient.employee?.findFirst === 'function') {
          const mappedEmployee = await guardrailClient.employee.findFirst({
            where: {
              companyId: actor.companyId,
              OR: [
                { ledgerId },
                ...(ledgerEmployeeId ? [{ id: ledgerEmployeeId }] : []),
              ],
            },
            select: { id: true, fullName: true, employeeCode: true },
          });
          if (mappedEmployee) {
            isEmployeeLinked = true;
            linkedEmployeeLabel = mappedEmployee.employeeCode
              ? `${mappedEmployee.fullName} (${mappedEmployee.employeeCode})`
              : mappedEmployee.fullName;
          }
        }

        if (isEmployeeLinked) {
          const employeeRef = linkedEmployeeLabel
            ? `employee "${linkedEmployeeLabel}"`
            : 'an employee subledger';

          if (rootTypeChanged && targetGroup.rootType !== 'LIABILITY') {
            const err = new Error(
              `Cannot move ledger "${ledger.name}" to group "${targetGroup.name}" (${targetGroup.rootType}) because it is linked to ${employeeRef}. Employee subledgers must remain under a LIABILITY account group.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_ROOT_TYPE_LOCKED';
            throw err;
          }

          if (effectiveClassification !== 'EMPLOYEE_PAYABLE') {
            const err = new Error(
              `Cannot assign payment classification "${effectiveClassification ?? 'NONE'}" to ledger "${ledger.name}" because it is linked to ${employeeRef}. Employee subledgers must retain EMPLOYEE_PAYABLE classification.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code =
              'EMPLOYEE_LEDGER_CLASSIFICATION_LOCKED';
            throw err;
          }
        }
      }

      await this.assertPaymentClassificationGuardrails({
        companyId: actor.companyId,
        ledgerId,
        ledgerName: effectiveName,
        targetRootType: targetGroup.rootType,
        nextClassification: effectiveClassification,
        checkPendingVouchers: classificationChanged || rootTypeChanged,
        txClient: guardrailClient,
      });

      const updateFn =
        typeof tx.accountLedger?.update === 'function'
          ? tx.accountLedger.update.bind(tx.accountLedger)
          : prisma.accountLedger.update.bind(prisma.accountLedger);

      const saved = await updateFn({
        where: { id: ledgerId },
        data: updates,
        include: { group: { select: { name: true, rootType: true } } },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.id,
          action: 'ACCOUNT_LEDGER_UPDATED',
          entity: 'AccountLedger',
          entityId: ledgerId,
          severity: 'INFO',
          correlationId,
          metadata: {
            name: saved.name,
            code: saved.code,
            paymentClassification: (saved as any).paymentClassification ?? null,
          },
        },
        tx
      );

      return saved;
    });

    return {
      id: updated.id,
      companyId: updated.companyId,
      groupId: updated.groupId,
      groupName: updated.group.name,
      rootType: updated.group.rootType,
      code: updated.code,
      name: updated.name,
      description: updated.description,
      currency: updated.currency,
      isActive: updated.isActive,
      openingBalance: AccountingMath.format(updated.openingBalance),
      openingBalanceType: updated.openingBalanceType,
      employeeId: updated.employeeId,
      paymentClassification: ((updated as any).paymentClassification ?? null) as PaymentLedgerClassification | null,
      createdAt: updated.createdAt.toISOString(),
    };
  }

  /**
   * Toggles ledger active/inactive status under an AccountLedger FOR UPDATE lock (Defect 3C).
   * Deactivation is blocked while unposted DRAFT/APPROVED Payment Vouchers reference the ledger
   * via paidToLedgerId, advanceLedgerId, or paymentFromLedgerId.
   */
  static async toggleLedgerStatus(
    actor: AuthUser,
    ledgerId: string,
    isActive: boolean,
    correlationId?: string
  ): Promise<void> {
    await this.runInLedgerMutationTx(async (tx: any) => {
      await lockAccountingRowForUpdate(tx, 'AccountLedger', actor.companyId, ledgerId);

      const ledgerClient =
        typeof tx.accountLedger?.findUnique === 'function' ? tx.accountLedger : prisma.accountLedger;

      const ledger = await ledgerClient.findUnique({
        where: { id: ledgerId },
      });

      if (!ledger || ledger.companyId !== actor.companyId) {
        const err = new Error('Ledger not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (!isActive) {
        const pvClient = {
          paymentVoucher:
            typeof tx.paymentVoucher?.count === 'function'
              ? tx.paymentVoucher
              : (prisma as any).paymentVoucher,
        };
        await this.assertNoPendingPaymentVouchersForLedger(
          actor.companyId,
          ledgerId,
          ledger.name,
          'deactivate ledger',
          pvClient
        );

        // AUDIT-MED-2B: Block deactivating any ledger mapped to an active Company Bank/Cash account
        const bankClient =
          typeof tx.companyBankAccount?.findFirst === 'function'
            ? tx.companyBankAccount
            : (prisma as any).companyBankAccount;
        if (typeof bankClient?.findFirst === 'function') {
          const activeMappedBank = await bankClient.findFirst({
            where: {
              companyId: actor.companyId,
              ledgerId,
              isActive: true,
            },
            select: { id: true, bankName: true },
          });
          if (activeMappedBank) {
            const err = new Error(
              `Cannot deactivate ledger "${ledger.name}" while it is mapped to active Company Bank/Cash account "${activeMappedBank.bankName}". Unmap or deactivate the bank account first.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'BANK_LEDGER_IN_USE';
            throw err;
          }
        }

        // AUDIT-2B: Block deactivating any ledger linked to an active Employee (checks both
        // AccountLedger.employeeId and tenant-scoped legacy Employee.ledgerId references under lock).
        const ledgerEmployeeId = (ledger as any).employeeId as string | null | undefined;
        const employeeClient =
          typeof tx.employee?.findFirst === 'function'
            ? tx.employee
            : (prisma as any).employee;
        if (typeof employeeClient?.findFirst === 'function') {
          const activeLinkedEmployee = await employeeClient.findFirst({
            where: {
              companyId: actor.companyId,
              status: 'ACTIVE',
              OR: [
                { ledgerId },
                ...(ledgerEmployeeId ? [{ id: ledgerEmployeeId }] : []),
              ],
            },
            select: { id: true, fullName: true, employeeCode: true },
          });
          if (activeLinkedEmployee) {
            const empLabel = activeLinkedEmployee.employeeCode
              ? `${activeLinkedEmployee.fullName} (${activeLinkedEmployee.employeeCode})`
              : activeLinkedEmployee.fullName;
            const err = new Error(
              `Cannot deactivate ledger "${ledger.name}" while it is linked to active employee "${empLabel}". Deactivate or unlink the employee first.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_IN_USE';
            throw err;
          }
        } else if (ledgerEmployeeId) {
          const err = new Error(
            `Cannot deactivate ledger "${ledger.name}" while it is linked to an employee subledger.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'EMPLOYEE_LEDGER_IN_USE';
          throw err;
        }

        // M-1: Block deactivating an advance ledger referenced by active EmployeeAdvanceAllocation rows.
        // Safe lock order: AccountLedger FOR UPDATE is held here; EmployeeAdvanceAllocationService
        // acquires AccountLedger FOR SHARE last, so no lock cycle is possible.
        const allocationClient =
          typeof tx.employeeAdvanceAllocation?.findFirst === 'function'
            ? tx.employeeAdvanceAllocation
            : (prisma as any).employeeAdvanceAllocation;
        if (typeof allocationClient?.findFirst === 'function') {
          const activeAllocation = await allocationClient.findFirst({
            where: {
              companyId: actor.companyId,
              advanceLedgerId: ledgerId,
              status: {
                in: ['DRAFT', 'APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED'],
              },
            },
            select: {
              id: true,
              status: true,
            },
          });
          if (activeAllocation) {
            const err = new Error(
              `Cannot deactivate ledger "${ledger.name}" while active employee advance allocations (${activeAllocation.status}) reference it. Release, void, or resolve those allocations first.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'ADVANCE_LEDGER_IN_USE';
            throw err;
          }
        }
      }

      const updateFn =
        typeof tx.accountLedger?.update === 'function'
          ? tx.accountLedger.update.bind(tx.accountLedger)
          : prisma.accountLedger.update.bind(prisma.accountLedger);

      await updateFn({
        where: { id: ledgerId },
        data: { isActive },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.id,
          action: isActive ? 'ACCOUNT_LEDGER_ACTIVATED' : 'ACCOUNT_LEDGER_DEACTIVATED',
          entity: 'AccountLedger',
          entityId: ledgerId,
          severity: 'WARN',
          correlationId,
          metadata: { name: ledger.name, status: isActive ? 'ACTIVE' : 'INACTIVE' },
        },
        tx
      );
    });
  }

  /**
   * Ensures no DRAFT or APPROVED Payment Vouchers reference the target ledger
   * via `paidToLedgerId`, `advanceLedgerId`, `paymentFromLedgerId`, OR any
   * child `PaymentVoucherLine` (`ledgerId` / `advanceLedgerId`) (Defect 3C & Phase 5B).
   */
  public static async assertNoPendingPaymentVouchersForLedger(
    companyId: string,
    ledgerId: string,
    ledgerName: string,
    actionDescription = 'change payment classification or account group root type for ledger',
    txClient: any = prisma
  ): Promise<void> {
    if (!ledgerId || typeof txClient?.paymentVoucher?.count !== 'function') {
      return;
    }

    const pendingCount = await txClient.paymentVoucher.count({
      where: {
        companyId,
        status: { in: ['DRAFT', 'APPROVED'] },
        OR: [
          { paidToLedgerId: ledgerId },
          { advanceLedgerId: ledgerId },
          { paymentFromLedgerId: ledgerId },
          {
            lines: {
              some: {
                OR: [{ ledgerId }, { advanceLedgerId: ledgerId }],
              },
            },
          },
        ],
      },
    });

    if (pendingCount > 0) {
      const err = new Error(
        `Cannot ${actionDescription} "${ledgerName}" while ${pendingCount} DRAFT/APPROVED Payment Voucher(s) reference it. Post, return to draft, or cancel those vouchers first.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code =
        'LEDGER_IN_USE_BY_PENDING_PAYMENT_VOUCHERS';
      throw err;
    }
  }

  /**
   * Guards Payment Voucher classification integrity (Finding 1 & Defect 3C):
   * - Rejects assigning Payment Voucher classifications to Payroll Salary Expense
   *   (configured, historically posted via Payroll journals, or auto-discovery candidate),
   *   CompanyBankAccount GL, or Customer Receivable control ledgers.
   * - Allows legitimate vendor/software/service operating expenses (e.g. Payroll Software Subscription).
   * - Rejects mutating paymentClassification or rootType while unposted (DRAFT / APPROVED)
   *   Payment Vouchers reference the ledger via paidToLedgerId, advanceLedgerId, or paymentFromLedgerId.
   */
  private static async assertPaymentClassificationGuardrails(params: {
    companyId: string;
    ledgerId?: string;
    ledgerName: string;
    targetRootType: AccountRootType;
    nextClassification: PaymentLedgerClassification | null;
    checkPendingVouchers?: boolean;
    txClient?: any;
  }): Promise<void> {
    const {
      companyId,
      ledgerId,
      ledgerName,
      targetRootType,
      nextClassification,
      checkPendingVouchers,
      txClient = prisma,
    } = params;

    if (nextClassification !== null) {
      const payrollGuard = await checkLedgerProtectedAsPayrollExpense({
        companyId,
        ledgerId,
        ledgerName,
        rootType: targetRootType,
        txClient,
      });
      if (payrollGuard.protected) {
        const err = new Error(
          payrollGuard.reason ||
            `Cannot assign payment classification "${nextClassification}" to Payroll Salary Expense ledger "${ledgerName}".`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'PAYROLL_EXPENSE_LEDGER_PROTECTED';
        throw err;
      }

      if (ledgerId) {
        if (typeof txClient?.companyBankAccount?.findFirst === 'function') {
          const mappedBank = await txClient.companyBankAccount.findFirst({
            where: { companyId, ledgerId },
            select: { id: true, bankName: true },
          });
          if (mappedBank) {
            const err = new Error(
              `Cannot assign payment classification "${nextClassification}" to ledger "${ledgerName}" because it is mapped to Company Bank/Cash account "${mappedBank.bankName}". Use Contra Voucher for internal Cash/Bank transfers.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code =
              'BANK_LEDGER_CLASSIFICATION_FORBIDDEN';
            throw err;
          }
        }

        if (typeof txClient?.customer?.findFirst === 'function') {
          const mappedCustomer = await txClient.customer.findFirst({
            where: { companyId, receivableLedgerId: ledgerId },
            select: { id: true, name: true },
          });
          if (mappedCustomer) {
            const err = new Error(
              `Cannot assign payment classification "${nextClassification}" to Customer Receivable ledger "${ledgerName}" (linked to customer "${mappedCustomer.name}").`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code =
              'CUSTOMER_AR_CLASSIFICATION_FORBIDDEN';
            throw err;
          }
        }

        const defaultCashLedgerId = await this.getDefaultCashLedgerId(companyId, txClient).catch(
          () => null
        );
        if (defaultCashLedgerId && defaultCashLedgerId === ledgerId) {
          const err = new Error(
            `Cannot assign payment classification "${nextClassification}" to the company Default Cash Ledger "${ledgerName}". Cash ledgers must remain standard Cash ASSET accounts.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code =
            'DEFAULT_CASH_LEDGER_CLASSIFICATION_FORBIDDEN';
          throw err;
        }
      }
    }

    if (ledgerId && checkPendingVouchers) {
      await this.assertNoPendingPaymentVouchersForLedger(
        companyId,
        ledgerId,
        ledgerName,
        'change payment classification or account group root type for ledger',
        txClient
      );
    }
  }
}
