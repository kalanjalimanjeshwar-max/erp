// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import type { AuthUser, CompanyProfile, QuotationItem } from '../../src/shared/types.ts';

const apiMocks = vi.hoisted(() => ({
  getQuotations: vi.fn(),
  getQuotation: vi.fn(),
  getCustomers: vi.fn(),
  getCompanyBankAccounts: vi.fn(),
  createQuotation: vi.fn(),
  updateQuotation: vi.fn(),
  updateQuotationStatus: vi.fn(),
  deleteQuotation: vi.fn(),
  convertQuotationToInvoice: vi.fn(),
}));

vi.mock('../../src/client/services/api.ts', () => ({
  api: apiMocks,
  ApiError: class ApiError extends Error {
    statusCode: number;
    code: string;
    details?: unknown;
    constructor(message: string, statusCode = 500, code = 'API_ERROR', details?: unknown) {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
      this.details = details;
    }
  },
}));

vi.mock('../../src/client/components/print/PrintableDocumentView.tsx', () => ({
  PrintableDocumentView: ({ document, onClose }: any) => (
    <div data-testid="mock-printable-view">
      <span>Printed: {document.data.quotationNumber}</span>
      <span>FreshCustomer: {document.data.customerName}</span>
      <button onClick={onClose}>Close Print</button>
    </div>
  ),
}));

import { QuotationsPage } from '../../src/client/pages/QuotationsPage.tsx';
import { Sidebar } from '../../src/client/components/layout/Sidebar.tsx';

const companyProfile: CompanyProfile = {
  id: 'comp-b7-ui',
  code: 'CORE',
  name: 'CoreERP Batch 7 Corp',
  legalName: 'CoreERP Batch 7 Corp LLC',
  address: '100 Market St',
  taxId: '29AABCC1234F1Z5',
  currency: 'USD',
  timezone: 'UTC',
  roundingPrecision: 2,
  salesInvoiceEnabled: true,
};

const superAdminUser: AuthUser = {
  id: 'user-sa',
  userId: 'user-sa',
  companyId: 'comp-b7-ui',
  email: 'sa@coreerp.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
  isPreview: false,
  effectivePermissions: {
    QUOTATION: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, DEACTIVATE: true, APPROVE: true },
    INVOICE: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, DEACTIVATE: true, APPROVE: true },
  },
};

const adminDefaultUser: AuthUser = {
  ...superAdminUser,
  id: 'user-admin',
  userId: 'user-admin',
  role: 'ADMIN',
  effectivePermissions: {
    QUOTATION: { VIEW: true, CREATE: true, EDIT: true, DELETE: false, DEACTIVATE: true, APPROVE: true },
    INVOICE: { VIEW: true, CREATE: true, EDIT: true, DELETE: false, DEACTIVATE: true, APPROVE: true },
  },
};

const adminWithDeleteOverride: AuthUser = {
  ...adminDefaultUser,
  effectivePermissions: {
    QUOTATION: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, DEACTIVATE: true, APPROVE: true },
    INVOICE: { VIEW: true, CREATE: true, EDIT: true, DELETE: false, DEACTIVATE: true, APPROVE: true },
  },
};

const viewOnlyUser: AuthUser = {
  ...superAdminUser,
  id: 'user-viewer',
  userId: 'user-viewer',
  role: 'VICE_ADMIN',
  effectivePermissions: {
    QUOTATION: { VIEW: true, CREATE: false, EDIT: false, DELETE: false, DEACTIVATE: false, APPROVE: false },
    INVOICE: { VIEW: true, CREATE: false, EDIT: false, DELETE: false, DEACTIVATE: false, APPROVE: false },
  },
};

