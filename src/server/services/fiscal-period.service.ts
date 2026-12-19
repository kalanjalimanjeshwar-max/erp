import { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import {
  AuthUser,
  CloseFiscalPeriodRequest,
  CreateFiscalPeriodRequest,
  FiscalPeriodBlockerSummary,
  FiscalPeriodItem,
  FiscalPeriodStatus,
  GenerateFiscalYearPeriodsRequest,
  LockFiscalPeriodRequest,
  ReopenFiscalPeriodRequest,
} from '../../shared/types.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import { AuditService } from './audit.service.js';
import { PermissionService } from './permission.service.js';

function createFiscalPeriodError(
  message: string,
  statusCode: number,
  code: string,
  details?: unknown
): Error {
  const err = new Error(message);
  (err as { statusCode?: number; code?: string; details?: unknown }).statusCode = statusCode;
  (err as { statusCode?: number; code?: string; details?: unknown }).code = code;
  if (details !== undefined) {
    (err as { statusCode?: number; code?: string; details?: unknown }).details = details;
  }
  return err;
}

async function lockFiscalPeriodRowForUpdate(
  tx: any,
  companyId: string,
  periodId: string
): Promise<void> {
  if (!tx || typeof tx.$queryRaw !== 'function') {
    if (process.env.NODE_ENV === 'test') return;
    throw createFiscalPeriodError(
      'Transactional row locking (FiscalPeriod FOR UPDATE) is unavailable.',
      500,
      'ROW_LOCK_UNAVAILABLE'
    );
  }
  if (!isCanonicalUuid(companyId) || !isCanonicalUuid(periodId)) {
    throw createFiscalPeriodError(
      'Valid UUID identifiers are required for FiscalPeriod operations.',
      400,
      'INVALID_UUID'
    );
  }
  await tx.$queryRaw`
    SELECT "id"
    FROM "FiscalPeriod"
    WHERE "id" = ${periodId}::uuid
      AND "companyId" = ${companyId}::uuid
    FOR UPDATE
  `;
}

function formatDateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

interface BatchedJournalBlockerRow {
  periodId: string;
  count: number | bigint | string;
  samples: unknown;
}

interface BatchedPaymentVoucherBlockerRow {
  periodId: string;
  count: number | bigint | string;
  samples: unknown;
}

function createEmptyBlockerSummary(): FiscalPeriodBlockerSummary {
  return {
    draftJournalCount: 0,
    draftOrApprovedPaymentVoucherCount: 0,
    sampleDraftJournals: [],
    samplePaymentVouchers: [],
  };
}

function parseJsonArray(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeDateOnlyString(value: unknown): string {
  if (value instanceof Date) return formatDateOnly(value);
  if (typeof value === 'string') return value.slice(0, 10);
  return '';
}

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export class FiscalPeriodService {
  private static async requireFiscalPeriodPermission(
    actor: AuthUser,
    action: 'CREATE' | 'APPROVE',
    operationDescription: string
  ): Promise<void> {
    let isAllowed = false;
    try {
      isAllowed = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'FISCAL_PERIOD',
        action
      );
    } catch {
      isAllowed = false;
    }

    if (!isAllowed) {
      throw createFiscalPeriodError(
        `Forbidden: FISCAL_PERIOD:${action} permission is required to ${operationDescription}.`,
        403,
        'FORBIDDEN'
      );
    }
  }

  /**
   * BR-3 Resolved Close Blocker Rule:
   * Closing a fiscal period MUST block ONLY when either:
   *  1. DRAFT JournalEntry (covers manual JVs and Contra Vouchers) exists in [startDate, endDate]
   *  2. DRAFT or APPROVED PaymentVoucher exists in [startDate, endDate]
   *
   * Explicitly does NOT block on:
   *  - DRAFT Invoice
   *  - DRAFT Quotation
   *  - Unposted PayrollPeriod
   *  - Unposted ExpenseClaim
   */
  static async getPeriodBlockers(
    db: any,
    companyId: string,
    startDate: Date,
    endDate: Date
  ): Promise<FiscalPeriodBlockerSummary> {
    const [draftJournalCount, sampleDraftJournals, draftOrApprovedPvCount, samplePaymentVouchers] =
      await Promise.all([
        typeof db.journalEntry?.count === 'function'
          ? db.journalEntry.count({
              where: {
                companyId,
                status: 'DRAFT',
                entryDate: { gte: startDate, lte: endDate },
              },
            })
          : Promise.resolve(0),
        typeof db.journalEntry?.findMany === 'function'
          ? db.journalEntry.findMany({
              where: {
                companyId,
                status: 'DRAFT',
                entryDate: { gte: startDate, lte: endDate },
              },
              select: { id: true, voucherNumber: true, entryDate: true },
              orderBy: [{ entryDate: 'asc' }, { voucherNumber: 'asc' }],
              take: 5,
            })
          : Promise.resolve([]),
        typeof db.paymentVoucher?.count === 'function'
          ? db.paymentVoucher.count({
              where: {
                companyId,
                status: { in: ['DRAFT', 'APPROVED'] },
                voucherDate: { gte: startDate, lte: endDate },
              },
            })
          : Promise.resolve(0),
        typeof db.paymentVoucher?.findMany === 'function'
          ? db.paymentVoucher.findMany({
              where: {
                companyId,
                status: { in: ['DRAFT', 'APPROVED'] },
                voucherDate: { gte: startDate, lte: endDate },
              },
              select: { id: true, voucherNumber: true, voucherDate: true, status: true },
              orderBy: [{ voucherDate: 'asc' }, { voucherNumber: 'asc' }],
              take: 5,
            })
          : Promise.resolve([]),
      ]);

    return {
      draftJournalCount,
      draftOrApprovedPaymentVoucherCount: draftOrApprovedPvCount,
      sampleDraftJournals: (sampleDraftJournals || []).map((j: any) => ({
        id: j.id,
        voucherNumber: j.voucherNumber,
        entryDate: formatDateOnly(j.entryDate),
      })),
      samplePaymentVouchers: (samplePaymentVouchers || []).map((pv: any) => ({
        id: pv.id,
        voucherNumber: pv.voucherNumber,
        voucherDate: formatDateOnly(pv.voucherDate),
        status: pv.status,
      })),
    };
  }

  private static mapPeriodItem(
    period: any,
    extras?: { journalCount?: number; blockers?: FiscalPeriodBlockerSummary; closedByUserName?: string | null }
  ): FiscalPeriodItem {
    return {
      id: period.id,
      companyId: period.companyId,
      periodName: period.periodName,
      fiscalYear: period.fiscalYear,
      periodNumber: period.periodNumber,
      startDate: formatDateOnly(period.startDate),
      endDate: formatDateOnly(period.endDate),
      status: period.status as FiscalPeriodStatus,
      isLocked: Boolean(period.isLocked),
      closedAt: period.closedAt ? period.closedAt.toISOString() : null,
      closedByUserId: period.closedByUserId ?? null,
      closedByUserName: extras?.closedByUserName ?? null,
      journalCount: extras?.journalCount ?? period._count?.journals ?? 0,
      ...(extras?.blockers ? { blockers: extras.blockers } : {}),
      createdAt: period.createdAt ? period.createdAt.toISOString() : undefined,
    };
  }

  /**
   * Tenant-scoped blocker inspection for a single fiscal period ID.
   */
  static async getBlockersForPeriodId(
    companyId: string,
    periodId: string
  ): Promise<FiscalPeriodBlockerSummary> {
    const period = await prisma.fiscalPeriod.findUnique({
      where: { id: periodId },
    });
    if (!period || period.companyId !== companyId) {
      throw createFiscalPeriodError('Fiscal period not found.', 404, 'FISCAL_PERIOD_NOT_FOUND');
    }
    return this.getPeriodBlockers(prisma, companyId, period.startDate, period.endDate);
  }

  /**
   * Batched close-blocker aggregation for multiple OPEN unlocked fiscal periods.
   * Executes strictly two parameterized PostgreSQL queries in parallel (draft journals +
   * draft/approved payment vouchers) to eliminate the sequential N+1 lookup in listPeriods().
   */
  private static async getBatchedPeriodBlockers(
    companyId: string,
    openPeriodIds: string[]
  ): Promise<Map<string, FiscalPeriodBlockerSummary>> {
    const uniqueOpenPeriodIds = Array.from(new Set(openPeriodIds));
    const blockersByPeriodId = new Map<string, FiscalPeriodBlockerSummary>();

    if (uniqueOpenPeriodIds.length === 0) {
      return blockersByPeriodId;
    }

    if (!isCanonicalUuid(companyId) || !uniqueOpenPeriodIds.every((id) => isCanonicalUuid(id))) {
      throw createFiscalPeriodError(
        'Valid UUID identifiers are required for FiscalPeriod blocker queries.',
        400,
        'INVALID_UUID'
      );
    }

    if (typeof (prisma as any).$queryRaw !== 'function') {
      throw createFiscalPeriodError(
        'Batched FiscalPeriod blocker query execution ($queryRaw) is unavailable.',
        500,
        'BATCH_BLOCKERS_UNAVAILABLE'
      );
    }

    for (const periodId of uniqueOpenPeriodIds) {
      blockersByPeriodId.set(periodId, createEmptyBlockerSummary());
    }

    const periodIdList = Prisma.join(uniqueOpenPeriodIds.map((id) => Prisma.sql`${id}::uuid`));

    const [journalRows, paymentVoucherRows] = await Promise.all([
      prisma.$queryRaw<BatchedJournalBlockerRow[]>`
        WITH matched AS (
          SELECT
            fp."id" AS "periodId",
            j."id" AS "id",
            j."voucherNumber" AS "voucherNumber",
            to_char(j."entryDate", 'YYYY-MM-DD') AS "entryDate",
            ROW_NUMBER() OVER (
              PARTITION BY fp."id"
              ORDER BY j."entryDate" ASC, j."voucherNumber" ASC
            ) AS rn
          FROM "FiscalPeriod" fp
          INNER JOIN "JournalEntry" j
            ON j."companyId" = fp."companyId"
           AND j."status" = 'DRAFT'::"JournalStatus"
           AND j."entryDate" >= fp."startDate"
           AND j."entryDate" <= fp."endDate"
          WHERE fp."companyId" = ${companyId}::uuid
            AND fp."id" IN (${periodIdList})
        )
        SELECT
          "periodId",
          COUNT(*)::int AS "count",
          COALESCE(
            json_agg(
              json_build_object(
                'id', "id",
                'voucherNumber', "voucherNumber",
                'entryDate', "entryDate"
              )
              ORDER BY rn ASC
            ) FILTER (WHERE rn <= 5),
            '[]'::json
          ) AS "samples"
        FROM matched
        GROUP BY "periodId"
      `,
      prisma.$queryRaw<BatchedPaymentVoucherBlockerRow[]>`
        WITH matched AS (
          SELECT
            fp."id" AS "periodId",
            pv."id" AS "id",
            pv."voucherNumber" AS "voucherNumber",
            to_char(pv."voucherDate", 'YYYY-MM-DD') AS "voucherDate",
            pv."status"::text AS "status",
            ROW_NUMBER() OVER (
              PARTITION BY fp."id"
              ORDER BY pv."voucherDate" ASC, pv."voucherNumber" ASC
            ) AS rn
          FROM "FiscalPeriod" fp
          INNER JOIN "PaymentVoucher" pv
            ON pv."companyId" = fp."companyId"
           AND pv."status" IN ('DRAFT'::"PaymentVoucherStatus", 'APPROVED'::"PaymentVoucherStatus")
           AND pv."voucherDate" >= fp."startDate"
           AND pv."voucherDate" <= fp."endDate"
          WHERE fp."companyId" = ${companyId}::uuid
            AND fp."id" IN (${periodIdList})
        )
        SELECT
          "periodId",
          COUNT(*)::int AS "count",
          COALESCE(
            json_agg(
              json_build_object(
                'id', "id",
                'voucherNumber', "voucherNumber",
                'voucherDate', "voucherDate",
                'status', "status"
              )
              ORDER BY rn ASC
            ) FILTER (WHERE rn <= 5),
            '[]'::json
          ) AS "samples"
        FROM matched
        GROUP BY "periodId"
      `,
    ]);

    for (const row of Array.isArray(journalRows) ? journalRows : []) {
      const summary = blockersByPeriodId.get(row.periodId);
      if (!summary) continue;
      summary.draftJournalCount = Number(row.count ?? 0);
      summary.sampleDraftJournals = parseJsonArray(row.samples)
        .slice(0, 5)
        .map((j: any) => ({
          id: String(j.id ?? ''),
          voucherNumber: String(j.voucherNumber ?? ''),
          entryDate: normalizeDateOnlyString(j.entryDate),
        }));
    }

    for (const row of Array.isArray(paymentVoucherRows) ? paymentVoucherRows : []) {
      const summary = blockersByPeriodId.get(row.periodId);
      if (!summary) continue;
      summary.draftOrApprovedPaymentVoucherCount = Number(row.count ?? 0);
      summary.samplePaymentVouchers = parseJsonArray(row.samples)
        .slice(0, 5)
        .map((pv: any) => ({
          id: String(pv.id ?? ''),
          voucherNumber: String(pv.voucherNumber ?? ''),
          voucherDate: normalizeDateOnlyString(pv.voucherDate),
          status: String(pv.status ?? ''),
        }));
    }

    return blockersByPeriodId;
  }

  /**
   * Lists all fiscal periods for a company with journal counts and close-blocker summaries for OPEN periods.
   */
  static async listPeriods(companyId: string): Promise<FiscalPeriodItem[]> {
    const periods = await prisma.fiscalPeriod.findMany({
      where: { companyId },
      include: {
        _count: { select: { journals: true } },
      },
      orderBy: [{ fiscalYear: 'desc' }, { periodNumber: 'asc' }, { startDate: 'asc' }],
    });

    const closerIds = Array.from(
      new Set(
        periods
          .map((p: any) => p.closedByUserId)
          .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
      )
    );

    const userNameById = new Map<string, string>();
    if (closerIds.length > 0 && typeof prisma.user?.findMany === 'function') {
      const users = await prisma.user.findMany({
        where: { companyId, id: { in: closerIds } },
        select: { id: true, fullName: true },
      });
      for (const u of users) {
        userNameById.set(u.id, u.fullName);
      }
    }

    const openPeriodIds = periods
      .filter((p: any) => p.status === 'OPEN' && !p.isLocked)
      .map((p: any) => p.id);

    const blockersByPeriodId =
      openPeriodIds.length > 0
        ? await this.getBatchedPeriodBlockers(companyId, openPeriodIds)
        : new Map<string, FiscalPeriodBlockerSummary>();

    return periods.map((p: any) => {
      const isOpenUnlocked = p.status === 'OPEN' && !p.isLocked;
      const blockers = isOpenUnlocked
        ? blockersByPeriodId.get(p.id) ?? createEmptyBlockerSummary()
        : undefined;
      return this.mapPeriodItem(p, {
        journalCount: (p as any)._count?.journals ?? 0,
        blockers,
        closedByUserName: p.closedByUserId ? userNameById.get(p.closedByUserId) ?? null : null,
      });
    });
  }

  /**
   * Creates a single non-overlapping OPEN fiscal period for the company.
   */
  static async createPeriod(
    actor: AuthUser,
    input: CreateFiscalPeriodRequest,
    correlationId?: string
  ): Promise<FiscalPeriodItem> {
    await this.requireFiscalPeriodPermission(actor, 'CREATE', 'create fiscal periods');

    const periodName = typeof input?.periodName === 'string' ? input.periodName.trim() : '';
    if (!periodName || periodName.length > 100) {
      throw createFiscalPeriodError(
        'Period name is required and must be 100 characters or fewer.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const fiscalYear = Number(input?.fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 1900 || fiscalYear > 2200) {
      throw createFiscalPeriodError(
        'Fiscal year must be a valid four-digit integer between 1900 and 2200.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const periodNumber = Number(input?.periodNumber);
    if (!Number.isInteger(periodNumber) || periodNumber < 1 || periodNumber > 24) {
      throw createFiscalPeriodError(
        'Period number must be an integer between 1 and 24.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const start = parseCalendarDate(input?.startDate, 'startDate');
    const end = parseCalendarDate(input?.endDate, 'endDate');
    if (start.startOfDayUtc.getTime() > end.startOfDayUtc.getTime()) {
      throw createFiscalPeriodError(
        `Invalid fiscal period date range: startDate (${start.dateStr}) cannot be after endDate (${end.dateStr}).`,
        400,
        'VALIDATION_ERROR'
      );
    }

    const created = await prisma.$transaction(async (tx) => {
      const duplicate = await tx.fiscalPeriod.findFirst({
        where: {
          companyId: actor.companyId,
          fiscalYear,
          periodNumber,
        },
      });
      if (duplicate) {
        throw createFiscalPeriodError(
          `Fiscal period ${periodNumber} for fiscal year ${fiscalYear} already exists.`,
          409,
          'FISCAL_PERIOD_DUPLICATE'
        );
      }

      const overlap = await tx.fiscalPeriod.findFirst({
        where: {
          companyId: actor.companyId,
          startDate: { lte: end.startOfDayUtc },
          endDate: { gte: start.startOfDayUtc },
        },
      });
      if (overlap) {
        throw createFiscalPeriodError(
          `Date range ${start.dateStr}..${end.dateStr} overlaps with existing fiscal period "${overlap.periodName}" (${formatDateOnly(overlap.startDate)}..${formatDateOnly(overlap.endDate)}).`,
          409,
          'FISCAL_PERIOD_OVERLAP'
        );
      }

      const period = await tx.fiscalPeriod.create({
        data: {
          companyId: actor.companyId,
          periodName,
          fiscalYear,
          periodNumber,
          startDate: start.startOfDayUtc,
          endDate: end.startOfDayUtc,
          status: 'OPEN',
          isLocked: false,
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'FISCAL_PERIOD_CREATED',
          entity: 'FiscalPeriod',
          entityId: period.id,
          severity: 'INFO',
          correlationId,
          details: {
            periodName: period.periodName,
            fiscalYear: period.fiscalYear,
            periodNumber: period.periodNumber,
            startDate: start.dateStr,
            endDate: end.dateStr,
          },
        },
        tx
      );

      return period;
    });

    return this.mapPeriodItem(created, { journalCount: 0 });
  }

  /**
   * Generates 12 consecutive monthly fiscal periods for a fiscal year starting at the
   * specified startMonth (or the company's configured fiscalYearStartMonth).
   */
  static async generateFiscalYearPeriods(
    actor: AuthUser,
    input: GenerateFiscalYearPeriodsRequest,
    correlationId?: string
  ): Promise<FiscalPeriodItem[]> {
    await this.requireFiscalPeriodPermission(actor, 'CREATE', 'generate fiscal year periods');

    const fiscalYear = Number(input?.fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 1900 || fiscalYear > 2200) {
      throw createFiscalPeriodError(
        'Fiscal year must be a valid four-digit integer between 1900 and 2200.',
        400,
        'VALIDATION_ERROR'
      );
    }

    let startMonth = input?.startMonth !== undefined ? Number(input.startMonth) : undefined;
    if (startMonth === undefined) {
      const company = await prisma.company.findUnique({
        where: { id: actor.companyId },
        select: { fiscalYearStartMonth: true },
      });
      startMonth = company?.fiscalYearStartMonth ?? 1;
    }

    if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) {
      throw createFiscalPeriodError(
        'startMonth must be an integer between 1 and 12.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const plannedPeriods: Array<{
      periodName: string;
      fiscalYear: number;
      periodNumber: number;
      startDate: Date;
      endDate: Date;
    }> = [];

    for (let i = 0; i < 12; i++) {
      const zeroBasedMonth = startMonth - 1 + i;
      const year = fiscalYear + Math.floor(zeroBasedMonth / 12);
      const monthIdx = zeroBasedMonth % 12; // 0..11
      const startDate = new Date(Date.UTC(year, monthIdx, 1));
      const endDate = new Date(Date.UTC(year, monthIdx + 1, 0));
      const label = `${MONTH_NAMES[monthIdx]} ${year}`;
      plannedPeriods.push({
        periodName: label,
        fiscalYear,
        periodNumber: i + 1,
        startDate,
        endDate,
      });
    }

    const fullStart = plannedPeriods[0].startDate;
    const fullEnd = plannedPeriods[plannedPeriods.length - 1].endDate;

    const created = await prisma.$transaction(async (tx) => {
      const existingConflict = await tx.fiscalPeriod.findFirst({
        where: {
          companyId: actor.companyId,
          OR: [
            { fiscalYear },
            {
              startDate: { lte: fullEnd },
              endDate: { gte: fullStart },
            },
          ],
        },
      });

      if (existingConflict) {
        throw createFiscalPeriodError(
          `Cannot generate periods for FY ${fiscalYear}: conflicts with existing period "${existingConflict.periodName}" (${formatDateOnly(existingConflict.startDate)}..${formatDateOnly(existingConflict.endDate)}).`,
          409,
          'FISCAL_PERIOD_OVERLAP'
        );
      }

      const rows = [];
      for (const plan of plannedPeriods) {
        const row = await tx.fiscalPeriod.create({
          data: {
            companyId: actor.companyId,
            periodName: plan.periodName,
            fiscalYear: plan.fiscalYear,
            periodNumber: plan.periodNumber,
            startDate: plan.startDate,
            endDate: plan.endDate,
            status: 'OPEN',
            isLocked: false,
          },
        });
        rows.push(row);
      }

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'FISCAL_YEAR_PERIODS_GENERATED',
          entity: 'FiscalPeriod',
          entityId: rows[0]?.id,
          severity: 'INFO',
          correlationId,
          details: {
            fiscalYear,
            startMonth,
            count: rows.length,
            startDate: formatDateOnly(fullStart),
            endDate: formatDateOnly(fullEnd),
          },
        },
        tx
      );

      return rows;
    });

    return created.map((p) => this.mapPeriodItem(p, { journalCount: 0 }));
  }

  /**
   * Transitions an OPEN fiscal period to CLOSED after acquiring a row-level FOR UPDATE lock
   * and verifying zero blocking draft journals or draft/approved payment vouchers.
   */
  static async closePeriod(
    actor: AuthUser,
    periodId: string,
    input?: CloseFiscalPeriodRequest,
    correlationId?: string
  ): Promise<FiscalPeriodItem> {
    await this.requireFiscalPeriodPermission(actor, 'APPROVE', 'close fiscal periods');

    const trimmedId = typeof periodId === 'string' ? periodId.trim() : '';
    if (!trimmedId) {
      throw createFiscalPeriodError('Fiscal period ID is required.', 400, 'VALIDATION_ERROR');
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockFiscalPeriodRowForUpdate(tx, actor.companyId, trimmedId);

      const period = await tx.fiscalPeriod.findUnique({
        where: { id: trimmedId },
      });

      if (!period || period.companyId !== actor.companyId) {
        throw createFiscalPeriodError('Fiscal period not found in this company.', 404, 'FISCAL_PERIOD_NOT_FOUND');
      }

      if (period.status === 'LOCKED' || period.isLocked) {
        throw createFiscalPeriodError(
          `Fiscal period "${period.periodName}" is permanently LOCKED.`,
          409,
          'FISCAL_PERIOD_PERMANENTLY_LOCKED'
        );
      }

      if (period.status !== 'OPEN') {
        throw createFiscalPeriodError(
          `Fiscal period "${period.periodName}" is already CLOSED.`,
          409,
          'FISCAL_PERIOD_INVALID_TRANSITION'
        );
      }

      const blockers = await this.getPeriodBlockers(
        tx,
        actor.companyId,
        period.startDate,
        period.endDate
      );

      if (
        blockers.draftJournalCount > 0 ||
        blockers.draftOrApprovedPaymentVoucherCount > 0
      ) {
        const parts: string[] = [];
        if (blockers.draftJournalCount > 0) {
          parts.push(`${blockers.draftJournalCount} DRAFT journal/contra voucher(s)`);
        }
        if (blockers.draftOrApprovedPaymentVoucherCount > 0) {
          parts.push(
            `${blockers.draftOrApprovedPaymentVoucherCount} DRAFT/APPROVED payment voucher(s)`
          );
        }
        throw createFiscalPeriodError(
          `Cannot close fiscal period "${period.periodName}": unresolved posting blockers exist (${parts.join(' and ')}). Post or cancel blocking vouchers before closing.`,
          409,
          'FISCAL_PERIOD_CLOSE_BLOCKED',
          blockers
        );
      }

      const closed = await tx.fiscalPeriod.update({
        where: { id: period.id },
        data: {
          status: 'CLOSED',
          isLocked: false,
          closedAt: new Date(),
          closedByUserId: actor.userId || actor.id,
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'FISCAL_PERIOD_CLOSED',
          entity: 'FiscalPeriod',
          entityId: closed.id,
          severity: 'WARN',
          correlationId,
          details: {
            periodName: closed.periodName,
            fiscalYear: closed.fiscalYear,
            periodNumber: closed.periodNumber,
            startDate: formatDateOnly(closed.startDate),
            endDate: formatDateOnly(closed.endDate),
            reason: input?.reason?.trim() || null,
          },
        },
        tx
      );

      return closed;
    });

    return this.mapPeriodItem(updated, { closedByUserName: actor.fullName });
  }

  /**
   * BR-3: SUPER_ADMIN ONLY may reopen a CLOSED (never LOCKED) fiscal period with a mandatory
   * reason and atomic CRITICAL AuditLog entry.
   */
  static async reopenPeriod(
    actor: AuthUser,
    periodId: string,
    input: ReopenFiscalPeriodRequest,
    correlationId?: string
  ): Promise<FiscalPeriodItem> {
    if (actor.role !== 'SUPER_ADMIN') {
      throw createFiscalPeriodError(
        'Only SUPER_ADMIN may reopen a closed fiscal period.',
        403,
        'FORBIDDEN_SUPER_ADMIN_ONLY'
      );
    }

    const trimmedId = typeof periodId === 'string' ? periodId.trim() : '';
    if (!trimmedId) {
      throw createFiscalPeriodError('Fiscal period ID is required.', 400, 'VALIDATION_ERROR');
    }

    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 5) {
      throw createFiscalPeriodError(
        'A mandatory audit reason (at least 5 characters) is required to reopen a closed fiscal period.',
        400,
        'REOPEN_REASON_REQUIRED'
      );
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockFiscalPeriodRowForUpdate(tx, actor.companyId, trimmedId);

      const period = await tx.fiscalPeriod.findUnique({
        where: { id: trimmedId },
      });

      if (!period || period.companyId !== actor.companyId) {
        throw createFiscalPeriodError('Fiscal period not found in this company.', 404, 'FISCAL_PERIOD_NOT_FOUND');
      }

      if (period.status === 'LOCKED' || period.isLocked) {
        throw createFiscalPeriodError(
          `Fiscal period "${period.periodName}" is permanently LOCKED and cannot be reopened.`,
          409,
          'FISCAL_PERIOD_PERMANENTLY_LOCKED'
        );
      }

      if (period.status !== 'CLOSED') {
        throw createFiscalPeriodError(
          `Fiscal period "${period.periodName}" is already OPEN.`,
          409,
          'FISCAL_PERIOD_INVALID_TRANSITION'
        );
      }

      const reopened = await tx.fiscalPeriod.update({
        where: { id: period.id },
        data: {
          status: 'OPEN',
          isLocked: false,
          closedAt: null,
          closedByUserId: null,
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'FISCAL_PERIOD_REOPENED',
          entity: 'FiscalPeriod',
          entityId: reopened.id,
          severity: 'CRITICAL',
          correlationId,
          details: {
            periodName: reopened.periodName,
            fiscalYear: reopened.fiscalYear,
            periodNumber: reopened.periodNumber,
            startDate: formatDateOnly(reopened.startDate),
            endDate: formatDateOnly(reopened.endDate),
            reason,
          },
        },
        tx
      );

      return reopened;
    });

    return this.mapPeriodItem(updated);
  }

  /**
   * BR-3: Permanently transitions a CLOSED fiscal period to LOCKED (irreversible).
   * Locked periods can NEVER be reopened or unlocked.
   */
  static async lockPeriod(
    actor: AuthUser,
    periodId: string,
    input?: LockFiscalPeriodRequest,
    correlationId?: string
  ): Promise<FiscalPeriodItem> {
    await this.requireFiscalPeriodPermission(actor, 'APPROVE', 'permanently lock fiscal periods');

    const trimmedId = typeof periodId === 'string' ? periodId.trim() : '';
    if (!trimmedId) {
      throw createFiscalPeriodError('Fiscal period ID is required.', 400, 'VALIDATION_ERROR');
    }

    const updated = await prisma.$transaction(async (tx) => {
      await lockFiscalPeriodRowForUpdate(tx, actor.companyId, trimmedId);

      const period = await tx.fiscalPeriod.findUnique({
        where: { id: trimmedId },
      });

      if (!period || period.companyId !== actor.companyId) {
        throw createFiscalPeriodError('Fiscal period not found in this company.', 404, 'FISCAL_PERIOD_NOT_FOUND');
      }

      if (period.status === 'LOCKED' || period.isLocked) {
        throw createFiscalPeriodError(
          `Fiscal period "${period.periodName}" is already permanently LOCKED.`,
          409,
          'FISCAL_PERIOD_ALREADY_LOCKED'
        );
      }

      if (period.status !== 'CLOSED') {
        throw createFiscalPeriodError(
          `Fiscal period "${period.periodName}" must be CLOSED before it can be permanently LOCKED.`,
          409,
          'FISCAL_PERIOD_MUST_BE_CLOSED_BEFORE_LOCK'
        );
      }

      // Defensive re-check of close blockers before permanent lock
      const blockers = await this.getPeriodBlockers(
        tx,
        actor.companyId,
        period.startDate,
        period.endDate
      );
      if (
        blockers.draftJournalCount > 0 ||
        blockers.draftOrApprovedPaymentVoucherCount > 0
      ) {
        throw createFiscalPeriodError(
          `Cannot permanently lock fiscal period "${period.periodName}": unresolved posting blockers exist.`,
          409,
          'FISCAL_PERIOD_CLOSE_BLOCKED',
          blockers
        );
      }

      const locked = await tx.fiscalPeriod.update({
        where: { id: period.id },
        data: {
          status: 'LOCKED',
          isLocked: true,
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'FISCAL_PERIOD_LOCKED',
          entity: 'FiscalPeriod',
          entityId: locked.id,
          severity: 'CRITICAL',
          correlationId,
          details: {
            periodName: locked.periodName,
            fiscalYear: locked.fiscalYear,
            periodNumber: locked.periodNumber,
            startDate: formatDateOnly(locked.startDate),
            endDate: formatDateOnly(locked.endDate),
            reason: input?.reason?.trim() || null,
          },
        },
        tx
      );

      return locked;
    });

    return this.mapPeriodItem(updated, { closedByUserName: actor.fullName });
  }
}
