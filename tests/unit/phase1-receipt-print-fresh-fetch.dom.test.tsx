// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import type {
  AuthUser,
  CompanyProfile,
  CustomerReceiptItem,
} from '../../src/shared/types.ts';

const apiMocks = vi.hoisted(() => ({
  getReceipts: vi.fn(),
  getReceipt: vi.fn(),
  getCustomers: vi.fn(),
  getLedgers: vi.fn(),
  getReceiptEligibleLedgers: vi.fn(),
  getCompanyBankAccounts: vi.fn(),
  getInvoices: vi.fn(),
  createReceipt: vi.fn(),
  voidReceipt: vi.fn(),
}));

const printableViewSpy = vi.hoisted(() => vi.fn());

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
  PrintableDocumentView: (props: {
    document: { type: string; data: CustomerReceiptItem };
    onClose: () => void;
  }) => {
    printableViewSpy(props.document);
    const data = props.document.data;
    return (
      <div data-testid="mock-printable-document-view">
        <div data-testid="printable-receipt-number">{data.receiptNumber}</div>
        <div data-testid="printable-receipt-amount">{data.amount}</div>
        <div data-testid="printable-receipt-notes">{data.notes || ''}</div>
        <div data-testid="printable-receipt-status">{data.status}</div>
        <div data-testid="printable-receipt-alloc-count">{data.allocations.length}</div>
        <button type="button" onClick={props.onClose}>
          Close Print View
        </button>
      </div>
    );
  },
}));

import { ApiError } from '../../src/client/services/api.ts';
import { previewStore } from '../../src/client/services/previewStore.ts';
import {
  ReceiptsPage,
  isCompleteReceiptDetail,
} from '../../src/client/pages/ReceiptsPage.tsx';

const adminUser: AuthUser = {
  id: 'user-admin-1',
  userId: 'user-admin-1',
  companyId: 'comp-1',
  email: 'admin@coreerp.test',
  fullName: 'Finance Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const companyProfile: CompanyProfile = {
  id: 'comp-1',
  code: 'CORE',
  name: 'CoreERP Test Corp',
  currency: 'USD',
  timezone: 'UTC',
  roundingPrecision: 2,
};

const staleListReceipt: CustomerReceiptItem = {
  id: 'rct-100',
  companyId: 'comp-1',
  receiptNumber: 'RCT-2026-0100',
  receiptDate: '2026-05-10',
  customerId: 'cust-1',
  customerName: 'Stale Cached Customer',
  currency: 'USD',
  amount: '100.0000',
  allocatedTotal: '0.0000',
  unallocatedAmount: '100.0000',
  paymentMethod: 'BANK_TRANSFER',
  referenceNumber: 'STALE-REF',
  receivingLedgerId: 'ldr-bank-1',
  receivingLedgerName: 'Bank Account',
  receivableLedgerId: 'ldr-ar-1',
  receivableLedgerName: 'Accounts Receivable',
  journalEntryId: 'je-100',
  journalVoucherNumber: 'JV-2026-0100',
  status: 'POSTED',
  notes: 'Stale row note',
  voidedAt: null,
  voidedByUserName: null,
  voidReason: null,
  createdByUserName: 'Finance Admin',
  createdAt: '2026-05-10T09:00:00.000Z',
  allocations: [],
};

