import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { PayrollCalculationService } from '../../src/server/services/payroll-calculation.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/services/audit.service.js', () => ({
  AuditService: {
    log: vi.fn().mockResolvedValue(undefined),
  },
}));

describe('D-4 Regression: UTC Date-Only Payroll Period Boundaries & Calendar-Day Count', () => {
  const adminActor: AuthUser = {
    id: 'user-admin-d4',
    userId: 'user-admin-d4',
    companyId: 'comp-d4-1',
    email: 'admin@d4.local',
    fullName: 'Payroll Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
  });

  describe('PayrollCalculationService.getCalendarDays', () => {
    it('returns exact inclusive calendar day counts for 30-day, 31-day, non-leap Feb, and leap Feb ranges', () => {
      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2026-06-01T00:00:00.000Z'),
          new Date('2026-06-30T00:00:00.000Z')
        )
      ).toBe(30);

      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2026-05-01T00:00:00.000Z'),
          new Date('2026-05-31T00:00:00.000Z')
        )
      ).toBe(31);

      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2026-02-01T00:00:00.000Z'),
          new Date('2026-02-28T00:00:00.000Z')
        )
      ).toBe(28);

      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2024-02-01T00:00:00.000Z'),
          new Date('2024-02-29T00:00:00.000Z')
        )
      ).toBe(29);
    });

    it('returns identical inclusive counts for UTC midnight and UTC end-of-day (23:59:59.999Z) inputs representing the same calendar date', () => {
      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2026-06-01T00:00:00.000Z'),
          new Date('2026-06-30T23:59:59.999Z')
        )
      ).toBe(30);

      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2026-05-01T00:00:00.000Z'),
          new Date('2026-05-31T23:59:59.999Z')
        )
      ).toBe(31);

      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2026-02-01T00:00:00.000Z'),
          new Date('2026-02-28T23:59:59.999Z')
        )
      ).toBe(28);

      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2024-02-01T00:00:00.000Z'),
          new Date('2024-02-29T23:59:59.999Z')
        )
      ).toBe(29);

      // Single-day range with midnight vs end-of-day
      expect(
        PayrollCalculationService.getCalendarDays(
          new Date('2026-06-15T00:00:00.000Z'),
          new Date('2026-06-15T23:59:59.999Z')
        )
      ).toBe(1);
    });
  });

  describe('PayrollService.createPeriod', () => {
    it('stores both startDate and endDate at UTC midnight (T00:00:00.000Z) matching PostgreSQL @db.Date semantics', async () => {
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(null);

      let capturedData: any = null;
      vi.spyOn(prisma.payrollPeriod, 'create').mockImplementation((async (args: any) => {
        capturedData = args.data;
        return {
          id: 'pp-june-2026',
          ...args.data,
          processedAt: null,
          postedAt: null,
          accountsApprovedAt: null,
          accountsApprovedByUserId: null,
          accountsApprovedByUser: null,
          createdByUser: { fullName: adminActor.fullName },
          payslips: [],
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
          updatedAt: new Date('2026-06-01T00:00:00.000Z'),
        } as any;
      }) as any);

      const created = await PayrollService.createPeriod(adminActor, {
        month: 6,
        year: 2026,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June 2026 Payroll',
      });

      expect(capturedData.startDate).toBeInstanceOf(Date);
      expect(capturedData.endDate).toBeInstanceOf(Date);
      expect(capturedData.startDate.toISOString()).toBe('2026-06-01T00:00:00.000Z');
      expect(capturedData.endDate.toISOString()).toBe('2026-06-30T00:00:00.000Z');
      expect(PayrollCalculationService.getCalendarDays(capturedData.startDate, capturedData.endDate)).toBe(30);
      expect(created.startDate).toBe('2026-06-01');
      expect(created.endDate).toBe('2026-06-30');
    });
  });
});
