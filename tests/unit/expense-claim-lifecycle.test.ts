import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { AuthUser, ExpenseClaimItem } from '../../src/shared/types.js';
import { prisma } from '../../src/server/db/client.js';

vi.mock('../../src/server/db/client.js', () => {
  return {
    prisma: {
      employee: {
        findFirst: vi.fn(),
      },
      accountLedger: {
        findFirst: vi.fn(),
        create: vi.fn(),
      },
      accountGroup: {
        findFirst: vi.fn(),
        create: vi.fn(),
      },
      fiscalPeriod: {
        findFirst: vi.fn(),
      },
      companySetting: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      expenseClaim: {
        create: vi.fn(),
        findUnique: vi.fn(),
        findMany: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        count: vi.fn(),
      },
      rolePermission: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      expenseClaimLine: {
        deleteMany: vi.fn(),
        createMany: vi.fn(),
      },
      expenseClaimAttachment: {
        updateMany: vi.fn(),
        findUnique: vi.fn(),
      },
      expenseClaimEvent: {
        create: vi.fn(),
      },
      $transaction: vi.fn(async (cb) => {
        return cb(prisma);
      }),
    },
  };
});

vi.mock('../../src/server/services/audit.service.js', () => ({
  AuditService: {
    log: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../src/server/services/document-sequence.service.js', () => ({
  DocumentSequenceService: {
    allocateNextNumber: vi.fn().mockResolvedValue({
      formattedNumber: 'EXP-2026-00001',
      sequenceNumber: 1,
      prefix: 'EXP',
      fiscalYear: '2026',
    }),
  },
}));

vi.mock('../../src/server/services/journal.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/services/journal.service.js')>();
  return {
    ...actual,
    JournalService: {
      createJournal: vi.fn().mockResolvedValue({
        id: 'mock-journal-uuid',
        voucherNumber: 'JV-2026-00001',
        status: 'POSTED',
      }),
    },
  };
});

