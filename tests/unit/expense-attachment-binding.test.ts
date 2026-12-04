import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { ReceiptStorageService } from '../../src/server/services/receipt-storage.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { AuthUser, ExpenseClaimStatus } from '../../src/shared/types.js';

vi.mock('../../src/server/services/audit.service.js', () => ({
  AuditService: {
    log: vi.fn().mockResolvedValue(undefined),
  },
}));

interface MockAttachment {
  id: string;
  companyId: string;
  claimId: string | null;
  fileName: string;
  storageKey: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  uploadedByUserId: string;
  createdAt: Date;
}

interface MockClaim {
  id: string;
  companyId: string;
  claimNumber: string;
  employeeId: string;
  title: string;
  description: string | null;
  originalExpenseDate: Date;
  currency: string;
  totalAmount: any;
  status: ExpenseClaimStatus;
  managerId: string | null;
  createdAt: Date;
  updatedAt: Date;
  lines: any[];
  events: any[];
}

describe('D-6 Regression: Expense Attachment Ownership, Anti-Hijacking & Concurrent Binding', () => {
  const COMPANY_A = '11111111-1111-4111-8111-111111111111';
  const COMPANY_B = '22222222-2222-4222-8222-222222222222';

  const EMP_A_USER_ID = 'aaaa1111-1111-4111-8111-111111111111';
  const EMP_A_ID = 'eeee1111-1111-4111-8111-111111111111';

  const EMP_B_USER_ID = 'bbbb2222-2222-4222-8222-222222222222';
  const EMP_B_ID = 'eeee2222-2222-4222-8222-222222222222';

  const ADMIN_USER_ID = 'cccc3333-3333-4333-8333-333333333333';
  const ADMIN_EMP_ID = 'eeee3333-3333-4333-8333-333333333333';

  const OTHER_CO_USER_ID = 'dddd4444-4444-4444-8444-444444444444';

  const empAActor: AuthUser = {
    id: EMP_A_USER_ID,
    userId: EMP_A_USER_ID,
    companyId: COMPANY_A,
    email: 'alice@company-a.local',
    fullName: 'Alice Employee',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  const adminActor: AuthUser = {
    id: ADMIN_USER_ID,
    userId: ADMIN_USER_ID,
    companyId: COMPANY_A,
    email: 'admin@company-a.local',
    fullName: 'Company A Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const superAdminActor: AuthUser = {
    id: ADMIN_USER_ID,
    userId: ADMIN_USER_ID,
    companyId: COMPANY_A,
    email: 'superadmin@company-a.local',
    fullName: 'Company A Super Admin',
    role: 'SUPER_ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const ATT_OWN_1 = 'f1111111-1111-4111-8111-111111111101';
  const ATT_DOES_NOT_EXIST = 'f1111111-1111-4111-8111-111111111102';
  const ATT_COMPANY_B = 'f2222222-2222-4222-8222-222222222203';
  const ATT_BOB_UNATTACHED = 'f1111111-1111-4111-8111-111111111104';
  const ATT_IN_OTHER_DRAFT = 'f1111111-1111-4111-8111-111111111105';
  const ATT_EXISTING = 'f1111111-1111-4111-8111-111111111106';
  const ATT_NEW_OWN = 'f1111111-1111-4111-8111-111111111107';
  const ATT_RACE = 'f1111111-1111-4111-8111-111111111108';
  const ATT_EMP_UNATTACHED = 'f1111111-1111-4111-8111-111111111109';
  const ATT_ADMIN_UNATTACHED = 'f1111111-1111-4111-8111-111111111110';
  const ATT_PAID_LOCKED = 'f1111111-1111-4111-8111-111111111111';
  const ATT_VICTIM_BY_STATUS: Record<string, string> = {
    SUBMITTED: 'f1111111-1111-4111-8111-111111111121',
    MANAGER_APPROVED: 'f1111111-1111-4111-8111-111111111122',
    ACCOUNTS_APPROVED: 'f1111111-1111-4111-8111-111111111123',
    PAID: 'f1111111-1111-4111-8111-111111111124',
  };

  let employees: Array<{ id: string; companyId: string; userId: string; fullName: string; employeeCode: string; department: null }>;
  let claims: Map<string, MockClaim>;
  let attachments: Map<string, MockAttachment>;
  let claimSeq: number;

  let expenseClaimCreateSpy: any;
  let expenseClaimLineDeleteManySpy: any;
  let expenseClaimLineCreateManySpy: any;
  let attachmentFindManySpy: any;
  let attachmentUpdateManySpy: any;

  function makeAttachment(overrides: Partial<MockAttachment> & { id: string }): MockAttachment {
    return {
      companyId: COMPANY_A,
      claimId: null,
      fileName: `${overrides.id}.pdf`,
      storageKey: `${overrides.id}_receipt.pdf`,
      mimeType: 'application/pdf',
      fileSizeBytes: 1024,
      sha256Hash: 'a'.repeat(64),
      uploadedByUserId: EMP_A_USER_ID,
      createdAt: new Date('2026-06-10T00:00:00.000Z'),
      ...overrides,
    };
  }

  function makeClaim(overrides: Partial<MockClaim> & { id: string }): MockClaim {
    return {
      companyId: COMPANY_A,
      claimNumber: `EXP-2026-${overrides.id}`,
      employeeId: EMP_A_ID,
      title: 'Existing Claim',
      description: null,
      originalExpenseDate: new Date('2026-06-10T00:00:00.000Z'),
      currency: 'USD',
      totalAmount: '100.0000',
      status: 'DRAFT',
      managerId: null,
      createdAt: new Date('2026-06-10T00:00:00.000Z'),
      updatedAt: new Date('2026-06-10T00:00:00.000Z'),
      lines: [],
      events: [],
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    claimSeq = 1;

    employees = [
      { id: EMP_A_ID, companyId: COMPANY_A, userId: EMP_A_USER_ID, fullName: 'Alice Employee', employeeCode: 'EMP-A', department: null },
      { id: EMP_B_ID, companyId: COMPANY_A, userId: EMP_B_USER_ID, fullName: 'Bob Colleague', employeeCode: 'EMP-B', department: null },
      { id: ADMIN_EMP_ID, companyId: COMPANY_A, userId: ADMIN_USER_ID, fullName: 'Company A Admin', employeeCode: 'ADM-1', department: null },
    ];
    claims = new Map();
    attachments = new Map();

    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => ({
      formattedNumber: `EXP-2026-${String(claimSeq++).padStart(5, '0')}`,
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const { companyId, userId, id } = args?.where || {};
      return (
        employees.find(
          (e) =>
            (!companyId || e.companyId === companyId) &&
            (!userId || e.userId === userId) &&
            (!id || e.id === id)
        ) || null
      ) as any;
    }) as any);

    vi.spyOn(prisma.expenseClaim, 'findUnique').mockImplementation((async (args: any) => {
      const c = claims.get(args?.where?.id);
      if (!c) return null;
      const emp = employees.find((e) => e.id === c.employeeId) || null;
      const linkedAtts = Array.from(attachments.values()).filter((a) => a.claimId === c.id);
      return {
        ...c,
        employee: emp,
        manager: null,
        managerApprovedBy: null,
        accountsApprovedBy: null,
        paidBy: null,
        payableLedger: null,
        bankAccount: null,
        bankLedger: null,
        attachments: linkedAtts,
        lines: c.lines.map((l) => ({
          ...l,
          expenseLedger: null,
          attachment: l.attachmentId ? attachments.get(l.attachmentId) || null : null,
        })),
        events: c.events.map((ev) => ({
          ...ev,
          actorUser: { fullName: 'Actor' },
        })),
      } as any;
    }) as any);

    expenseClaimCreateSpy = vi.spyOn(prisma.expenseClaim, 'create').mockImplementation((async (args: any) => {
      const id = `claim-created-${claimSeq++}`;
      const lineInputs = args?.data?.lines?.create || [];
      const created: MockClaim = {
        id,
        companyId: args.data.companyId,
        claimNumber: args.data.claimNumber,
        employeeId: args.data.employeeId,
        title: args.data.title,
        description: args.data.description,
        originalExpenseDate: args.data.originalExpenseDate,
        currency: args.data.currency,
        totalAmount: args.data.totalAmount,
        status: args.data.status,
        managerId: args.data.managerId,
        createdAt: new Date(),
        updatedAt: new Date(),
        lines: lineInputs.map((l: any, idx: number) => ({
          id: `line-${id}-${idx}`,
          claimId: id,
          ...l,
        })),
        events: [],
      };
      claims.set(id, created);
      return created as any;
    }) as any);

    vi.spyOn(prisma.expenseClaim, 'updateMany').mockImplementation((async (args: any) => {
      const { id, companyId, status } = args?.where || {};
      const c = claims.get(id);
      if (!c || (companyId && c.companyId !== companyId) || (status && c.status !== status)) {
        return { count: 0 } as any;
      }
      Object.assign(c, args.data, { updatedAt: new Date() });
      return { count: 1 } as any;
    }) as any);

    expenseClaimLineDeleteManySpy = vi.spyOn(prisma.expenseClaimLine, 'deleteMany').mockImplementation((async (args: any) => {
      const c = claims.get(args?.where?.claimId);
      if (c) {
        const prev = c.lines.length;
        c.lines = [];
        return { count: prev } as any;
      }
      return { count: 0 } as any;
    }) as any);

    expenseClaimLineCreateManySpy = vi.spyOn(prisma.expenseClaimLine, 'createMany').mockImplementation((async (args: any) => {
      const rows = args?.data || [];
      if (rows.length > 0) {
        const c = claims.get(rows[0].claimId);
        if (c) {
          c.lines = rows.map((r: any, idx: number) => ({ id: `line-upd-${idx}`, ...r }));
        }
      }
      return { count: rows.length } as any;
    }) as any);

    vi.spyOn(prisma.expenseClaimEvent, 'create').mockImplementation((async (args: any) => {
      const c = claims.get(args?.data?.claimId);
      const ev = { id: `ev-${Date.now()}`, createdAt: new Date(), ...args.data };
      if (c) c.events.push(ev);
      return ev as any;
    }) as any);

    attachmentFindManySpy = vi.spyOn(prisma.expenseClaimAttachment, 'findMany').mockImplementation((async (args: any) => {
      const ids: string[] = args?.where?.id?.in || [];
      const companyId = args?.where?.companyId;
      return Array.from(attachments.values()).filter(
        (a) => ids.includes(a.id) && (!companyId || a.companyId === companyId)
      ) as any;
    }) as any);

    vi.spyOn(prisma.expenseClaimAttachment, 'findUnique').mockImplementation((async (args: any) => {
      const a = attachments.get(args?.where?.id);
      if (!a) return null;
      const c = a.claimId ? claims.get(a.claimId) || null : null;
      return {
        ...a,
        claim: c ? { employeeId: c.employeeId, managerId: c.managerId, status: c.status } : null,
      } as any;
    }) as any);

    attachmentUpdateManySpy = vi.spyOn(prisma.expenseClaimAttachment, 'updateMany').mockImplementation((async (args: any) => {
      const ids: string[] = args?.where?.id?.in || [];
      const companyId = args?.where?.companyId;
      const requireNullClaim = args?.where?.claimId === null;
      let count = 0;
      for (const id of ids) {
        const att = attachments.get(id);
        if (!att) continue;
        if (companyId && att.companyId !== companyId) continue;
        if (requireNullClaim && att.claimId !== null) continue;
        att.claimId = args.data.claimId;
        count += 1;
      }
      return { count } as any;
    }) as any);

    // Transactional rollback simulation for in-memory store
    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
      const claimsSnapshot = new Map(
        Array.from(claims.entries()).map(([k, v]) => [k, { ...v, lines: [...v.lines], events: [...v.events] }])
      );
      const attachmentsSnapshot = new Map(
        Array.from(attachments.entries()).map(([k, v]) => [k, { ...v }])
      );
      try {
        return await cb(prisma);
      } catch (err) {
        claims = claimsSnapshot;
        attachments = attachmentsSnapshot;
        throw err;
      }
    }) as any);
  });

  it('1. allows an EMPLOYEE to link their own unattached receipt (including deduplicating duplicate line references)', async () => {
    attachments.set(ATT_OWN_1, makeAttachment({ id: ATT_OWN_1, uploadedByUserId: EMP_A_USER_ID, claimId: null }));

    const result = await ExpenseClaimService.createClaim(empAActor, {
      title: 'Airport Taxi & Toll',
      originalExpenseDate: '2026-06-10',
      lines: [
        { category: 'TRAVEL', description: 'Taxi fare', expenseDate: '2026-06-10', amount: 45, attachmentId: ATT_OWN_1 },
        { category: 'TRAVEL', description: 'Airport toll', expenseDate: '2026-06-10', amount: 10, attachmentId: ATT_OWN_1 },
      ],
    });

    expect(result.status).toBe('DRAFT');
    expect(attachments.get(ATT_OWN_1)?.claimId).toBe(result.id);
    expect(attachmentUpdateManySpy).toHaveBeenCalledWith({
      where: {
        id: { in: [ATT_OWN_1] },
        companyId: COMPANY_A,
        claimId: null,
      },
      data: { claimId: result.id },
    });
  });

  it('2. rejects a non-existent attachment ID with controlled 404 before inserting any claim or line', async () => {
    await expect(
      ExpenseClaimService.createClaim(empAActor, {
        title: 'Missing Receipt Claim',
        originalExpenseDate: '2026-06-10',
        lines: [
          { category: 'MEALS', description: 'Lunch', expenseDate: '2026-06-10', amount: 25, attachmentId: ATT_DOES_NOT_EXIST },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringContaining('not found in this company'),
    });

    expect(expenseClaimCreateSpy).not.toHaveBeenCalled();
    expect(claims.size).toBe(0);
  });

  it('3. rejects a cross-company attachment ID with controlled 404 and leaves the foreign attachment untouched', async () => {
    attachments.set(
      ATT_COMPANY_B,
      makeAttachment({ id: ATT_COMPANY_B, companyId: COMPANY_B, uploadedByUserId: OTHER_CO_USER_ID, claimId: null })
    );

    await expect(
      ExpenseClaimService.createClaim(empAActor, {
        title: 'Cross-Tenant Attempt',
        originalExpenseDate: '2026-06-10',
        lines: [
          { category: 'TRAVEL', description: 'Flight', expenseDate: '2026-06-10', amount: 400, attachmentId: ATT_COMPANY_B },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 404 });

    expect(expenseClaimCreateSpy).not.toHaveBeenCalled();
    expect(attachments.get(ATT_COMPANY_B)?.claimId).toBeNull();
  });

  it('4. rejects attaching another employee unattached receipt for an EMPLOYEE actor on both createClaim and updateClaim', async () => {
    attachments.set(
      ATT_BOB_UNATTACHED,
      makeAttachment({ id: ATT_BOB_UNATTACHED, uploadedByUserId: EMP_B_USER_ID, claimId: null })
    );

    // 4a. createClaim rejected with 403
    await expect(
      ExpenseClaimService.createClaim(empAActor, {
        title: 'Bob Receipt Hijack Create',
        originalExpenseDate: '2026-06-10',
        lines: [
          { category: 'MEALS', description: 'Dinner', expenseDate: '2026-06-10', amount: 60, attachmentId: ATT_BOB_UNATTACHED },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('uploaded by another user'),
    });

    expect(expenseClaimCreateSpy).not.toHaveBeenCalled();
    expect(attachments.get(ATT_BOB_UNATTACHED)?.claimId).toBeNull();

    // 4b. updateClaim on own DRAFT claim also rejected with 403 before deleting existing lines
    claims.set(
      'claim-alice-draft',
      makeClaim({
        id: 'claim-alice-draft',
        employeeId: EMP_A_ID,
        status: 'DRAFT',
        lines: [{ id: 'line-orig', claimId: 'claim-alice-draft', amount: 20, attachmentId: null }],
      })
    );

    await expect(
      ExpenseClaimService.updateClaim(empAActor, 'claim-alice-draft', {
        lines: [
          { category: 'MEALS', description: 'Dinner', expenseDate: '2026-06-10', amount: 60, attachmentId: ATT_BOB_UNATTACHED },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(expenseClaimLineDeleteManySpy).not.toHaveBeenCalled();
    expect(expenseClaimLineCreateManySpy).not.toHaveBeenCalled();
    expect(attachments.get(ATT_BOB_UNATTACHED)?.claimId).toBeNull();
  });

  it('5. rejects linking an attachment already linked to another DRAFT claim', async () => {
    claims.set('claim-bob-draft', makeClaim({ id: 'claim-bob-draft', employeeId: EMP_B_ID, status: 'DRAFT' }));
    attachments.set(
      ATT_IN_OTHER_DRAFT,
      makeAttachment({ id: ATT_IN_OTHER_DRAFT, uploadedByUserId: EMP_A_USER_ID, claimId: 'claim-bob-draft' })
    );

    await expect(
      ExpenseClaimService.createClaim(empAActor, {
        title: 'Duplicate Attachment Across Drafts',
        originalExpenseDate: '2026-06-10',
        lines: [
          { category: 'TRAVEL', description: 'Cab', expenseDate: '2026-06-10', amount: 30, attachmentId: ATT_IN_OTHER_DRAFT },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('already linked to another expense claim'),
    });

    expect(expenseClaimCreateSpy).not.toHaveBeenCalled();
    expect(attachments.get(ATT_IN_OTHER_DRAFT)?.claimId).toBe('claim-bob-draft');
  });

  it('6. blocks hijacking attachments linked to SUBMITTED, MANAGER_APPROVED, ACCOUNTS_APPROVED, or PAID claims and preserves receipt download denial', async () => {
    const protectedStatuses: ExpenseClaimStatus[] = ['SUBMITTED', 'MANAGER_APPROVED', 'ACCOUNTS_APPROVED', 'PAID'];

    for (const status of protectedStatuses) {
      const victimClaimId = `claim-victim-${status.toLowerCase()}`;
      const victimAttId = ATT_VICTIM_BY_STATUS[status];

      claims.set(victimClaimId, makeClaim({ id: victimClaimId, employeeId: EMP_B_ID, status }));
      attachments.set(
        victimAttId,
        makeAttachment({ id: victimAttId, uploadedByUserId: EMP_B_USER_ID, claimId: victimClaimId })
      );

      await expect(
        ExpenseClaimService.createClaim(empAActor, {
          title: `Hijack ${status}`,
          originalExpenseDate: '2026-06-10',
          lines: [
            { category: 'LODGING', description: 'Hotel', expenseDate: '2026-06-10', amount: 500, attachmentId: victimAttId },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409 });

      // Attachment must still belong to victimClaimId and Alice must still be denied download access
      expect(attachments.get(victimAttId)?.claimId).toBe(victimClaimId);
      await expect(ReceiptStorageService.getReceiptFile(empAActor, victimAttId)).rejects.toMatchObject({
        statusCode: 403,
      });
    }
  });

  it('7. allows retaining an existing attachment linked to the same editable DRAFT claim while optionally binding a new unattached receipt', async () => {
    claims.set(
      'claim-alice-edit',
      makeClaim({
        id: 'claim-alice-edit',
        employeeId: EMP_A_ID,
        status: 'DRAFT',
        lines: [{ id: 'l-1', claimId: 'claim-alice-edit', amount: 50, attachmentId: ATT_EXISTING }],
      })
    );
    attachments.set(ATT_EXISTING, makeAttachment({ id: ATT_EXISTING, uploadedByUserId: EMP_A_USER_ID, claimId: 'claim-alice-edit' }));
    attachments.set(ATT_NEW_OWN, makeAttachment({ id: ATT_NEW_OWN, uploadedByUserId: EMP_A_USER_ID, claimId: null }));

    const updated = await ExpenseClaimService.updateClaim(empAActor, 'claim-alice-edit', {
      title: 'Updated Travel Claim',
      lines: [
        { category: 'TRAVEL', description: 'Flight', expenseDate: '2026-06-10', amount: 120, attachmentId: ATT_EXISTING },
        { category: 'MEALS', description: 'Airport Meal', expenseDate: '2026-06-10', amount: 30, attachmentId: ATT_NEW_OWN },
      ],
    });

    expect(updated.title).toBe('Updated Travel Claim');
    expect(attachments.get(ATT_EXISTING)?.claimId).toBe('claim-alice-edit');
    expect(attachments.get(ATT_NEW_OWN)?.claimId).toBe('claim-alice-edit');
    // Only the newly linked unattached receipt must be passed to conditional updateMany
    expect(attachmentUpdateManySpy).toHaveBeenCalledWith({
      where: {
        id: { in: [ATT_NEW_OWN] },
        companyId: COMPANY_A,
        claimId: null,
      },
      data: { claimId: 'claim-alice-edit' },
    });
  });

  it('8. safely rejects concurrent attachment binding when conditional updateMany count mismatches and rolls back', async () => {
    attachments.set(ATT_RACE, makeAttachment({ id: ATT_RACE, uploadedByUserId: EMP_A_USER_ID, claimId: null }));

    // Simulate another transaction claiming ATT_RACE between findMany and updateMany
    attachmentUpdateManySpy.mockResolvedValueOnce({ count: 0 });

    await expect(
      ExpenseClaimService.createClaim(empAActor, {
        title: 'Concurrent Race Claim',
        originalExpenseDate: '2026-06-10',
        lines: [
          { category: 'OFFICE_SUPPLIES', description: 'Printer ink', expenseDate: '2026-06-10', amount: 75, attachmentId: ATT_RACE },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('concurrently linked'),
    });

    // Transaction rolled back: no orphaned claim persisted
    expect(claims.size).toBe(0);
  });

  it('9. preserves supported ADMIN / SUPER_ADMIN draft management workflows while still blocking cross-claim and cross-company hijacking', async () => {
    claims.set(
      'claim-emp-draft',
      makeClaim({ id: 'claim-emp-draft', employeeId: EMP_A_ID, status: 'DRAFT' })
    );
    claims.set(
      'claim-emp-paid',
      makeClaim({ id: 'claim-emp-paid', employeeId: EMP_B_ID, status: 'PAID' })
    );
    attachments.set(
      ATT_EMP_UNATTACHED,
      makeAttachment({ id: ATT_EMP_UNATTACHED, uploadedByUserId: EMP_A_USER_ID, claimId: null })
    );
    attachments.set(
      ATT_ADMIN_UNATTACHED,
      makeAttachment({ id: ATT_ADMIN_UNATTACHED, uploadedByUserId: ADMIN_USER_ID, claimId: null })
    );
    attachments.set(
      ATT_PAID_LOCKED,
      makeAttachment({ id: ATT_PAID_LOCKED, uploadedByUserId: EMP_B_USER_ID, claimId: 'claim-emp-paid' })
    );

    // 9a. ADMIN can update employee's DRAFT claim and bind an unattached receipt uploaded by the employee or admin
    const updated = await ExpenseClaimService.updateClaim(adminActor, 'claim-emp-draft', {
      lines: [
        { category: 'TRAVEL', description: 'Train', expenseDate: '2026-06-10', amount: 55, attachmentId: ATT_EMP_UNATTACHED },
        { category: 'MEALS', description: 'Meal', expenseDate: '2026-06-10', amount: 20, attachmentId: ATT_ADMIN_UNATTACHED },
      ],
    });
    expect(updated.id).toBe('claim-emp-draft');
    expect(attachments.get(ATT_EMP_UNATTACHED)?.claimId).toBe('claim-emp-draft');
    expect(attachments.get(ATT_ADMIN_UNATTACHED)?.claimId).toBe('claim-emp-draft');

    // 9b. Even SUPER_ADMIN cannot hijack an attachment already linked to another PAID claim
    await expect(
      ExpenseClaimService.updateClaim(superAdminActor, 'claim-emp-draft', {
        lines: [
          { category: 'TRAVEL', description: 'Hijack attempt', expenseDate: '2026-06-10', amount: 99, attachmentId: ATT_PAID_LOCKED },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(attachments.get(ATT_PAID_LOCKED)?.claimId).toBe('claim-emp-paid');
  });

  it('10. rejects malformed UUID attachment IDs in createClaim with HTTP 400 before querying Prisma findMany or mutating state', async () => {
    attachments.set(ATT_OWN_1, makeAttachment({ id: ATT_OWN_1, uploadedByUserId: EMP_A_USER_ID, claimId: null }));

    const malformedIds = [
      'not-a-uuid',
      '12345',
      'f1111111-1111-4111-8111-11111111110g', // non-hex character
      'f1111111-1111-4111-8111-11111111110',  // too short
      'f1111111111141118111111111111101',     // missing hyphens
      'f1111111-1111-4111-8111-111111111101; DROP TABLE expense_claims;--',
    ];

    for (const badId of malformedIds) {
      await expect(
        ExpenseClaimService.createClaim(empAActor, {
          title: 'Malformed Attachment Create',
          originalExpenseDate: '2026-06-10',
          lines: [
            { category: 'TRAVEL', description: 'Valid receipt line', expenseDate: '2026-06-10', amount: 30, attachmentId: ATT_OWN_1 },
            { category: 'MEALS', description: 'Malformed receipt line', expenseDate: '2026-06-10', amount: 15, attachmentId: badId },
          ],
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('invalid UUID format'),
      });
    }

    expect(attachmentFindManySpy).not.toHaveBeenCalled();
    expect(expenseClaimCreateSpy).not.toHaveBeenCalled();
    expect(attachmentUpdateManySpy).not.toHaveBeenCalled();
    expect(claims.size).toBe(0);
    expect(attachments.get(ATT_OWN_1)?.claimId).toBeNull();
  });

  it('11. rejects malformed UUID attachment IDs in updateClaim with HTTP 400 before querying Prisma findMany and preserves existing claim, lines, and attachments', async () => {
    const originalLines = [
      { id: 'l-orig-1', claimId: 'claim-alice-malformed-upd', amount: 50, attachmentId: ATT_EXISTING },
    ];
    claims.set(
      'claim-alice-malformed-upd',
      makeClaim({
        id: 'claim-alice-malformed-upd',
        employeeId: EMP_A_ID,
        title: 'Original Draft Title',
        totalAmount: '50.0000',
        status: 'DRAFT',
        lines: originalLines,
      })
    );
    attachments.set(
      ATT_EXISTING,
      makeAttachment({ id: ATT_EXISTING, uploadedByUserId: EMP_A_USER_ID, claimId: 'claim-alice-malformed-upd' })
    );
    attachments.set(
      ATT_NEW_OWN,
      makeAttachment({ id: ATT_NEW_OWN, uploadedByUserId: EMP_A_USER_ID, claimId: null })
    );

    await expect(
      ExpenseClaimService.updateClaim(empAActor, 'claim-alice-malformed-upd', {
        title: 'Should Roll Back',
        lines: [
          { category: 'TRAVEL', description: 'Keep existing', expenseDate: '2026-06-10', amount: 50, attachmentId: ATT_EXISTING },
          { category: 'MEALS', description: 'New valid', expenseDate: '2026-06-10', amount: 20, attachmentId: ATT_NEW_OWN },
          { category: 'OTHER', description: 'Bad UUID', expenseDate: '2026-06-10', amount: 10, attachmentId: 'malformed-attachment-id' },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('invalid UUID format'),
    });

    expect(attachmentFindManySpy).not.toHaveBeenCalled();
    expect(expenseClaimLineDeleteManySpy).not.toHaveBeenCalled();
    expect(expenseClaimLineCreateManySpy).not.toHaveBeenCalled();
    expect(attachmentUpdateManySpy).not.toHaveBeenCalled();

    // Existing claim header, lines, and attachment bindings remain completely untouched
    const persisted = claims.get('claim-alice-malformed-upd');
    expect(persisted?.title).toBe('Original Draft Title');
    expect(persisted?.totalAmount).toBe('50.0000');
    expect(persisted?.lines).toHaveLength(1);
    expect(persisted?.lines[0].attachmentId).toBe(ATT_EXISTING);
    expect(attachments.get(ATT_EXISTING)?.claimId).toBe('claim-alice-malformed-upd');
    expect(attachments.get(ATT_NEW_OWN)?.claimId).toBeNull();
  });

  it('12. continues to allow lines with null, undefined, or blank attachmentId without invoking attachment queries', async () => {
    const created = await ExpenseClaimService.createClaim(empAActor, {
      title: 'No Receipt Claim',
      originalExpenseDate: '2026-06-10',
      lines: [
        { category: 'MEALS', description: 'Coffee', expenseDate: '2026-06-10', amount: 8, attachmentId: null },
        { category: 'TRAVEL', description: 'Bus fare', expenseDate: '2026-06-10', amount: 4, attachmentId: '   ' },
        { category: 'OTHER', description: 'Parking coin', expenseDate: '2026-06-10', amount: 2 },
      ],
    });

    expect(created.status).toBe('DRAFT');
    expect(attachmentFindManySpy).not.toHaveBeenCalled();
    expect(attachmentUpdateManySpy).not.toHaveBeenCalled();
  });
});
