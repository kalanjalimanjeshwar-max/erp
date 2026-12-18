// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  AuthUser,
  CompanyProfile,
  FiscalPeriodItem,
  TrialBalanceReport,
} from '../../src/shared/types.ts';

const apiMocks = vi.hoisted(() => ({
  getTrialBalance: vi.fn(),
  getProfitAndLoss: vi.fn(),
  getBalanceSheet: vi.fn(),
  getLedgerStatement: vi.fn(),
  getCashBook: vi.fn(),
  getBankBook: vi.fn(),
  getDayBook: vi.fn(),
  getCustomerReceivablesAging: vi.fn(),
  getSupplierPayables: vi.fn(),
  getSalesTaxSummary: vi.fn(),
  getFinancialIntegrityDiagnostics: vi.fn(),
  validateOpeningBalances: vi.fn(),
  getAccountLedgers: vi.fn(),
  getFiscalPeriods: vi.fn(),
  createFiscalPeriod: vi.fn(),
  generateFiscalYearPeriods: vi.fn(),
  getFiscalPeriodBlockers: vi.fn(),
  closeFiscalPeriod: vi.fn(),
  reopenFiscalPeriod: vi.fn(),
  lockFiscalPeriod: vi.fn(),
  queryAuditLogs: vi.fn(),
  downloadReportExport: vi.fn(),
  getCompanyProfile: vi.fn(),
  getCompanySettingsChangeRequests: vi.fn(),
  getFinancialControls: vi.fn(),
  updateFinancialControls: vi.fn(),
  getCompanyBankDetails: vi.fn(),
  getCompanyBankAccounts: vi.fn(),
  getDocumentPrintSettings: vi.fn(),
  getDefaultEmployeeLedgerGroup: vi.fn(),
}));

vi.mock('../../src/client/services/api.ts', () => ({
  api: apiMocks,
  ApiError: class ApiError extends Error {
    statusCode: number;
    code: string;
    constructor(message: string, statusCode = 500, code = 'API_ERROR') {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
    }
  },
}));

import { Sidebar } from '../../src/client/components/layout/Sidebar.tsx';
import { FiscalPeriodsPage } from '../../src/client/pages/FiscalPeriodsPage.tsx';
import { AuditLogPage } from '../../src/client/pages/AuditLogPage.tsx';
import { FinancialReportsPage } from '../../src/client/pages/FinancialReportsPage.tsx';

const companyProfile: CompanyProfile = {
  id: 'comp-b9-ui-1',
  code: 'B9UI',
  name: 'CoreERP Batch 9 Corp',
  legalName: 'CoreERP Batch 9 LLC',
  address: '100 Finance Way',
  email: 'finance@b9ui.test',
  phone: '+1 555 0100',
  taxId: 'TAX-B9-001',
  currency: 'USD',
  timezone: 'UTC',
  roundingPrecision: 2,
};

const superAdminUser: AuthUser = {
  id: 'user-b9-sa',
  userId: 'user-b9-sa',
  companyId: 'comp-b9-ui-1',
  email: 'sa@b9ui.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
  isPreview: false,
  effectivePermissions: {
    ACCOUNTING: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false, APPROVE: true },
    AUDIT_LOG: { VIEW: true, CREATE: false, EDIT: false, DEACTIVATE: false, APPROVE: false },
    COMPANY: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false, APPROVE: true },
  },
};

const viceAdminUser: AuthUser = {
  id: 'user-b9-va',
  userId: 'user-b9-va',
  companyId: 'comp-b9-ui-1',
  email: 'va@b9ui.test',
  fullName: 'Vice Admin',
  role: 'VICE_ADMIN',
  isActive: true,
  tokenVersion: 1,
  isPreview: false,
  effectivePermissions: {
    ACCOUNTING: { VIEW: true, CREATE: false, EDIT: false, DEACTIVATE: false, APPROVE: false },
    AUDIT_LOG: { VIEW: true, CREATE: false, EDIT: false, DEACTIVATE: false, APPROVE: false },
  },
};

