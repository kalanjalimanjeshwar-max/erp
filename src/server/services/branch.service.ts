import { prisma } from '../db/client.js';
import {
  BiometricProtocolType,
  AuthUser,
  BranchAttendanceReportRow,
  BranchBridgeAgentItem,
  BranchBridgeSyncLogItem,
  CompanyBranchItem,
  CreateBranchRequest,
  DevicePunchHistoryItem,
  MultiBranchBiometricDevice,
  MultiBranchSummaryResponse,
  PunchInOutMode,
  UpdateBranchRequest,
} from '../../shared/types.js';
import { formatDateInTimezone, isValidTimeZone, localDateTimeToUtcIso } from '../../shared/timezone.js';
import { AuditService } from './audit.service.js';
import { BiometricService } from './biometric.service.js';
import {
  computeLocalDateEndUtc,
  computeLocalDateStartUtc,
  resolveStrictCompanyTimezone,
} from './biometric-safety.js';
import { AttendanceService } from './attendance.service.js';
import { WorkPolicyService, canUsePrismaDelegate } from './work-policy.service.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';

const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const SUMMARY_PUNCH_HISTORY_LIMIT = 200;

function createServiceError(message: string, statusCode: number, code?: string): Error {
  const err = new Error(message) as Error & { statusCode?: number; code?: string };
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function mapBranchToItem(b: any): CompanyBranchItem {
  return {
    id: b.id,
    companyId: b.companyId,
    code: b.code,
    name: b.name,
    city: b.city || '',
    timezone: b.timezone || 'UTC',
    address: b.address ?? null,
    isHeadquarters: Boolean(b.isHeadquarters),
    isActive: Boolean(b.isActive),
    createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : new Date(b.createdAt).toISOString(),
  };
}

export class BranchService {
  static async listBranches(
    companyId: string,
    options?: { includeInactive?: boolean; branchIds?: readonly string[] }
  ): Promise<CompanyBranchItem[]> {
    if (options?.branchIds && options.branchIds.length === 0) {
      return [];
    }

    const where: { companyId: string; isActive?: boolean; id?: { in: string[] } } = { companyId };
    if (!options?.includeInactive) {
      where.isActive = true;
    }
    if (options?.branchIds && options.branchIds.length > 0) {
      where.id = { in: [...options.branchIds] };
    }

    const branches = await prisma.branch.findMany({
      where,
      orderBy: [{ isHeadquarters: 'desc' }, { name: 'asc' }],
    });

    return branches.map(mapBranchToItem);
  }

  static async createBranch(
    actor: AuthUser,
    input: CreateBranchRequest,
    correlationId?: string
  ): Promise<CompanyBranchItem> {
    BranchScopePolicy.assertCompanyWideOnly(actor, 'create company branches');
    const code = (input.code || '').trim().toUpperCase();
    const name = (input.name || '').trim();
    const city = input.city?.trim() || null;
    const address = input.address?.trim() || null;

    if (!code || code.length < 2 || code.length > 32) {
      throw createServiceError('Branch code must be between 2 and 32 characters.', 400, 'INVALID_BRANCH_CODE');
    }
    if (!name || name.length < 2 || name.length > 128) {
      throw createServiceError('Branch name must be between 2 and 128 characters.', 400, 'INVALID_BRANCH_NAME');
    }

    let requestedTz: string;
    if (input.timezone?.trim()) {
      requestedTz = input.timezone.trim();
      if (!isValidTimeZone(requestedTz)) {
        throw createServiceError(`Invalid IANA timezone '${requestedTz}'.`, 400, 'INVALID_TIMEZONE');
      }
    } else {
      requestedTz = await resolveStrictCompanyTimezone(actor.companyId);
    }

    const [dupCode, dupName] = await Promise.all([
      prisma.branch.findUnique({
        where: { companyId_code: { companyId: actor.companyId, code } },
        select: { id: true },
      }),
      prisma.branch.findUnique({
        where: { companyId_name: { companyId: actor.companyId, name } },
        select: { id: true },
      }),
    ]);

    if (dupCode) {
      throw createServiceError(`Branch code '${code}' already exists in this company.`, 409, 'BRANCH_CODE_CONFLICT');
    }
    if (dupName) {
      throw createServiceError(`Branch name '${name}' already exists in this company.`, 409, 'BRANCH_NAME_CONFLICT');
    }

    const created = await prisma.$transaction(async (tx) => {
      if (input.isHeadquarters) {
        await tx.branch.updateMany({
          where: { companyId: actor.companyId, isHeadquarters: true },
          data: { isHeadquarters: false },
        });
      }

      return tx.branch.create({
        data: {
          companyId: actor.companyId,
          code,
          name,
          city,
          timezone: requestedTz,
          address,
          isHeadquarters: Boolean(input.isHeadquarters),
          isActive: true,
        },
      });
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'BRANCH_CREATE',
      entity: 'Branch',
      entityId: created.id,
      correlationId,
      details: {
        code: created.code,
        name: created.name,
        city: created.city,
        timezone: created.timezone,
        isHeadquarters: created.isHeadquarters,
      },
    });

    return mapBranchToItem(created);
  }

  static async updateBranch(
    actor: AuthUser,
    branchId: string,
    input: UpdateBranchRequest,
    correlationId?: string
  ): Promise<CompanyBranchItem> {
    BranchScopePolicy.assertCompanyWideOnly(actor, 'update company branches');
    const trimmedBranchId = typeof branchId === 'string' ? branchId.trim() : '';
    if (!trimmedBranchId || !isCanonicalUuid(trimmedBranchId)) {
      throw createServiceError(
        "Invalid 'branchId': must be a valid canonical UUID.",
        400,
        'INVALID_BRANCH_ID'
      );
    }

    const existing = await prisma.branch.findUnique({ where: { id: trimmedBranchId } });
    if (!existing || existing.companyId !== actor.companyId) {
      throw createServiceError('Branch not found in this company.', 404, 'BRANCH_NOT_FOUND');
    }

    const updateData: {
      code?: string;
      name?: string;
      city?: string | null;
      timezone?: string;
      address?: string | null;
      isHeadquarters?: boolean;
      isActive?: boolean;
    } = {};

    if (input.code !== undefined) {
      const nextCode = input.code.trim().toUpperCase();
      if (!nextCode || nextCode.length < 2 || nextCode.length > 32) {
        throw createServiceError('Branch code must be between 2 and 32 characters.', 400, 'INVALID_BRANCH_CODE');
      }
      if (nextCode !== existing.code) {
        const dup = await prisma.branch.findUnique({
          where: { companyId_code: { companyId: actor.companyId, code: nextCode } },
          select: { id: true },
        });
        if (dup) {
          throw createServiceError(`Branch code '${nextCode}' already exists in this company.`, 409, 'BRANCH_CODE_CONFLICT');
        }
        updateData.code = nextCode;
      }
    }

    if (input.name !== undefined) {
      const nextName = input.name.trim();
      if (!nextName || nextName.length < 2 || nextName.length > 128) {
        throw createServiceError('Branch name must be between 2 and 128 characters.', 400, 'INVALID_BRANCH_NAME');
      }
      if (nextName !== existing.name) {
        const dup = await prisma.branch.findUnique({
          where: { companyId_name: { companyId: actor.companyId, name: nextName } },
          select: { id: true },
        });
        if (dup) {
          throw createServiceError(`Branch name '${nextName}' already exists in this company.`, 409, 'BRANCH_NAME_CONFLICT');
        }
        updateData.name = nextName;
      }
    }

    if (input.city !== undefined) {
      updateData.city = input.city?.trim() || null;
    }
    if (input.address !== undefined) {
      updateData.address = input.address?.trim() || null;
    }
    if (input.timezone !== undefined) {
      const nextTz = input.timezone.trim();
      if (!isValidTimeZone(nextTz)) {
        throw createServiceError(`Invalid IANA timezone '${nextTz}'.`, 400, 'INVALID_TIMEZONE');
      }
      updateData.timezone = nextTz;
    }
    if (input.isHeadquarters !== undefined) {
      updateData.isHeadquarters = Boolean(input.isHeadquarters);
    }
    if (input.isActive !== undefined) {
      updateData.isActive = Boolean(input.isActive);
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (updateData.isHeadquarters) {
        await tx.branch.updateMany({
          where: { companyId: actor.companyId, isHeadquarters: true, id: { not: trimmedBranchId } },
          data: { isHeadquarters: false },
        });
      }
      return tx.branch.update({
        where: { id: trimmedBranchId },
        data: updateData,
      });
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'BRANCH_UPDATE',
      entity: 'Branch',
      entityId: updated.id,
      correlationId,
      details: updateData,
    });

    return mapBranchToItem(updated);
  }

  /**
   * Computes tenant-isolated real multi-branch summary, devices, bridge telemetry,
   * punch history, branch attendance reports, and live online biometric presence.
   */
  static async getMultiBranchSummary(
    actor: AuthUser,
    options?: { reportDate?: string; branchId?: string }
  ): Promise<MultiBranchSummaryResponse> {
    const scope = BranchScopePolicy.resolveReadScope(actor, options?.branchId);
    const branchFilterValue = BranchScopePolicy.buildBranchIdFilterValue(scope);
    const allowedScopeSet =
      scope.scopedBranchIds !== null ? new Set(scope.scopedBranchIds) : null;
    const isUnrestrictedCompanyWide = scope.isCompanyWide && scope.scopedBranchIds === null;

    const companyId = actor.companyId;
    const timezone = await resolveStrictCompanyTimezone(companyId);
    const todayDate = formatDateInTimezone(new Date(), timezone);
    const reportDate =
      options?.reportDate && CALENDAR_DATE_REGEX.test(options.reportDate.trim())
        ? options.reportDate.trim()
        : todayDate;

    const dayStartUtc = computeLocalDateStartUtc(reportDate, timezone);
    const dayEndUtc = computeLocalDateEndUtc(reportDate, timezone);
    const hasAuditFindMany = canUsePrismaDelegate(prisma, 'auditLog', 'findMany');

    const rawPunchWhere: Record<string, unknown> = {
      companyId,
      punchTime: {
        gte: dayStartUtc,
        lte: dayEndUtc,
      },
    };

    if (branchFilterValue !== undefined) {
      rawPunchWhere.terminal = { branchId: branchFilterValue };
    }

    const [
      dbBranches,
      terminalItems,
      employees,
      dayAttendances,
      dayPunches,
      onlineSnapshot,
    ] = await Promise.all([
      this.listBranches(companyId, {
        includeInactive: false,
        branchIds: scope.scopedBranchIds ?? undefined,
      }),
      BiometricService.listTerminals(companyId, {
        includeInactive: true,
        branchIds: scope.scopedBranchIds ?? undefined,
      }),
      prisma.employee.findMany({
        where: {
          companyId,
          status: 'ACTIVE',
          ...(branchFilterValue !== undefined ? { branchId: branchFilterValue } : {}),
        },
        select: {
          id: true,
          branchId: true,
          dailyWorkingHours: true,
          monthlyLeaveAllowance: true,
          shiftId: true,
          shift: {
            select: {
              id: true,
              code: true,
              name: true,
              startTime: true,
              endTime: true,
              isOvernight: true,
              graceMinutes: true,
            },
          },
        },
      }),
      prisma.attendance.findMany({
        where: {
          companyId,
          source: 'BIOMETRIC',
          workDate: {
            gte: new Date(`${reportDate}T00:00:00.000Z`),
            lte: new Date(`${reportDate}T23:59:59.999Z`),
          },
          ...(branchFilterValue !== undefined
            ? {
                employee: {
                  companyId,
                  branchId: branchFilterValue,
                },
              }
            : {}),
        },
        select: {
          employeeId: true,
          status: true,
          checkIn: true,
          checkOut: true,
          shiftId: true,
          employee: { select: { branchId: true } },
          shift: {
            select: {
              id: true,
              code: true,
              name: true,
              startTime: true,
              endTime: true,
              isOvernight: true,
              graceMinutes: true,
            },
          },
        },
      }),
      prisma.rawPunchLog.findMany({
        where: rawPunchWhere,
        orderBy: [{ punchTime: 'desc' }],
        select: {
          id: true,
          terminalId: true,
          matchedEmployeeId: true,
          userEnrollmentId: true,
          punchTime: true,
          inOutMode: true,
          verifyType: true,
          syncStatus: true,
          idempotencyKey: true,
          terminal: { select: { id: true, name: true, branchId: true } },
          matchedEmployee: { select: { id: true, employeeCode: true, fullName: true, branchId: true } },
          attendanceEvent: { select: { inOutMode: true } },
        },
      }),
      AttendanceService.listOnlineBiometricEmployees(actor, { branchId: options?.branchId }),
    ]);

    const authorizedTerminalIds = terminalItems.map((t) => t.id);
    const scopedBranchList = scope.scopedBranchIds ? [...scope.scopedBranchIds] : [];

    const biometricAuditLogs = hasAuditFindMany
      ? !isUnrestrictedCompanyWide && scopedBranchList.length === 0
        ? []
        : await prisma.auditLog.findMany({
            where: {
              companyId,
              action: {
                in: [
                  'BIOMETRIC_PUNCH_BATCH',
                  'BIOMETRIC_PUNCH_INGEST',
                  'BIOMETRIC_TERMINAL_HEARTBEAT',
                  'BIOMETRIC_TERMINAL_REGISTER',
                  'BIOMETRIC_TERMINAL_UPDATE',
                  'BIOMETRIC_TERMINAL_DEACTIVATE',
                  'BIOMETRIC_PUNCH_RECONCILE',
                ],
              },
              createdAt: {
                gte: dayStartUtc,
                lte: dayEndUtc,
              },
              ...(branchFilterValue !== undefined
                ? {
                    OR: [
                      ...(authorizedTerminalIds.length > 0 || scopedBranchList.length > 0
                        ? [{ entityId: { in: [...authorizedTerminalIds, ...scopedBranchList] } }]
                        : []),
                      ...authorizedTerminalIds.map((tid) => ({ details: { contains: tid } })),
                      ...scopedBranchList.map((bid) => ({ details: { contains: bid } })),
                    ],
                  }
                : {}),
            },
            orderBy: [{ createdAt: 'desc' }],
            take: 100,
          })
      : [];

    const branchById = new Map<string, CompanyBranchItem>();
    for (const b of dbBranches) {
      branchById.set(b.id, b);
    }

    const activeTerminals = terminalItems.filter((t) => t.isActive && t.status !== 'DEACTIVATED');
    const hasUnassignedTerminals = terminalItems.some((t) => !t.branchId || !branchById.has(t.branchId));
    const hasUnassignedEmployees = employees.some((e) => !e.branchId || !branchById.has(e.branchId));
    const unassignedBranchId = 'UNASSIGNED';

    const branches: CompanyBranchItem[] = [...dbBranches];
    if (
      isUnrestrictedCompanyWide &&
      (hasUnassignedTerminals || hasUnassignedEmployees || branches.length === 0)
    ) {
      const unassignedBucket: CompanyBranchItem = {
        id: unassignedBranchId,
        companyId,
        code: 'UNASSIGNED',
        name: 'Unassigned / Main Location',
        city: '',
        timezone,
        address: null,
        isHeadquarters: branches.length === 0,
        isActive: true,
        createdAt: new Date(0).toISOString(),
      };
      branches.push(unassignedBucket);
      branchById.set(unassignedBranchId, unassignedBucket);
    }

    const employeeById = new Map<string, any>();
    const employeeBranchMap = new Map<string, string>();
    const assignedCountByBranch = new Map<string, number>();
    for (const emp of employees as any[]) {
      const resolvedBranchId = emp.branchId && branchById.has(emp.branchId) ? emp.branchId : unassignedBranchId;
      if (!isUnrestrictedCompanyWide && resolvedBranchId === unassignedBranchId) {
        continue;
      }
      employeeById.set(emp.id, emp);
      employeeBranchMap.set(emp.id, resolvedBranchId);
      assignedCountByBranch.set(resolvedBranchId, (assignedCountByBranch.get(resolvedBranchId) || 0) + 1);
    }

    const terminalById = new Map<string, (typeof terminalItems)[number]>();
    const terminalBranchMap = new Map<string, string>();
    const devices: MultiBranchBiometricDevice[] = [];
    const bridgeMap = new Map<string, BranchBridgeAgentItem>();

    for (const term of terminalItems) {
      const resolvedBranchId = term.branchId && branchById.has(term.branchId) ? term.branchId : unassignedBranchId;
      if (!isUnrestrictedCompanyWide && resolvedBranchId === unassignedBranchId) {
        continue;
      }
      terminalById.set(term.id, term);
      const branch = branchById.get(resolvedBranchId)!;
      terminalBranchMap.set(term.id, resolvedBranchId);
      const agentId = `bridge-${resolvedBranchId}`;

      const protocol: BiometricProtocolType | null = term.protocol ?? null;
      const manufacturer: string | null = term.manufacturer ?? null;

      devices.push({
        id: term.id,
        companyId,
        branchId: resolvedBranchId,
        branchName: branch.name,
        deviceCode: term.deviceCode ?? null,
        name: term.name,
        manufacturer,
        model: term.terminalModel,
        serialNumber: term.deviceSerialNumber,
        protocol,
        host: term.ipAddress || 'Unassigned',
        port: term.port || 4370,
        bridgeAgentId: agentId,
        bridgeHost: term.bridgeHost ?? null,
        connectionStatus: term.status,
        lastHeartbeatAt: term.lastHeartbeatAt,
        lastSyncAt: term.lastSyncAt,
        firmwareVersion: term.firmwareVersion,
        enrolledUserCount: term.syncedUserCount ?? 0,
        isActive: term.isActive,
        notes: term.notes,
        sourceOrigin: 'LIVE_TERMINAL',
      });

      // Only active terminals contribute to live bridge status, queue depth, and errors
      if (!term.isActive || term.status === 'DEACTIVATED') {
        continue;
      }

      const existingBridge = bridgeMap.get(agentId);
      const hostPlatform: BranchBridgeAgentItem['hostPlatform'] = term.platform
        ?.toLowerCase()
        .includes('linux')
        ? 'Linux VPS'
        : term.platform?.toLowerCase().includes('server')
        ? 'Windows Server'
        : 'Windows Local';
      const termOnline = Boolean(term.bridgeConnected);
      const termQueue = term.pendingQueueSize ?? 0;
      const termDupes = term.lastDuplicatePunchCount ?? 0;

      if (!existingBridge) {
        bridgeMap.set(agentId, {
          id: agentId,
          companyId,
          branchId: resolvedBranchId,
          branchName: branch.name,
          agentName: term.bridgeHost || `${branch.code} Bridge`,
          hostPlatform,
          endpointUrl: '/api/biometric/punches',
          transportSecurity: 'HTTPS_TLS_1_3',
          status: termOnline ? (termQueue > 0 ? 'BUFFERING' : 'ONLINE') : 'OFFLINE',
          offlineQueueCount: termQueue,
          lastSyncAt: term.lastSyncAt,
          lastRetryAt: term.lastSyncAttemptAt ?? null,
          duplicatesBlockedToday: termDupes,
          lastError: term.lastConnectionError ?? null,
        });
      } else {
        existingBridge.offlineQueueCount += termQueue;
        existingBridge.duplicatesBlockedToday += termDupes;
        if (termOnline && existingBridge.status === 'OFFLINE') {
          existingBridge.status = existingBridge.offlineQueueCount > 0 ? 'BUFFERING' : 'ONLINE';
        }
        if (term.lastSyncAt && (!existingBridge.lastSyncAt || term.lastSyncAt > existingBridge.lastSyncAt)) {
          existingBridge.lastSyncAt = term.lastSyncAt;
        }
        if (!existingBridge.lastError && term.lastConnectionError) {
          existingBridge.lastError = term.lastConnectionError;
        }
      }
    }

    // Build genuine historical sync logs strictly from persisted AuditLog records (never synthesize fake logs)
    const syncLogs: BranchBridgeSyncLogItem[] = [];
    for (const log of (biometricAuditLogs || []) as any[]) {
      let details: Record<string, any> = {};
      if (log.details && typeof log.details === 'object') {
        details = log.details as Record<string, any>;
      } else if (typeof log.details === 'string' && log.details.trim()) {
        try {
          const parsed = JSON.parse(log.details);
          if (parsed && typeof parsed === 'object') {
            details = parsed as Record<string, any>;
          }
        } catch {
          details = {};
        }
      }
      const logTerminalId =
        typeof details.terminalId === 'string'
          ? details.terminalId
          : log.entity === 'BiometricTerminal' && typeof log.entityId === 'string'
          ? log.entityId
          : null;
      const matchedTerminal = logTerminalId ? terminalById.get(logTerminalId) : undefined;
      if (matchedTerminal && (!matchedTerminal.isActive || matchedTerminal.status === 'DEACTIVATED')) {
        if (log.action !== 'BIOMETRIC_TERMINAL_DEACTIVATE') {
          continue;
        }
      }
      if (!isUnrestrictedCompanyWide) {
        if (typeof details.branchId === 'string' && !branchById.has(details.branchId)) {
          continue;
        }
        if (logTerminalId && !terminalBranchMap.has(logTerminalId)) {
          continue;
        }
      }
      const resolvedBranchId =
        (typeof details.branchId === 'string' && branchById.has(details.branchId) ? details.branchId : null) ||
        (logTerminalId ? terminalBranchMap.get(logTerminalId) : null) ||
        (isUnrestrictedCompanyWide && activeTerminals.length === 1
          ? terminalBranchMap.get(activeTerminals[0].id)
          : null) ||
        unassignedBranchId;
      if (!isUnrestrictedCompanyWide && resolvedBranchId === unassignedBranchId) {
        continue;
      }
      const branch = branchById.get(resolvedBranchId) || branchById.get(unassignedBranchId);
      const createdIso =
        log.createdAt instanceof Date
          ? log.createdAt.toISOString()
          : new Date(log.createdAt).toISOString();

      let eventType: BranchBridgeSyncLogItem['eventType'] = 'CONNECTION_PROBE';
      let severity: BranchBridgeSyncLogItem['severity'] = 'INFO';
      let message = `${log.action} recorded for biometric operations.`;
      let recordsSynced = Number(details.acceptedCount ?? details.processedCount ?? details.recordsSynced ?? 0) || 0;
      let duplicatesSkipped = Number(details.duplicateCount ?? details.duplicatesSkipped ?? 0) || 0;

      if (log.action === 'BIOMETRIC_PUNCH_BATCH' || log.action === 'BIOMETRIC_PUNCH_INGEST') {
        eventType = duplicatesSkipped > 0 && recordsSynced === 0 ? 'DUPLICATE_BLOCKED' : 'PUNCH_BATCH_SYNC';
        severity = duplicatesSkipped > 0 ? 'WARN' : 'INFO';
        message =
          typeof details.message === 'string'
            ? details.message
            : `Ingested ${recordsSynced} punch(es), skipped ${duplicatesSkipped} duplicate(s).`;
      } else if (log.action === 'BIOMETRIC_TERMINAL_HEARTBEAT') {
        const hasErr = Boolean(details.lastConnectionError);
        eventType = hasErr ? 'BRIDGE_OFFLINE' : 'CONNECTION_PROBE';
        severity = hasErr ? 'ERROR' : 'INFO';
        message = hasErr
          ? String(details.lastConnectionError)
          : `Terminal heartbeat processed (${details.status || 'ONLINE'}).`;
      } else if (log.action === 'BIOMETRIC_PUNCH_RECONCILE') {
        eventType = 'PUNCH_BATCH_SYNC';
        recordsSynced = Number(details.reconciledCount ?? recordsSynced) || 0;
        message = `Reconciled ${recordsSynced} employee attendance summary record(s).`;
      } else if (log.action === 'BIOMETRIC_TERMINAL_DEACTIVATE') {
        eventType = 'BRIDGE_OFFLINE';
        severity = 'WARN';
        message = `Terminal deactivated (${matchedTerminal?.name || log.entityId || 'Device'}).`;
      } else if (log.action === 'BIOMETRIC_TERMINAL_REGISTER' || log.action === 'BIOMETRIC_TERMINAL_UPDATE') {
        eventType = 'CONNECTION_PROBE';
        message = `${log.action === 'BIOMETRIC_TERMINAL_REGISTER' ? 'Registered' : 'Updated'} terminal ${details.name || matchedTerminal?.name || ''}.`.trim();
      }

      syncLogs.push({
        id: log.id,
        companyId,
        branchId: resolvedBranchId,
        branchName: branch?.name || 'Unassigned / Main Location',
        deviceId: logTerminalId || 'biometric-terminal',
        deviceName: matchedTerminal?.name || details.terminalName || details.name || 'Biometric Terminal',
        eventType,
        severity,
        punchTimeIso: typeof details.punchTimeIso === 'string' ? details.punchTimeIso : createdIso,
        syncedAtIso: createdIso,
        message,
        idempotencyKey: log.correlationId || log.id,
        recordsSynced,
        duplicatesSkipped,
      });
    }

    const punchHistory: DevicePunchHistoryItem[] = [];
    const inScopeChronologicalPunches: Array<{
      employeeId: string;
      inOutMode: PunchInOutMode;
      syncStatus: string;
      punchTimeIso: string;
    }> = [];
    let countedAuthorizedTerminalPunches = 0;

    for (const p of dayPunches as any[]) {
      const resolvedTerminalBranchId =
        terminalBranchMap.get(p.terminalId) ||
        (p.terminal?.branchId && branchById.has(p.terminal.branchId)
          ? p.terminal.branchId
          : unassignedBranchId);

      if (allowedScopeSet && !allowedScopeSet.has(resolvedTerminalBranchId)) {
        continue;
      }

      countedAuthorizedTerminalPunches++;

      const empHomeBranchId =
        p.matchedEmployee?.branchId ??
        (p.matchedEmployeeId ? employeeBranchMap.get(p.matchedEmployeeId) ?? null : null);

      if (
        p.matchedEmployeeId &&
        !employeeBranchMap.has(p.matchedEmployeeId) &&
        empHomeBranchId &&
        branchById.has(empHomeBranchId)
      ) {
        employeeBranchMap.set(p.matchedEmployeeId, empHomeBranchId);
      }

      const inOutMode: PunchInOutMode = p.attendanceEvent?.inOutMode ?? p.inOutMode;
      const punchIso = p.punchTime instanceof Date ? p.punchTime.toISOString() : new Date(p.punchTime).toISOString();

      // Policy #1 & PII Safety: Visiting-branch administrators (and branch-scoped views) must NEVER
      // receive visiting/unassigned employees' ID, code, name, photo, phone, or enrollment ID.
      if (!scope.isCompanyWide) {
        if (
          !p.matchedEmployeeId ||
          !empHomeBranchId ||
          !allowedScopeSet?.has(empHomeBranchId)
        ) {
          continue;
        }
      }

      const branch = branchById.get(resolvedTerminalBranchId);
      punchHistory.push({
        id: p.id,
        companyId,
        branchId: resolvedTerminalBranchId,
        branchName: branch?.name || 'Unassigned / Main Location',
        deviceId: p.terminalId,
        deviceName: p.terminal?.name || 'Biometric Terminal',
        employeeId: p.matchedEmployeeId,
        employeeCode: p.matchedEmployee?.employeeCode ?? null,
        employeeName: p.matchedEmployee?.fullName ?? null,
        userEnrollmentId: p.userEnrollmentId,
        punchTime: punchIso,
        inOutMode,
        verifyType: p.verifyType,
        syncStatus: p.syncStatus,
        idempotencyKey: p.idempotencyKey,
      });

      if (p.matchedEmployeeId && p.syncStatus !== 'IGNORED' && p.syncStatus !== 'ERROR') {
        inScopeChronologicalPunches.push({
          employeeId: p.matchedEmployeeId,
          inOutMode,
          syncStatus: p.syncStatus,
          punchTimeIso: punchIso,
        });
      }
    }

    // Resolve single canonical report-date branch + check-in/out + earliest check-in instant per unique employee
    // strictly by the employee's HOME branch (`employeeBranchMap`), never re-attributing to a visited terminal branch.
    const attendanceByEmployeeId = new Map<string, any>();
    const earliestCheckInByEmp = new Map<string, Date>();
    const checkedInEmployeeIds = new Set<string>();
    const checkedOutEmployeeIds = new Set<string>();

    for (const att of dayAttendances as any[]) {
      if (!att.employeeId) continue;
      if (!employeeBranchMap.has(att.employeeId) && att.employee?.branchId && branchById.has(att.employee.branchId)) {
        employeeBranchMap.set(att.employeeId, att.employee.branchId);
      }
      const homeBranch = employeeBranchMap.get(att.employeeId);
      if (allowedScopeSet && (!homeBranch || !allowedScopeSet.has(homeBranch))) {
        continue;
      }
      attendanceByEmployeeId.set(att.employeeId, att);
      if (att.checkIn) {
        checkedInEmployeeIds.add(att.employeeId);
        const dt = new Date(att.checkIn);
        const prev = earliestCheckInByEmp.get(att.employeeId);
        if (!prev || dt.getTime() < prev.getTime()) {
          earliestCheckInByEmp.set(att.employeeId, dt);
        }
      }
      if (att.checkOut) {
        checkedOutEmployeeIds.add(att.employeeId);
      }
    }

    // Iterate chronological order (oldest -> newest) for in-scope employees only
    for (let i = inScopeChronologicalPunches.length - 1; i >= 0; i--) {
      const p = inScopeChronologicalPunches[i];
      if (allowedScopeSet) {
        const homeBranch = employeeBranchMap.get(p.employeeId);
        if (!homeBranch || !allowedScopeSet.has(homeBranch)) {
          continue;
        }
      }
      const punchTimeDate = new Date(p.punchTimeIso);
      if (p.inOutMode === 'CHECK_IN' || p.inOutMode === 'BREAK_IN') {
        checkedInEmployeeIds.add(p.employeeId);
        const prev = earliestCheckInByEmp.get(p.employeeId);
        if (!prev || punchTimeDate.getTime() < prev.getTime()) {
          earliestCheckInByEmp.set(p.employeeId, punchTimeDate);
        }
      } else if (p.inOutMode === 'CHECK_OUT') {
        checkedOutEmployeeIds.add(p.employeeId);
      }
    }

    const resolveEmployeeReportBranch = (empId: string): string => {
      const empBranch = employeeBranchMap.get(empId);
      if (empBranch && branchById.has(empBranch)) {
        return empBranch;
      }
      return unassignedBranchId;
    };

    const checkedInIdsByBranch = new Map<string, Set<string>>();
    const checkedOutIdsByBranch = new Map<string, Set<string>>();
    const lateIdsByBranch = new Map<string, Set<string>>();

    for (const empId of checkedInEmployeeIds) {
      const bId = resolveEmployeeReportBranch(empId);
      if (!isUnrestrictedCompanyWide && bId === unassignedBranchId) continue;
      if (allowedScopeSet && !allowedScopeSet.has(bId)) continue;
      if (!checkedInIdsByBranch.has(bId)) checkedInIdsByBranch.set(bId, new Set());
      checkedInIdsByBranch.get(bId)!.add(empId);
    }
    for (const empId of checkedOutEmployeeIds) {
      const bId = resolveEmployeeReportBranch(empId);
      if (!isUnrestrictedCompanyWide && bId === unassignedBranchId) continue;
      if (allowedScopeSet && !allowedScopeSet.has(bId)) continue;
      if (!checkedOutIdsByBranch.has(bId)) checkedOutIdsByBranch.set(bId, new Set());
      checkedOutIdsByBranch.get(bId)!.add(empId);
    }

    // Policy-aware late arrival count per branch (preserving Attendance.lateMinutes === 0 in attendance/payroll)
    const policyRevsByEmployee = await WorkPolicyService.listRevisionsForEmployees(
      companyId,
      Array.from(checkedInEmployeeIds),
      prisma,
      {
        startDate: new Date(`${reportDate}T00:00:00.000Z`),
        endDate: new Date(`${reportDate}T23:59:59.999Z`),
      }
    );

    for (const empId of checkedInEmployeeIds) {
      const att = attendanceByEmployeeId.get(empId);
      if (att && (att.status === 'ABSENT' || att.status === 'ON_LEAVE')) {
        continue;
      }
      const earliestCheckIn = earliestCheckInByEmp.get(empId);
      if (!earliestCheckIn) continue;

      const emp = employeeById.get(empId);
      const policy = WorkPolicyService.resolvePolicyForDate({
        date: reportDate,
        employee: {
          shiftId: emp?.shiftId ?? att?.shiftId ?? null,
          shift: emp?.shift ?? att?.shift ?? null,
          dailyWorkingHours: emp?.dailyWorkingHours ?? null,
          monthlyLeaveAllowance: emp?.monthlyLeaveAllowance ?? null,
        },
        revisions: policyRevsByEmployee.get(empId) || [],
        attendanceShiftOverride: att?.shift ?? null,
      });

      const shiftStart = policy.shift?.startTime;
      if (!shiftStart || !/^\d{2}:\d{2}$/.test(shiftStart.trim())) {
        continue;
      }

      const shiftStartMs = new Date(
        localDateTimeToUtcIso(reportDate, `${shiftStart.trim()}:00`, timezone)
      ).getTime();
      if (Number.isNaN(shiftStartMs)) continue;

      const graceMinutes = Math.max(0, Number(policy.shift?.graceMinutes) || 0);
      const graceDeadlineMs = shiftStartMs + graceMinutes * 60_000;

      if (earliestCheckIn.getTime() > graceDeadlineMs) {
        const bId = resolveEmployeeReportBranch(empId);
        if (!isUnrestrictedCompanyWide && bId === unassignedBranchId) continue;
        if (allowedScopeSet && !allowedScopeSet.has(bId)) continue;
        if (!lateIdsByBranch.has(bId)) lateIdsByBranch.set(bId, new Set());
        lateIdsByBranch.get(bId)!.add(empId);
      }
    }

    const attendanceReports: BranchAttendanceReportRow[] = branches.map((b) => {
      const onlineCount = onlineSnapshot.items.filter((e) => e.branchId === b.id).length;
      const bridge = bridgeMap.get(`bridge-${b.id}`);
      const assigned = assignedCountByBranch.get(b.id) ?? 0;
      const checkedInCount = checkedInIdsByBranch.get(b.id)?.size ?? 0;
      const checkedOutCount = checkedOutIdsByBranch.get(b.id)?.size ?? 0;
      const lateCount = lateIdsByBranch.get(b.id)?.size ?? 0;
      return {
        branchId: b.id,
        branchCode: b.code,
        branchName: b.name,
        reportDate,
        totalAssignedEmployees: assigned,
        currentlyOnlineCount: onlineCount,
        checkedInTodayCount: checkedInCount,
        checkedOutCount,
        lateCount,
        duplicatesSuppressedCount: bridge?.duplicatesBlockedToday ?? 0,
        offlineQueuedCount: bridge?.offlineQueueCount ?? 0,
      };
    });

    const inScope = (branchId: string | null | undefined): boolean => {
      if (!allowedScopeSet) return true;
      return typeof branchId === 'string' && allowedScopeSet.has(branchId);
    };

    const scopedBranches = allowedScopeSet
      ? branches.filter((b) => inScope(b.id))
      : branches;

    const matchingPunchHistory = (
      allowedScopeSet ? punchHistory.filter((p) => inScope(p.branchId)) : punchHistory
    ).sort((a, b) => new Date(b.punchTime).getTime() - new Date(a.punchTime).getTime());

    const punchHistoryTotal = !scope.isCompanyWide
      ? countedAuthorizedTerminalPunches
      : matchingPunchHistory.length;

    return {
      companyId,
      timezone,
      reportDate,
      branches: scopedBranches,
      devices: allowedScopeSet ? devices.filter((d) => inScope(d.branchId)) : devices,
      bridgeAgents: allowedScopeSet
        ? Array.from(bridgeMap.values()).filter((a) => inScope(a.branchId))
        : Array.from(bridgeMap.values()),
      syncLogs: (allowedScopeSet ? syncLogs.filter((l) => inScope(l.branchId)) : syncLogs).sort(
        (a, b) => new Date(b.punchTimeIso).getTime() - new Date(a.punchTimeIso).getTime()
      ),
      punchHistory: matchingPunchHistory.slice(0, SUMMARY_PUNCH_HISTORY_LIMIT),
      punchHistoryTotal,
      onlineEmployees: allowedScopeSet
        ? onlineSnapshot.items.filter((e) => inScope(e.branchId))
        : onlineSnapshot.items,
      attendanceReports: allowedScopeSet
        ? attendanceReports.filter((r) => inScope(r.branchId))
        : attendanceReports,
      loadedAtIso: new Date().toISOString(),
    };
  }
}