function makeQuotation(overrides: Partial<QuotationItem> = {}): QuotationItem {
  return {
    id: 'qtn-draft-1',
    companyId: 'comp-b7-ui',
    quotationNumber: 'QTN-2026-00001',
    customerId: null,
    customerName: 'Alpha Draft Customer',
    customerEmail: 'alpha@example.com',
    customerPhone: null,
    customerAddress: null,
    customerTaxId: 'TAX-ALPHA',
    quotationDate: '2026-12-01',
    validUntilDate: '2026-12-20',
    status: 'DRAFT',
    currency: 'USD',
    subtotal: '500.0000',
    discountTotal: '0.0000',
    taxTotal: '50.0000',
    total: '550.0000',
    notes: null,
    terms: null,
    documentTitle: null,
    convertedToInvoiceId: null,
    lines: [
      {
        id: 'ql-1',
        lineNumber: 1,
        itemDescription: 'Consulting',
        quantity: '1',
        unitPrice: '500',
        discountAmount: '0',
        taxRate: '10',
        taxAmount: '50',
        lineTotal: '550',
      },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('CoreERP Batch 7: Quotation UI & RBAC DOM Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getCustomers.mockResolvedValue([]);
    apiMocks.getCompanyBankAccounts.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('shows Soft Delete button on unconverted DRAFT for SUPER_ADMIN, uses inline modal (no Restore UI), and calls api.deleteQuotation', async () => {
    const draftQuote = makeQuotation();
    const sentQuote = makeQuotation({
      id: 'qtn-sent-1',
      quotationNumber: 'QTN-2026-00002',
      customerName: 'Beta Sent Customer',
      status: 'SENT',
    });

    apiMocks.getQuotations.mockResolvedValue([draftQuote, sentQuote]);
    apiMocks.deleteQuotation.mockResolvedValue({
      deleted: true,
      id: draftQuote.id,
      quotationNumber: draftQuote.quotationNumber,
      deletedAt: '2026-12-17T00:00:00.000Z',
      deletedByUserId: superAdminUser.userId,
    });

    render(<QuotationsPage currentUser={superAdminUser} companyProfile={companyProfile} />);

    await waitFor(() => {
      expect(screen.getByText('QTN-2026-00001')).toBeTruthy();
      expect(screen.getByText('QTN-2026-00002')).toBeTruthy();
    });

    // Only the DRAFT row should have a Delete button (not SENT)
    const deleteButtons = screen.getAllByTitle('Delete Draft Quotation');
    expect(deleteButtons).toHaveLength(1);
    expect(screen.queryByText(/Restore/i)).toBeNull();

    // Open inline confirmation modal and confirm
    fireEvent.click(deleteButtons[0]);
    expect(screen.getByText('Delete Draft Quotation')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }));

    await waitFor(() => {
      expect(apiMocks.deleteQuotation).toHaveBeenCalledWith('qtn-draft-1');
    });
  });

  it('hides Delete for ADMIN without override, shows Delete for ADMIN with override, and hides all mutations for view-only users', async () => {
    apiMocks.getQuotations.mockResolvedValue([makeQuotation()]);

    const { rerender } = render(
      <QuotationsPage currentUser={adminDefaultUser} companyProfile={companyProfile} />
    );

    await waitFor(() => {
      expect(screen.getByText('QTN-2026-00001')).toBeTruthy();
    });
    expect(screen.queryByTitle('Delete Draft Quotation')).toBeNull();
    expect(screen.getByText('New Quotation')).toBeTruthy();

    rerender(<QuotationsPage currentUser={adminWithDeleteOverride} companyProfile={companyProfile} />);
    await waitFor(() => {
      expect(screen.getByTitle('Delete Draft Quotation')).toBeTruthy();
    });

    rerender(<QuotationsPage currentUser={viewOnlyUser} companyProfile={companyProfile} />);
    await waitFor(() => {
      expect(screen.getByText('QTN-2026-00001')).toBeTruthy();
    });
    expect(screen.queryByText('New Quotation')).toBeNull();
    expect(screen.queryByTitle('Edit Draft Quotation')).toBeNull();
    expect(screen.queryByTitle('Mark as Sent')).toBeNull();
    expect(screen.queryByTitle('Delete Draft Quotation')).toBeNull();
    expect(screen.getByTitle('View, Print & Export')).toBeTruthy();
  });

  it('renders SENT status actions (Return to Draft, Accept, Reject, Expire, Cancel), CANCELLED filter chip, and clickable Converted to Invoice link', async () => {
    const sentQuote = makeQuotation({
      id: 'qtn-sent-2',
      quotationNumber: 'QTN-2026-00003',
      status: 'SENT',
    });
    const convertedQuote = makeQuotation({
      id: 'qtn-conv-1',
      quotationNumber: 'QTN-2026-00004',
      status: 'ACCEPTED',
      convertedToInvoiceId: 'inv-linked-42',
    });
    apiMocks.getQuotations.mockResolvedValue([sentQuote, convertedQuote]);
    apiMocks.updateQuotationStatus.mockResolvedValue({ ...sentQuote, status: 'DRAFT' });

    const onNavigateToInvoice = vi.fn();
    render(
      <QuotationsPage
        currentUser={adminDefaultUser}
        companyProfile={companyProfile}
        onNavigateToInvoice={onNavigateToInvoice}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('QTN-2026-00003')).toBeTruthy();
    });

    // CANCELLED filter chip exists and triggers filtered fetch
    const cancelledChip = screen.getByRole('button', { name: 'CANCELLED' });
    expect(cancelledChip).toBeTruthy();

    // Return to Draft action for SENT quotation
    const returnBtn = screen.getByTitle('Return Sent Quotation to Draft for Correction');
    fireEvent.click(returnBtn);
    await waitFor(() => {
      expect(apiMocks.updateQuotationStatus).toHaveBeenCalledWith('qtn-sent-2', 'DRAFT');
    });

    // Converted quotation renders clickable link to linked invoice
    const convertedLink = screen.getByTitle('Open linked invoice');
    fireEvent.click(convertedLink);
    expect(onNavigateToInvoice).toHaveBeenCalledWith('inv-linked-42');

    // Click CANCELLED filter chip
    fireEvent.click(cancelledChip);
    await waitFor(() => {
      expect(apiMocks.getQuotations).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'CANCELLED' })
      );
    });
  });

  it('fetches fresh authoritative quotation via api.getQuotation before opening Preview', async () => {
    const staleRow = makeQuotation({
      id: 'qtn-preview-1',
      quotationNumber: 'QTN-2026-00009',
      customerName: 'Stale Table Name',
    });
    const freshRecord = makeQuotation({
      id: 'qtn-preview-1',
      quotationNumber: 'QTN-2026-00009',
      customerName: 'Fresh Authoritative DB Name',
    });
    apiMocks.getQuotations.mockResolvedValue([staleRow]);
    apiMocks.getQuotation.mockResolvedValue(freshRecord);

    render(<QuotationsPage currentUser={adminDefaultUser} companyProfile={companyProfile} />);

    await waitFor(() => {
      expect(screen.getByText('QTN-2026-00009')).toBeTruthy();
    });

    fireEvent.click(screen.getByTitle('View, Print & Export'));

    await waitFor(() => {
      expect(apiMocks.getQuotation).toHaveBeenCalledWith('qtn-preview-1');
      expect(screen.getByText('FreshCustomer: Fresh Authoritative DB Name')).toBeTruthy();
    });
  });

  it('gates Sidebar Quotations entry on effectivePermissions.QUOTATION.VIEW (including DENY overrides and EMPLOYEE grants)', () => {
    const adminDenied: AuthUser = {
      ...adminDefaultUser,
      effectivePermissions: {
        QUOTATION: { VIEW: false, CREATE: false, EDIT: false, DELETE: false, DEACTIVATE: false, APPROVE: false },
      },
    };
    const employeeGranted: AuthUser = {
      ...adminDefaultUser,
      role: 'EMPLOYEE',
      effectivePermissions: {
        QUOTATION: { VIEW: true, CREATE: false, EDIT: false, DELETE: false, DEACTIVATE: false, APPROVE: false },
      },
    };
    const employeeDefault: AuthUser = {
      ...adminDefaultUser,
      role: 'EMPLOYEE',
      effectivePermissions: {
        QUOTATION: { VIEW: false, CREATE: false, EDIT: false, DELETE: false, DEACTIVATE: false, APPROVE: false },
      },
    };

    const { rerender } = render(
      <Sidebar
        currentTab="dashboard"
        onTabChange={vi.fn()}
        currentUser={adminDenied}
        companyProfile={companyProfile}
        isSetupRequired={false}
      />
    );
    expect(screen.queryByText('Quotations')).toBeNull();

    rerender(
      <Sidebar
        currentTab="dashboard"
        onTabChange={vi.fn()}
        currentUser={employeeGranted}
        companyProfile={companyProfile}
        isSetupRequired={false}
      />
    );
    expect(screen.getByText('Quotations')).toBeTruthy();

    rerender(
      <Sidebar
        currentTab="dashboard"
        onTabChange={vi.fn()}
        currentUser={employeeDefault}
        companyProfile={companyProfile}
        isSetupRequired={false}
      />
    );
    expect(screen.queryByText('Quotations')).toBeNull();
  });
});