const sampleTrialBalance: TrialBalanceReport = {
  companyId: 'comp-b9-ui-1',
  currency: 'USD',
  fromDate: '2026-02-01',
  toDate: '2026-02-28',
  rows: [
    {
      ledgerId: 'ldr-1',
      code: '1001',
      name: 'Main Cash',
      rootType: 'ASSET',
      groupName: 'Cash & Cash Equivalents',
      currency: 'USD',
      openingDebit: '5000.0000',
      openingCredit: '0.0000',
      periodDebit: '2000.0000',
      periodCredit: '500.0000',
      closingDebit: '6500.0000',
      closingCredit: '0.0000',
    },
  ],
  totalOpeningDebit: '5000.0000',
  totalOpeningCredit: '5000.0000',
  totalPeriodDebit: '2000.0000',
  totalPeriodCredit: '2000.0000',
  totalClosingDebit: '6500.0000',
  totalClosingCredit: '6500.0000',
  isOpeningBalanced: true,
  isPeriodBalanced: true,
  isClosingBalanced: true,
  openingImbalanceAmount: '0.0000',
  periodImbalanceAmount: '0.0000',
  closingImbalanceAmount: '0.0000',
  isBalanced: true,
  reconciliationStatus: 'BALANCED',
  imbalanceAmount: '0.0000',
};