const freshServerReceipt: CustomerReceiptItem = {
  ...staleListReceipt,
  customerName: 'Fresh Server Customer LLC',
  amount: '250.0000',
  allocatedTotal: '200.0000',
  unallocatedAmount: '50.0000',
  referenceNumber: 'FRESH-UTR-7788',
  status: 'VOID',
  notes: 'Fresh server-authoritative note',
  allocations: [
    {
      id: 'alloc-fresh-1',
      receiptId: 'rct-100',
      invoiceId: 'inv-500',
      invoiceNumber: 'INV-2026-0500',
      invoiceTotal: '200.0000',
      allocatedAmount: '200.0000',
    },
  ],
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Phase 1 Task B — ReceiptsPage Fresh Receipt Fetch Before Print', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getReceipts.mockResolvedValue([staleListReceipt]);
    apiMocks.getCustomers.mockResolvedValue([]);
    apiMocks.getLedgers.mockResolvedValue([]);
    apiMocks.getReceiptEligibleLedgers.mockResolvedValue({
      ledgers: [],
      cashLedgers: [],
      bankLedgers: [],
    });
    apiMocks.getCompanyBankAccounts.mockResolvedValue([]);
    apiMocks.getInvoices.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('fetches latest receipt via api.getReceipt(id), shows loading overlay while pending, and passes fresh server payload to PrintableDocumentView', async () => {
    const deferredReceipt = createDeferred<CustomerReceiptItem>();
    apiMocks.getReceipt.mockImplementationOnce(() => deferredReceipt.promise);

    render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

    expect(await screen.findByText('RCT-2026-0100')).toBeTruthy();

    const viewPrintBtn = screen.getByTitle('View / Print Voucher') as HTMLButtonElement;
    fireEvent.click(viewPrintBtn);

    // Must request fresh receipt details from backend and NOT open print modal with stale list row
    expect(apiMocks.getReceipt).toHaveBeenCalledTimes(1);
    expect(apiMocks.getReceipt).toHaveBeenCalledWith('rct-100');
    expect(screen.getByTestId('receipt-print-loading-overlay')).toBeTruthy();
    expect(viewPrintBtn.disabled).toBe(true);
    expect(screen.queryByTestId('mock-printable-document-view')).toBeNull();
    expect(printableViewSpy).not.toHaveBeenCalled();

    // Resolve fresh server receipt -> loading overlay closes and PrintableDocumentView gets fresh data
    await act(async () => {
      deferredReceipt.resolve(freshServerReceipt);
      await Promise.resolve();
    });

    expect(await screen.findByTestId('mock-printable-document-view')).toBeTruthy();
    expect(screen.queryByTestId('receipt-print-loading-overlay')).toBeNull();
    expect(screen.getByTestId('printable-receipt-amount').textContent).toBe('250.0000');
    expect(screen.getByTestId('printable-receipt-notes').textContent).toBe(
      'Fresh server-authoritative note'
    );
    expect(screen.getByTestId('printable-receipt-status').textContent).toBe('VOID');
    expect(screen.getByTestId('printable-receipt-alloc-count').textContent).toBe('1');
    expect(printableViewSpy).toHaveBeenCalledWith({
      type: 'RECEIPT',
      data: freshServerReceipt,
    });
  });

  it('refuses to open PrintableDocumentView and surfaces an error alert when api.getReceipt(id) fails', async () => {
    apiMocks.getReceipt.mockRejectedValueOnce(
      new ApiError('Receipt could not be verified on the server.', 503, 'RECEIPT_FETCH_ERROR')
    );

    render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

    expect(await screen.findByText('RCT-2026-0100')).toBeTruthy();
    fireEvent.click(screen.getByTitle('View / Print Voucher'));

    expect(
      await screen.findByText('Receipt could not be verified on the server.')
    ).toBeTruthy();
    expect(screen.queryByTestId('mock-printable-document-view')).toBeNull();
    expect(screen.queryByTestId('receipt-print-loading-overlay')).toBeNull();
    expect(printableViewSpy).not.toHaveBeenCalled();
  });

  it('refuses to open PrintableDocumentView when api.getReceipt(id) returns incomplete receipt data', async () => {
    const incompleteReceipt = {
      ...freshServerReceipt,
      amount: '',
      allocations: undefined,
    } as unknown as CustomerReceiptItem;
    apiMocks.getReceipt.mockResolvedValueOnce(incompleteReceipt);

    render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

    expect(await screen.findByText('RCT-2026-0100')).toBeTruthy();
    fireEvent.click(screen.getByTitle('View / Print Voucher'));

    await waitFor(() => {
      expect(
        screen.getByText(
          'Unable to open receipt voucher: server returned incomplete receipt details.'
        )
      ).toBeTruthy();
    });
    expect(screen.queryByTestId('mock-printable-document-view')).toBeNull();
    expect(printableViewSpy).not.toHaveBeenCalled();
  });

  it('validates paymentMethod, status, totals, and allocation rows strictly in isCompleteReceiptDetail while permitting valid nullable fields (F-06)', () => {
    expect(
      isCompleteReceiptDetail({
        ...freshServerReceipt,
        referenceNumber: null,
        notes: null,
        voidedAt: null,
        voidedByUserName: null,
        voidReason: null,
        receivingLedgerName: null,
      })
    ).toBe(true);

    expect(
      isCompleteReceiptDetail({
        ...freshServerReceipt,
        paymentMethod: undefined as unknown as CustomerReceiptItem['paymentMethod'],
      })
    ).toBe(false);

    expect(
      isCompleteReceiptDetail({
        ...freshServerReceipt,
        status: 'UNKNOWN' as unknown as CustomerReceiptItem['status'],
      })
    ).toBe(false);

    expect(
      isCompleteReceiptDetail({
        ...freshServerReceipt,
        allocatedTotal: 'not-a-number',
      })
    ).toBe(false);

    expect(
      isCompleteReceiptDetail({
        ...freshServerReceipt,
        unallocatedAmount: '',
      })
    ).toBe(false);

    expect(
      isCompleteReceiptDetail({
        ...freshServerReceipt,
        allocations: [
          {
            ...freshServerReceipt.allocations[0],
            invoiceNumber: '',
          },
        ],
      })
    ).toBe(false);

    expect(
      isCompleteReceiptDetail({
        ...freshServerReceipt,
        allocations: [
          {
            ...freshServerReceipt.allocations[0],
            allocatedAmount: 'NaN',
          },
        ],
      })
    ).toBe(false);
  });

  it('rejects receipt missing paymentMethod before opening PrintableDocumentView and allows clean retry on subsequent valid fetch (F-06)', async () => {
    const missingPaymentMethodReceipt = {
      ...freshServerReceipt,
      paymentMethod: undefined,
    } as unknown as CustomerReceiptItem;

    apiMocks.getReceipt
      .mockResolvedValueOnce(missingPaymentMethodReceipt)
      .mockResolvedValueOnce(freshServerReceipt);

    render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

    expect(await screen.findByText('RCT-2026-0100')).toBeTruthy();

    // First attempt returns receipt missing paymentMethod -> rejected cleanly
    fireEvent.click(screen.getByTitle('View / Print Voucher'));
    expect(
      await screen.findByText(
        'Unable to open receipt voucher: server returned incomplete receipt details.'
      )
    ).toBeTruthy();
    expect(screen.queryByTestId('mock-printable-document-view')).toBeNull();
    expect(printableViewSpy).not.toHaveBeenCalled();

    // Retry succeeds cleanly once server returns valid complete receipt
    fireEvent.click(screen.getByTitle('View / Print Voucher'));
    expect(await screen.findByTestId('mock-printable-document-view')).toBeTruthy();
    expect(apiMocks.getReceipt).toHaveBeenCalledTimes(2);
    expect(printableViewSpy).toHaveBeenCalledTimes(1);
  });

  it('ignores pending api.getReceipt(id) resolution safely after component unmount', async () => {
    const deferredReceipt = createDeferred<CustomerReceiptItem>();
    apiMocks.getReceipt.mockImplementationOnce(() => deferredReceipt.promise);

    const { unmount } = render(
      <ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />
    );

    expect(await screen.findByText('RCT-2026-0100')).toBeTruthy();
    fireEvent.click(screen.getByTitle('View / Print Voucher'));
    expect(screen.getByTestId('receipt-print-loading-overlay')).toBeTruthy();

    unmount();

    await act(async () => {
      deferredReceipt.resolve(freshServerReceipt);
      await Promise.resolve();
    });

    expect(printableViewSpy).not.toHaveBeenCalled();
  });

  it('isolates Preview Mode receipt printing to previewStore without calling api.getReceipt', async () => {
    const previewUser: AuthUser = {
      ...adminUser,
      isPreview: true,
    };
    vi.spyOn(previewStore, 'getReceipts').mockReturnValue([freshServerReceipt]);
    vi.spyOn(previewStore, 'getCustomers').mockReturnValue([]);
    vi.spyOn(previewStore, 'getAccountLedgers').mockReturnValue([]);

    render(<ReceiptsPage currentUser={previewUser} companyProfile={companyProfile} />);

    expect(await screen.findByText('RCT-2026-0100')).toBeTruthy();
    fireEvent.click(screen.getByTitle('View / Print Voucher'));

    expect(await screen.findByTestId('mock-printable-document-view')).toBeTruthy();
    expect(apiMocks.getReceipt).not.toHaveBeenCalled();
    expect(printableViewSpy).toHaveBeenCalledWith({
      type: 'RECEIPT',
      data: freshServerReceipt,
    });
  });

  it('renders receipts table defensively even if a row has missing paymentMethod and keeps Create / Void modals accessible', async () => {
    const rowMissingMethod = {
      ...staleListReceipt,
      paymentMethod: undefined,
    } as unknown as CustomerReceiptItem;
    apiMocks.getReceipts.mockResolvedValueOnce([rowMissingMethod]);

    render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

    expect(await screen.findByText('RCT-2026-0100')).toBeTruthy();

    // Open Create modal
    fireEvent.click(screen.getByRole('button', { name: /Record Receipt/i }));
    expect(await screen.findByText(/Record Customer Receipt/i)).toBeTruthy();

    // Close Create modal and open Void modal
    const cancelBtn = screen.getByRole('button', { name: /Cancel/i });
    fireEvent.click(cancelBtn);

    fireEvent.click(screen.getByTitle('Void Receipt & Reverse Accounting'));
    expect(await screen.findByText(/Void Receipt #RCT-2026-0100/i)).toBeTruthy();
  });
});