describe('ExpenseClaimService - Lifecycle State Machine & Separation of Duties', () => {
  const companyId = '11111111-1111-1111-1111-111111111111';

  const employeeUser: AuthUser = {
    id: 'user-emp-01',
    userId: 'user-emp-01',
    companyId,
    email: 'alice@company.com',
    fullName: 'Alice Submitter',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  const managerUser: AuthUser = {
    id: 'user-mgr-01',
    userId: 'user-mgr-01',
    companyId,
    email: 'bob@company.com',
    fullName: 'Bob Manager',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const accountsUser: AuthUser = {
    id: 'user-acc-01',
    userId: 'user-acc-01',
    companyId,
    email: 'carol@company.com',
    fullName: 'Carol Accounts',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.expenseClaim.updateMany as any).mockResolvedValue({ count: 1 });
    (prisma.rolePermission.findUnique as any).mockResolvedValue(null);
  });

  it('1. should successfully create a DRAFT expense claim with itemized lines', async () => {
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      fullName: 'Alice Submitter',
      employeeCode: 'EMP-001',
      userId: employeeUser.id,
      companyId,
    });

    (prisma.fiscalPeriod.findFirst as any).mockResolvedValue({
      id: 'period-01',
      periodName: 'Jan 2026',
      status: 'OPEN',
      isLocked: false,
    });

    (prisma.expenseClaim.create as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      title: 'Sales Conference Trip',
      description: 'Flights and hotel',
      originalExpenseDate: new Date('2026-01-15'),
      currency: 'USD',
      totalAmount: 450.0,
      status: 'DRAFT',
      lines: [],
      attachments: [],
      events: [],
    });

    // Mock getClaimById call
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      title: 'Sales Conference Trip',
      description: 'Flights and hotel',
      originalExpenseDate: new Date('2026-01-15'),
      currency: 'USD',
      totalAmount: 450.0,
      status: 'DRAFT',
      lines: [
        {
          id: 'line-01',
          claimId: 'claim-01',
          companyId,
          category: 'TRAVEL',
          description: 'Flight to Chicago',
          expenseDate: new Date('2026-01-15'),
          amount: 350.0,
          merchant: 'United Airlines',
          expenseLedgerId: null,
          attachmentId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'line-02',
          claimId: 'claim-01',
          companyId,
          category: 'MEALS',
          description: 'Airport Lunch',
          expenseDate: new Date('2026-01-15'),
          amount: 100.0,
          merchant: 'Airport Diner',
          expenseLedgerId: null,
          attachmentId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      attachments: [],
      events: [
        {
          id: 'evt-01',
          claimId: 'claim-01',
          companyId,
          action: 'CREATED_DRAFT',
          fromStatus: null,
          toStatus: 'DRAFT',
          actorUserId: employeeUser.id,
          notes: 'Draft claim created',
          createdAt: new Date(),
          actorUser: { fullName: 'Alice Submitter' },
        },
      ],
      employee: {
        id: 'emp-01',
        fullName: 'Alice Submitter',
        employeeCode: 'EMP-001',
      },
    });

    const result = await ExpenseClaimService.createClaim(employeeUser, {
      title: 'Sales Conference Trip',
      description: 'Flights and hotel',
      originalExpenseDate: '2026-01-15',
      lines: [
        {
          category: 'TRAVEL',
          description: 'Flight to Chicago',
          expenseDate: '2026-01-15',
          amount: 350.0,
          merchant: 'United Airlines',
        },
        {
          category: 'MEALS',
          description: 'Airport Lunch',
          expenseDate: '2026-01-15',
          amount: 100.0,
          merchant: 'Airport Diner',
        },
      ],
      submitImmediately: false,
    });

    expect(result.claimNumber).toBe('EXP-2026-00001');
    expect(result.status).toBe('DRAFT');
    expect(result.totalAmount).toBe(450.0);
    expect(result.lines).toHaveLength(2);
  });

  it('2. should enforce separation of duties: Submitter CANNOT approve their own claim as Manager', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      status: 'SUBMITTED',
      employee: {
        id: 'emp-01',
        userId: employeeUser.id, // Alice is submitter
      },
    });

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });

    // Alice attempts to review her own claim as manager
    await expect(
      ExpenseClaimService.reviewAsManager(employeeUser, 'claim-01', { decision: 'APPROVE' })
    ).rejects.toThrow('Separation of Duties violation: Submitter cannot approve their own expense claim as manager.');
  });

  it('3. should allow designated Manager to approve a SUBMITTED claim into MANAGER_APPROVED', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      title: 'Sales Conference Trip',
      originalExpenseDate: new Date('2026-01-15'),
      currency: 'USD',
      totalAmount: 450.0,
      status: 'SUBMITTED',
      employee: {
        id: 'emp-01',
        userId: employeeUser.id, // Alice is submitter
        fullName: 'Alice Submitter',
        employeeCode: 'EMP-001',
      },
      lines: [],
      attachments: [],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-02',
      userId: managerUser.id, // Bob is manager
      companyId,
    });

    await ExpenseClaimService.reviewAsManager(managerUser, 'claim-01', {
      decision: 'APPROVE',
      reason: 'Approved for client meeting travel',
    });

    expect(prisma.expenseClaim.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'claim-01', companyId, status: 'SUBMITTED' }),
        data: expect.objectContaining({
          status: 'MANAGER_APPROVED',
          managerApprovedById: managerUser.id,
        }),
      })
    );
  });

  it('4. should enforce separation of duties: Manager who approved CANNOT perform Accounts approval', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      status: 'MANAGER_APPROVED',
      managerApprovedById: managerUser.id, // Bob approved as manager
      employee: {
        id: 'emp-01',
        userId: employeeUser.id,
      },
      lines: [],
    });

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-02',
      userId: managerUser.id,
      companyId,
    });

    // Bob attempts to also perform Accounts approval
    await expect(
      ExpenseClaimService.reviewAsAccounts(managerUser, 'claim-01', { decision: 'APPROVE' })
    ).rejects.toThrow('Separation of Duties violation: The manager who approved this claim cannot also perform Accounts approval.');
  });

  it('5. should enforce separation of duties: Submitter CANNOT disburse reimbursement payout', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      status: 'ACCOUNTS_APPROVED',
      payableLedgerId: 'ledger-payable-01',
      totalAmount: 450.0,
      employee: {
        id: 'emp-01',
        userId: employeeUser.id, // Alice
        fullName: 'Alice Submitter',
      },
    });

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });

    // Alice attempts to pay herself
    await expect(
      ExpenseClaimService.recordPayment(employeeUser, 'claim-01', {
        paymentMethod: 'BANK_TRANSFER',
      })
    ).rejects.toThrow('Separation of Duties violation: Submitter cannot disburse or record payout for their own expense claim.');
  });

  it('6. should reject review on claims not in the correct preceding state', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      status: 'DRAFT', // Still a draft
      employee: { id: 'emp-01', userId: employeeUser.id },
    });

    await expect(
      ExpenseClaimService.reviewAsManager(managerUser, 'claim-01', { decision: 'APPROVE' })
    ).rejects.toThrow('Manager review can only be performed on SUBMITTED claims. Current status: DRAFT.');
  });

  it('7. should return claim to DRAFT when returned for correction with notes', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      title: 'Sales Conference Trip',
      originalExpenseDate: new Date('2026-01-15'),
      currency: 'USD',
      totalAmount: 450.0,
      status: 'SUBMITTED',
      employee: { id: 'emp-01', userId: employeeUser.id, fullName: 'Alice', employeeCode: 'EMP-01' },
      lines: [],
      attachments: [],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-02',
      userId: managerUser.id,
      companyId,
    });

    await ExpenseClaimService.reviewAsManager(managerUser, 'claim-01', {
      decision: 'RETURN',
      reason: 'Please attach hotel receipt for night 2',
    });

    expect(prisma.expenseClaim.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'claim-01', companyId, status: 'SUBMITTED' }),
        data: expect.objectContaining({
          status: 'DRAFT',
          returnReason: 'Please attach hotel receipt for night 2',
        }),
      })
    );
  });

  it('8. should allow owner to update a DRAFT claim and reject editing a SUBMITTED claim', async () => {
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });

    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      title: 'Initial Draft',
      description: 'Original notes',
      originalExpenseDate: new Date('2026-01-15'),
      currency: 'USD',
      totalAmount: 100.0,
      status: 'DRAFT',
      managerId: null,
      employee: { id: 'emp-01', userId: employeeUser.id, fullName: 'Alice', employeeCode: 'EMP-01' },
      lines: [],
      attachments: [],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await ExpenseClaimService.updateClaim(employeeUser, 'claim-01', {
      title: 'Updated Draft Title',
      lines: [
        {
          category: 'MEALS',
          description: 'Team dinner',
          expenseDate: '2026-01-15',
          amount: 125.5,
        },
      ],
    });

    expect(prisma.expenseClaimLine.deleteMany).toHaveBeenCalledWith({ where: { claimId: 'claim-01' } });
    expect(prisma.expenseClaim.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'claim-01', companyId, status: 'DRAFT' }),
        data: expect.objectContaining({
          title: 'Updated Draft Title',
        }),
      })
    );

    // Attempt to update a SUBMITTED claim must fail
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      employeeId: 'emp-01',
      status: 'SUBMITTED',
      employee: { id: 'emp-01', userId: employeeUser.id },
    });

    await expect(
      ExpenseClaimService.updateClaim(employeeUser, 'claim-01', { title: 'Tampered' })
    ).rejects.toThrow('Only claims in DRAFT status can be modified. Current status is SUBMITTED.');
  });

  it('9. should allow cancelling DRAFT or SUBMITTED claims and reject cancelling PAID claims', async () => {
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });

    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      claimNumber: 'EXP-2026-00001',
      employeeId: 'emp-01',
      title: 'Draft Trip',
      originalExpenseDate: new Date('2026-01-15'),
      currency: 'USD',
      totalAmount: 100.0,
      status: 'SUBMITTED',
      employee: { id: 'emp-01', userId: employeeUser.id, fullName: 'Alice', employeeCode: 'EMP-01' },
      lines: [],
      attachments: [],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await ExpenseClaimService.cancelClaim(employeeUser, 'claim-01', 'Duplicate submission');

    expect(prisma.expenseClaim.updateMany).toHaveBeenCalledWith({
      where: { id: 'claim-01', companyId, status: 'SUBMITTED' },
      data: { status: 'CANCELLED' },
    });

    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-01',
      companyId,
      employeeId: 'emp-01',
      status: 'PAID',
      employee: { id: 'emp-01', userId: employeeUser.id },
    });

    await expect(ExpenseClaimService.cancelClaim(employeeUser, 'claim-01')).rejects.toThrow(
      'Cannot cancel claim with status PAID. Only DRAFT or SUBMITTED claims can be cancelled.'
    );
  });

  it('10. should reject claim creation when actor has no linked employee profile (no fallback hijacking)', async () => {
    (prisma.employee.findFirst as any).mockResolvedValue(null);

    await expect(
      ExpenseClaimService.createClaim(accountsUser, {
        title: 'Admin Claim Without Profile',
        originalExpenseDate: '2026-01-15',
        lines: [
          {
            category: 'TRAVEL',
            description: 'Taxi',
            expenseDate: '2026-01-15',
            amount: 25.0,
          },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('No employee record found for your user account'),
    });
  });

  it('11. should enforce manager assignment authorization and reject wrong or unassigned reviewers', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-assigned',
      companyId,
      claimNumber: 'EXP-2026-00002',
      employeeId: 'emp-01',
      managerId: 'emp-assigned-mgr',
      status: 'SUBMITTED',
      employee: { id: 'emp-01', userId: employeeUser.id, fullName: 'Alice' },
      lines: [],
      attachments: [],
      events: [],
    });

    // Different ADMIN whose employeeId !== emp-assigned-mgr
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-other-admin',
      userId: managerUser.id,
      companyId,
    });

    await expect(
      ExpenseClaimService.reviewAsManager(managerUser, 'claim-assigned', { decision: 'APPROVE' })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('assigned to a different reviewing manager'),
    });

    // EMPLOYEE without assignment on an unassigned claim
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-unassigned',
      companyId,
      employeeId: 'emp-01',
      managerId: null,
      status: 'SUBMITTED',
      employee: { id: 'emp-01', userId: employeeUser.id },
    });

    const otherEmployee: AuthUser = { ...employeeUser, id: 'user-emp-99', userId: 'user-emp-99' };
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-99',
      userId: 'user-emp-99',
      companyId,
    });

    await expect(
      ExpenseClaimService.reviewAsManager(otherEmployee, 'claim-unassigned', { decision: 'APPROVE' })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('explicitly assigned to them as manager'),
    });
  });

  it('12. should strictly enforce queue RBAC and employee scoping in listClaims', async () => {
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });
    (prisma.expenseClaim.findMany as any).mockResolvedValue([]);

    // EMPLOYEE cannot access accounts queue
    await expect(
      ExpenseClaimService.listClaims(employeeUser, { queue: 'accounts' })
    ).rejects.toMatchObject({ statusCode: 403 });

    // EMPLOYEE without EXPENSE:APPROVE cannot access manager queue
    await expect(
      ExpenseClaimService.listClaims(employeeUser, { queue: 'manager' })
    ).rejects.toMatchObject({ statusCode: 403 });

    // EMPLOYEE querying with another employeeId filter must stay locked to own employeeId
    await ExpenseClaimService.listClaims(employeeUser, { employeeId: 'emp-other-999' });
    expect(prisma.expenseClaim.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId,
          employeeId: 'emp-01',
        }),
      })
    );
  });

  it('13. should scope summary report strictly to actor employeeId for EMPLOYEE role', async () => {
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });
    (prisma.expenseClaim.findMany as any).mockResolvedValue([]);

    await ExpenseClaimService.getSummaryReport(employeeUser);

    expect(prisma.expenseClaim.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId, employeeId: 'emp-01' },
      })
    );

    // If EMPLOYEE has no employee record, return empty zero report without querying all company claims
    vi.clearAllMocks();
    (prisma.employee.findFirst as any).mockResolvedValue(null);
    const emptySummary = await ExpenseClaimService.getSummaryReport(employeeUser);
    expect(emptySummary.totalClaimsCount).toBe(0);
    expect(prisma.expenseClaim.findMany).not.toHaveBeenCalled();
  });

  it('14. should throw 409 Conflict when concurrent state transition returns updateMany count 0', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-race',
      companyId,
      claimNumber: 'EXP-2026-00088',
      employeeId: 'emp-01',
      status: 'SUBMITTED',
      employee: { id: 'emp-01', userId: employeeUser.id },
    });
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-02',
      userId: managerUser.id,
      companyId,
    });
    (prisma.expenseClaim.updateMany as any).mockResolvedValue({ count: 0 });

    await expect(
      ExpenseClaimService.reviewAsManager(managerUser, 'claim-race', { decision: 'APPROVE' })
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('concurrently'),
    });
  });

  // --------------------------------------------------------------------------
  // Phase 1 Regression Extensions: Submission, SoD, Ownership & State Guards
  // --------------------------------------------------------------------------
  it('15. should transition a valid DRAFT claim to SUBMITTED via submitClaim and record event', async () => {
    const draftClaim = {
      id: 'claim-submit-ok',
      companyId,
      claimNumber: 'EXP-2026-00101',
      employeeId: 'emp-01',
      title: 'Client Site Visit',
      description: 'Train and lunch',
      originalExpenseDate: new Date('2026-01-20T00:00:00.000Z'),
      currency: 'USD',
      totalAmount: 180.0,
      status: 'DRAFT',
      managerId: 'emp-02',
      employee: { id: 'emp-01', userId: employeeUser.id, fullName: 'Alice Submitter', employeeCode: 'EMP-001' },
      lines: [
        {
          id: 'line-sub-1',
          claimId: 'claim-submit-ok',
          companyId,
          category: 'TRAVEL',
          description: 'Train ticket',
          expenseDate: new Date('2026-01-20T00:00:00.000Z'),
          amount: 180.0,
          merchant: 'Rail Corp',
          expenseLedgerId: null,
          attachmentId: null,
          createdAt: new Date('2026-01-20T00:00:00.000Z'),
          updatedAt: new Date('2026-01-20T00:00:00.000Z'),
        },
      ],
      attachments: [],
      events: [],
      createdAt: new Date('2026-01-20T00:00:00.000Z'),
      updatedAt: new Date('2026-01-20T00:00:00.000Z'),
    };

    const submittedClaim = {
      ...draftClaim,
      status: 'SUBMITTED',
      returnReason: null,
      rejectionReason: null,
    };

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });
    (prisma.fiscalPeriod.findFirst as any).mockResolvedValue({
      id: 'fp-open',
      periodName: 'Jan 2026',
      status: 'OPEN',
      isLocked: false,
    });
    (prisma.expenseClaim.findUnique as any)
      .mockResolvedValueOnce(draftClaim)
      .mockResolvedValueOnce(submittedClaim);

    const result = await ExpenseClaimService.submitClaim(employeeUser, 'claim-submit-ok', 'corr-sub-1');

    expect(result.status).toBe('SUBMITTED');
    expect(prisma.expenseClaim.updateMany).toHaveBeenCalledWith({
      where: { id: 'claim-submit-ok', companyId, status: 'DRAFT' },
      data: { status: 'SUBMITTED', returnReason: null, rejectionReason: null },
    });
    expect(prisma.expenseClaimEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          claimId: 'claim-submit-ok',
          action: 'SUBMITTED',
          fromStatus: 'DRAFT',
          toStatus: 'SUBMITTED',
        }),
      })
    );
  });

  it('16. should reject submitting a DRAFT claim with zero itemized lines (400)', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-empty',
      companyId,
      claimNumber: 'EXP-2026-00102',
      employeeId: 'emp-01',
      originalExpenseDate: new Date('2026-01-20T00:00:00.000Z'),
      status: 'DRAFT',
      employee: { id: 'emp-01', userId: employeeUser.id },
      lines: [],
    });

    await expect(ExpenseClaimService.submitClaim(employeeUser, 'claim-empty')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/without any itemized lines/i),
    });

    expect(prisma.expenseClaim.updateMany).not.toHaveBeenCalled();
  });

  it('17. should reject submitting a DRAFT claim when the covering fiscal period is closed or locked (400)', async () => {
    const draftClaim = {
      id: 'claim-closed-fp',
      companyId,
      claimNumber: 'EXP-2026-00103',
      employeeId: 'emp-01',
      originalExpenseDate: new Date('2025-12-15T00:00:00.000Z'),
      status: 'DRAFT',
      employee: { id: 'emp-01', userId: employeeUser.id },
      lines: [{ id: 'line-1', amount: 50 }],
    };

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });
    (prisma.expenseClaim.findUnique as any).mockResolvedValue(draftClaim);
    (prisma.fiscalPeriod.findFirst as any).mockResolvedValue({
      id: 'fp-closed-2025',
      periodName: 'Dec 2025',
      status: 'CLOSED',
      isLocked: true,
    });

    await expect(ExpenseClaimService.submitClaim(employeeUser, 'claim-closed-fp')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/fiscal period "Dec 2025" is closed and locked/i),
    });

    expect(prisma.expenseClaim.updateMany).not.toHaveBeenCalled();
  });

  it('18. should reject non-owner EMPLOYEE attempting to submit another employee DRAFT claim (403)', async () => {
    const peerEmployee: AuthUser = {
      ...employeeUser,
      id: 'user-emp-peer',
      userId: 'user-emp-peer',
      email: 'peer@company.com',
      fullName: 'Peer Employee',
    };

    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-other-owner',
      companyId,
      claimNumber: 'EXP-2026-00104',
      employeeId: 'emp-01',
      originalExpenseDate: new Date('2026-01-20T00:00:00.000Z'),
      status: 'DRAFT',
      employee: { id: 'emp-01', userId: employeeUser.id },
      lines: [{ id: 'line-1', amount: 75 }],
    });
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-peer',
      userId: peerEmployee.id,
      companyId,
    });

    await expect(ExpenseClaimService.submitClaim(peerEmployee, 'claim-other-owner')).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/You can only submit your own expense claims/i),
    });

    expect(prisma.expenseClaim.updateMany).not.toHaveBeenCalled();
  });

  it('19. should reject concurrent submitClaim transition with 409 Conflict when updateMany count is 0', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-submit-race',
      companyId,
      claimNumber: 'EXP-2026-00105',
      employeeId: 'emp-01',
      originalExpenseDate: new Date('2026-01-20T00:00:00.000Z'),
      status: 'DRAFT',
      employee: { id: 'emp-01', userId: employeeUser.id },
      lines: [{ id: 'line-1', amount: 120 }],
    });
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });
    (prisma.fiscalPeriod.findFirst as any).mockResolvedValue({
      id: 'fp-open',
      periodName: 'Jan 2026',
      status: 'OPEN',
      isLocked: false,
    });
    (prisma.expenseClaim.updateMany as any).mockResolvedValue({ count: 0 });

    await expect(ExpenseClaimService.submitClaim(employeeUser, 'claim-submit-race')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/concurrently submitted or modified/i),
    });
  });

  it('20. should reject employee assigning themselves as approving manager on createClaim and updateClaim (400)', async () => {
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });

    await expect(
      ExpenseClaimService.createClaim(employeeUser, {
        title: 'Self-Assigned Manager Attempt',
        originalExpenseDate: '2026-01-20',
        managerId: 'emp-01',
        lines: [
          {
            category: 'TRAVEL',
            description: 'Cab fare',
            expenseDate: '2026-01-20',
            amount: 40,
          },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/cannot assign yourself as approving manager/i),
    });

    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-self-mgr-update',
      companyId,
      employeeId: 'emp-01',
      status: 'DRAFT',
      originalExpenseDate: new Date('2026-01-20T00:00:00.000Z'),
      totalAmount: 40,
      employee: { id: 'emp-01', userId: employeeUser.id },
    });

    await expect(
      ExpenseClaimService.updateClaim(employeeUser, 'claim-self-mgr-update', {
        managerId: 'emp-01',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/Submitter cannot be assigned as approving manager/i),
    });
  });

  it('21. should enforce separation of duties: Submitter CANNOT approve their own claim at Accounts stage (403)', async () => {
    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-self-accounts',
      companyId,
      claimNumber: 'EXP-2026-00106',
      employeeId: 'emp-01',
      status: 'MANAGER_APPROVED',
      managerApprovedById: managerUser.id,
      employee: { id: 'emp-01', userId: accountsUser.id, fullName: 'Carol Accounts' },
      lines: [{ id: 'line-1', amount: 200, category: 'MEALS', description: 'Client lunch' }],
    });
    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: accountsUser.id,
      companyId,
    });

    await expect(
      ExpenseClaimService.reviewAsAccounts(accountsUser, 'claim-self-accounts', { decision: 'APPROVE' })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/Submitter cannot perform accounts verification on their own expense claim/i),
    });
  });

  it('22. should reject peer EMPLOYEE viewing, editing, or cancelling another employee claim (403)', async () => {
    const peerEmployee: AuthUser = {
      ...employeeUser,
      id: 'user-emp-peer-2',
      userId: 'user-emp-peer-2',
      email: 'peer2@company.com',
      fullName: 'Peer Two',
    };

    const aliceDraftClaim = {
      id: 'claim-alice-private',
      companyId,
      claimNumber: 'EXP-2026-00107',
      employeeId: 'emp-01',
      managerId: 'emp-02', // Not peer
      title: 'Private Travel Claim',
      originalExpenseDate: new Date('2026-01-20T00:00:00.000Z'),
      currency: 'USD',
      totalAmount: 150,
      status: 'DRAFT',
      employee: { id: 'emp-01', userId: employeeUser.id, fullName: 'Alice Submitter', employeeCode: 'EMP-001' },
      lines: [],
      attachments: [],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-peer-2',
      userId: peerEmployee.id,
      companyId,
    });
    (prisma.expenseClaim.findUnique as any).mockResolvedValue(aliceDraftClaim);

    await expect(
      ExpenseClaimService.getClaimById(peerEmployee, 'claim-alice-private')
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/do not have permission to view this expense claim/i),
    });

    await expect(
      ExpenseClaimService.updateClaim(peerEmployee, 'claim-alice-private', { title: 'Tampered' })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/You can only modify your own expense claims/i),
    });

    await expect(
      ExpenseClaimService.cancelClaim(peerEmployee, 'claim-alice-private', 'Unauthorized cancel')
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/You can only cancel your own expense claims/i),
    });
  });

  it('23. should reject cross-tenant claim read and mutation operations with 404', async () => {
    const foreignAdmin: AuthUser = {
      id: 'user-foreign-admin',
      userId: 'user-foreign-admin',
      companyId: '99999999-9999-9999-9999-999999999999',
      email: 'admin@foreign.test',
      fullName: 'Foreign Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-tenant-a',
      companyId,
      claimNumber: 'EXP-2026-00108',
      employeeId: 'emp-01',
      status: 'DRAFT',
      employee: { id: 'emp-01', userId: employeeUser.id },
      lines: [{ id: 'line-1', amount: 100 }],
    });

    await expect(ExpenseClaimService.getClaimById(foreignAdmin, 'claim-tenant-a')).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringMatching(/Expense claim not found/i),
    });
    await expect(
      ExpenseClaimService.updateClaim(foreignAdmin, 'claim-tenant-a', { title: 'Cross-tenant edit' })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(ExpenseClaimService.submitClaim(foreignAdmin, 'claim-tenant-a')).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(ExpenseClaimService.cancelClaim(foreignAdmin, 'claim-tenant-a')).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      ExpenseClaimService.reviewAsManager(foreignAdmin, 'claim-tenant-a', { decision: 'APPROVE' })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      ExpenseClaimService.reviewAsAccounts(foreignAdmin, 'claim-tenant-a', { decision: 'APPROVE' })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      ExpenseClaimService.recordPayment(foreignAdmin, 'claim-tenant-a', { paymentMethod: 'BANK_TRANSFER' })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('24. should reject updateClaim in MANAGER_APPROVED, CREDITED_TO_LEDGER, ACCOUNTS_APPROVED, PAID, and REJECTED states (400)', async () => {
    const lockedStatuses = [
      'MANAGER_APPROVED',
      'CREDITED_TO_LEDGER',
      'ACCOUNTS_APPROVED',
      'PAID',
      'REJECTED',
    ] as const;

    (prisma.employee.findFirst as any).mockResolvedValue({
      id: 'emp-01',
      userId: employeeUser.id,
      companyId,
    });

    for (const status of lockedStatuses) {
      (prisma.expenseClaim.findUnique as any).mockResolvedValue({
        id: `claim-locked-${status}`,
        companyId,
        employeeId: 'emp-01',
        status,
        employee: { id: 'emp-01', userId: employeeUser.id },
      });

      await expect(
        ExpenseClaimService.updateClaim(employeeUser, `claim-locked-${status}`, {
          title: `Illegal edit in ${status}`,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: `Only claims in DRAFT status can be modified. Current status is ${status}.`,
      });
    }

    expect(prisma.expenseClaim.updateMany).not.toHaveBeenCalled();
  });

  it('25. should enforce ADMIN/SUPER_ADMIN role AND ACCOUNTING:APPROVE permission (respecting DB DENY) across APPROVE, REJECT, and RETURN in reviewAsAccounts', async () => {
    const viceAdminUser: AuthUser = {
      id: 'user-vice-01',
      userId: 'user-vice-01',
      companyId,
      email: 'vice@company.com',
      fullName: 'Victor ViceAdmin',
      role: 'VICE_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    (prisma.expenseClaim.findUnique as any).mockResolvedValue({
      id: 'claim-admin-only',
      companyId,
      claimNumber: 'EXP-2026-00200',
      employeeId: 'emp-01',
      status: 'MANAGER_APPROVED',
      managerApprovedById: managerUser.id,
      employee: { id: 'emp-01', userId: employeeUser.id, fullName: 'Alice', ledgerId: 'ledger-emp-1' },
      lines: [{ id: 'l-1', amount: 100 }],
    });

    // Grant ACCOUNTING:APPROVE in DB to VICE_ADMIN — still MUST be rejected by Admin-only rule
    (prisma.rolePermission.findUnique as any).mockResolvedValue({ isGranted: true });
    for (const decision of ['APPROVE', 'REJECT', 'RETURN'] as const) {
      await expect(
        ExpenseClaimService.reviewAsAccounts(viceAdminUser, 'claim-admin-only', {
          decision,
          reason: decision === 'APPROVE' ? undefined : 'Attempted review',
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'ADMIN_APPROVAL_REQUIRED',
      });
    }

    // Explicit DB DENY override for ADMIN — MUST be rejected with 403 FORBIDDEN
    (prisma.rolePermission.findUnique as any).mockResolvedValue({ isGranted: false });
    for (const decision of ['APPROVE', 'REJECT', 'RETURN'] as const) {
      await expect(
        ExpenseClaimService.reviewAsAccounts(accountsUser, 'claim-admin-only', {
          decision,
          reason: decision === 'APPROVE' ? undefined : 'Denied admin review',
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });
    }
  });
});