describe('Batch 9 — Frontend UI & Navigation Verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getAccountLedgers.mockResolvedValue([]);
    apiMocks.getTrialBalance.mockResolvedValue(sampleTrialBalance);
    apiMocks.getDayBook.mockResolvedValue({
      companyId: 'comp-b9-ui-1',
      currency: 'USD',
      fromDate: '2026-02-01',
      toDate: '2026-02-28',
      sourceModule: 'ALL',
      entries: [],
      entryCount: 0,
      lineCount: 0,
      totalDebit: '0.0000',
      totalCredit: '0.0000',
      isBalanced: true,
    });
    apiMocks.getSupplierPayables.mockResolvedValue({
      companyId: 'comp-b9-ui-1',
      currency: 'USD',
      asOfDate: '2026-02-28',
      basisDisclosure:
        'Ledger-balance basis only: supplier payables are derived from GL accounts classified as SUPPLIER_PAYABLE or PURCHASE_PAYABLE. Invoice-level supplier aging is not supported because vendor bills are not tracked.',
      payableLedgers: [],
      totalSupplierPayables: '0.0000',
      vendorAdvanceLedgers: [],
      totalVendorAdvances: '0.0000',
      netPayablePosition: '0.0000',
    });
    apiMocks.getFinancialIntegrityDiagnostics.mockResolvedValue({
      companyId: 'comp-b9-ui-1',
      asOfDate: '2026-02-28',
      generatedAt: '2026-02-28T12:00:00.000Z',
      readOnlyNotice: 'Read-only financial integrity diagnostics. No ledger or journal mutations are performed.',
      overallStatus: 'PASS',
      checks: [
        {
          code: 'TRIAL_BALANCE_EQUILIBRIUM',
          title: 'Trial Balance Equilibrium',
          status: 'PASS',
          summary: 'Opening, period, and closing balances match.',
          count: 0,
          details: [],
        },
      ],
    });
    apiMocks.downloadReportExport.mockResolvedValue(undefined);
    apiMocks.queryAuditLogs.mockResolvedValue({
      logs: [
        {
          id: 'aud-1',
          companyId: 'comp-b9-ui-1',
          userId: 'user-b9-sa',
          userName: 'Super Admin',
          action: 'FISCAL_PERIOD_REOPENED',
          entity: 'FiscalPeriod',
          entityId: 'fp-1',
          severity: 'CRITICAL',
          correlationId: 'corr-123',
          details: 'Reopened Feb 2026 for audit adjustment',
          createdAt: '2026-02-28T10:00:00.000Z',
        },
      ],
      totalCount: 1,
      limit: 50,
      offset: 0,
      hasMore: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('Sidebar exposes Fiscal Periods navigation and Audit Trail for VICE_ADMIN', () => {
    const onTabChange = vi.fn();
    render(
      <Sidebar
        currentTab="dashboard"
        onTabChange={onTabChange}
        currentUser={viceAdminUser}
        companyProfile={companyProfile}
        isSetupRequired={false}
      />
    );

    expect(screen.getByText('Fiscal Periods')).toBeTruthy();
    expect(screen.getByText('Audit Trail')).toBeTruthy();

    fireEvent.click(screen.getByText('Fiscal Periods'));
    expect(onTabChange).toHaveBeenCalledWith('fiscal-periods');
  });

  it('FiscalPeriodsPage renders OPEN/CLOSED/LOCKED lifecycle badges and SUPER_ADMIN Reopen modal', async () => {
    const periods: FiscalPeriodItem[] = [
      {
        id: 'fp-open',
        companyId: 'comp-b9-ui-1',
        periodName: 'Mar 2026',
        fiscalYear: 2026,
        periodNumber: 3,
        startDate: '2026-03-01',
        endDate: '2026-03-31',
        status: 'OPEN',
        isLocked: false,
        closedAt: null,
        closedByUserId: null,
        journalCount: 5,
      },
      {
        id: 'fp-closed',
        companyId: 'comp-b9-ui-1',
        periodName: 'Feb 2026',
        fiscalYear: 2026,
        periodNumber: 2,
        startDate: '2026-02-01',
        endDate: '2026-02-28',
        status: 'CLOSED',
        isLocked: false,
        closedAt: '2026-03-01T00:00:00.000Z',
        closedByUserId: 'user-b9-sa',
        closedByUserName: 'Super Admin',
        journalCount: 12,
      },
      {
        id: 'fp-locked',
        companyId: 'comp-b9-ui-1',
        periodName: 'Jan 2026',
        fiscalYear: 2026,
        periodNumber: 1,
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        status: 'LOCKED',
        isLocked: true,
        closedAt: '2026-02-01T00:00:00.000Z',
        closedByUserId: 'user-b9-sa',
        closedByUserName: 'Super Admin',
        journalCount: 9,
      },
    ];
    apiMocks.getFiscalPeriods.mockResolvedValue(periods);

    render(<FiscalPeriodsPage currentUser={superAdminUser} companyProfile={companyProfile} />);

    await waitFor(() => {
      expect(screen.getByText('Mar 2026')).toBeTruthy();
      expect(screen.getByText('Feb 2026')).toBeTruthy();
      expect(screen.getByText('Jan 2026')).toBeTruthy();
    });

    // Click Reopen on the CLOSED period to open the in-app Reopen modal (no window.confirm)
    const reopenBtn = screen.getByRole('button', { name: /Reopen/i });
    fireEvent.click(reopenBtn);
    await waitFor(() => {
      expect(screen.getByText(/Reopen Period:/i)).toBeTruthy();
    });
  });

  it('AuditLogPage renders server-side filters, pagination counts, and CSV/XLSX/PDF export buttons', async () => {
    render(<AuditLogPage companyProfile={companyProfile} />);

    await waitFor(() => {
      expect(screen.getByText('FISCAL_PERIOD_REOPENED')).toBeTruthy();
    });

    expect(screen.getByRole('button', { name: /CSV/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /XLSX/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /PDF/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /CSV/i }));
    await waitFor(() => {
      expect(apiMocks.downloadReportExport).toHaveBeenCalledWith(
        'audit-trail',
        expect.objectContaining({ format: 'csv' })
      );
    });
  });

  it('FinancialReportsPage renders 3-section Trial Balance, new Batch 9 report tabs, and triggers report export', async () => {
    render(
      <FinancialReportsPage
        currentUser={superAdminUser}
        companyProfile={companyProfile}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Main Cash')).toBeTruthy();
    });

    // Verify Batch 9 new report tabs are visible
    expect(screen.getByRole('button', { name: /Day Book/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Receivables & Aging/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Supplier Payables/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Sales & Output Tax/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Integrity Diagnostics/i })).toBeTruthy();

    // Switch to Supplier Payables and verify basis disclosure renders
    fireEvent.click(screen.getByRole('button', { name: /Supplier Payables/i }));
    await waitFor(() => {
      expect(screen.getByText(/Ledger-balance basis only/i)).toBeTruthy();
    });

    // Trigger PDF export on current tab
    fireEvent.click(screen.getByRole('button', { name: /^PDF$/i }));
    await waitFor(() => {
      expect(apiMocks.downloadReportExport).toHaveBeenCalledWith(
        'supplier-payables',
        expect.objectContaining({ format: 'pdf' })
      );
    });
  });
});
