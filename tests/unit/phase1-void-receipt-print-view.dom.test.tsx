// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, cleanup } from '@testing-library/react';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import { createDefaultPrintSettings } from '../../src/shared/print-settings.ts';
import type {
  AuthUser,
  CompanyProfile,
  CustomerReceiptItem,
} from '../../src/shared/types.ts';

const adminUser: AuthUser = {
  id: 'user-admin-1',
  userId: 'user-admin-1',
  companyId: 'comp-1',
  email: 'admin@coreerp.test',
  fullName: 'Finance Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    RECEIPT: { VIEW: true, CREATE: true, EDIT: true },
  },
};

function makeCompanyProfile(
  visualLayoutEnabled: boolean,
  options?: { omitTableHeadings?: boolean; showTotalsSummary?: boolean }
): CompanyProfile {
  const settings = createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' });
  settings.layouts.RECEIPT.visualLayoutEnabled = visualLayoutEnabled;
  if (typeof options?.showTotalsSummary === 'boolean') {
    settings.layouts.RECEIPT.showTotalsSummary = options.showTotalsSummary;
  }
  if (options?.omitTableHeadings) {
    delete (settings.layouts.RECEIPT.elements as unknown as Record<string, unknown>).tableHeadings;
  }
  return {
    id: 'comp-1',
    code: 'CORE',
    name: 'CoreERP Test Corp',
    legalName: 'CoreERP Test Corp Ltd',
    currency: 'USD',
    timezone: 'UTC',
    roundingPrecision: 2,
    defaultDocumentLanguage: 'EN',
    printSettings: settings,
  };
}

function makeReceipt(overrides: Partial<CustomerReceiptItem> = {}): CustomerReceiptItem {
  return {
    id: 'rct-view-001',
    companyId: 'comp-1',
    receiptNumber: 'RCT-2026-0701',
    receiptDate: '2026-05-14',
    customerId: 'cust-1',
    customerName: 'Horizon Client LLC',
    currency: 'USD',
    amount: '1250.3456',
    allocatedTotal: '900.1234',
    unallocatedAmount: '350.2222',
    paymentMethod: 'BANK_TRANSFER',
    referenceNumber: 'UTR-701-REAL',
    receivingLedgerId: 'ldr-bank-1',
    receivingLedgerName: 'HDFC Operating Account',
    receivableLedgerId: 'ldr-ar-1',
    receivableLedgerName: 'Accounts Receivable',
    journalEntryId: 'je-701',
    journalVoucherNumber: 'JV-2026-0701',
    status: 'POSTED',
    notes: 'Verified payment receipt',
    voidedAt: null,
    voidedByUserName: null,
    voidReason: null,
    createdByUserName: 'Finance Admin',
    createdAt: '2026-05-14T10:00:00.000Z',
    allocations: [
      {
        id: 'alloc-701',
        receiptId: 'rct-view-001',
        invoiceId: 'inv-701',
        invoiceNumber: 'INV-2026-0701',
        invoiceTotal: '1000.5555',
        allocatedAmount: '900.1234',
      },
    ],
    ...overrides,
  };
}

function getRenderSurfaces(container: HTMLElement) {
  const portalEl = screen.getByTestId('print-portal-embedded');
  const preview = within(container);
  const printPortal = within(portalEl);
  return {
    preview,
    printPortal,
    all: [preview, printPortal] as const,
  };
}

describe('Phase 1 — PrintableDocumentView VOID Receipt, Defensive Payment Method, and 4-Decimal Precision', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  for (const mode of [
    { label: 'visual layout', visual: true },
    { label: 'legacy layout', visual: false },
  ]) {
    it(`renders prominent VOID banner with persisted void metadata and 4-decimal amounts in ${mode.label} (F-05, F-07)`, () => {
      const voidReceipt = makeReceipt({
        status: 'VOID',
        voidReason: 'Duplicate payment recorded by mistake',
        voidedAt: '2026-05-15T14:30:00.000Z',
        voidedByUserName: 'Chief Audit Officer',
      });

      const { container } = render(
        <PrintableDocumentView
          document={{ type: 'RECEIPT', data: voidReceipt }}
          companyProfile={makeCompanyProfile(mode.visual)}
          currentUser={adminUser}
          embedded={true}
          onClose={vi.fn()}
        />
      );

      for (const surface of getRenderSurfaces(container).all) {
        const topStrip = surface.getByTestId('void-receipt-top-strip');
        expect(topStrip.textContent).toContain('VOID RECEIPT');

        const banner = surface.getByTestId('void-receipt-banner');
        expect(banner.textContent).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
        expect(banner.textContent).toContain('Duplicate payment recorded by mistake');
        expect(banner.textContent).toContain('Chief Audit Officer');
        expect(banner.textContent).toContain('Voided On:');
        expect(surface.getAllByText('$1,250.3456').length).toBeGreaterThan(0);
        expect(surface.getAllByText('$900.1234').length).toBeGreaterThan(0);
        expect(surface.getAllByText('$350.2222').length).toBeGreaterThan(0);
      }
    });

    it(`does not invent missing void metadata on VOID receipt and hides VOID banner on POSTED receipt in ${mode.label} (F-05)`, () => {
      const minimalVoid = makeReceipt({
        status: 'VOID',
        voidReason: null,
        voidedAt: null,
        voidedByUserName: null,
      });

      const { container, unmount } = render(
        <PrintableDocumentView
          document={{ type: 'RECEIPT', data: minimalVoid }}
          companyProfile={makeCompanyProfile(mode.visual)}
          currentUser={adminUser}
          embedded={true}
          onClose={vi.fn()}
        />
      );

      for (const surface of getRenderSurfaces(container).all) {
        const banner = surface.getByTestId('void-receipt-banner');
        expect(banner.textContent).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
        expect(banner.textContent).not.toContain('Void Reason:');
        expect(banner.textContent).not.toContain('Voided On:');
        expect(banner.textContent).not.toContain('Voided By:');
      }
      unmount();

      render(
        <PrintableDocumentView
          document={{ type: 'RECEIPT', data: makeReceipt({ status: 'POSTED' }) }}
          companyProfile={makeCompanyProfile(mode.visual)}
          currentUser={adminUser}
          embedded={true}
          onClose={vi.fn()}
        />
      );

      expect(screen.queryByTestId('void-receipt-banner')).toBeNull();
      expect(screen.queryByTestId('void-receipt-top-strip')).toBeNull();
    });

    it(`omits Voided On row instead of emitting a dash when voidedAt is invalid in ${mode.label} (NEW-06)`, () => {
      const invalidDateVoid = makeReceipt({
        status: 'VOID',
        voidReason: 'Invalid legacy timestamp check',
        voidedAt: 'not-a-valid-date',
        voidedByUserName: 'Finance Controller',
      });

      const { container } = render(
        <PrintableDocumentView
          document={{ type: 'RECEIPT', data: invalidDateVoid }}
          companyProfile={makeCompanyProfile(mode.visual)}
          currentUser={adminUser}
          embedded={true}
          onClose={vi.fn()}
        />
      );

      for (const surface of getRenderSurfaces(container).all) {
        const banner = surface.getByTestId('void-receipt-banner');
        const bannerText = banner.textContent ?? '';
        // Legitimate em dash in the VOID title must still be rendered
        expect(bannerText).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
        expect(bannerText).toContain('Invalid legacy timestamp check');
        expect(bannerText).toContain('Finance Controller');
        // Invalid voidedAt must omit the Voided On row entirely rather than emitting a dash placeholder
        expect(bannerText).not.toContain('Voided On:');
        expect(bannerText.replace('VOID RECEIPT — CANCELLED / NOT VALID', '')).not.toContain('—');
        const detailRowTexts = Array.from(banner.children)
          .slice(2)
          .flatMap((section) => Array.from(section.children).map((row) => row.textContent ?? ''));
        expect(detailRowTexts).toEqual([
          'Void Reason: Invalid legacy timestamp check',
          'Voided By: Finance Controller',
        ]);
      }
    });

    it(`respects showTotalsSummary=false and showTotalsSummary=true in ${mode.label} (NEW-08)`, () => {
      const { container: hiddenContainer, unmount } = render(
        <PrintableDocumentView
          document={{ type: 'RECEIPT', data: makeReceipt() }}
          companyProfile={makeCompanyProfile(mode.visual, { showTotalsSummary: false })}
          currentUser={adminUser}
          embedded={true}
          onClose={vi.fn()}
        />
      );

      for (const surface of getRenderSurfaces(hiddenContainer).all) {
        expect(surface.getAllByText('$1,250.3456').length).toBeGreaterThan(0);
      }
      expect(screen.queryByText(/Allocated to Invoices/i)).toBeNull();
      expect(screen.queryByText(/Unallocated Credit/i)).toBeNull();
      unmount();

      const { container: shownContainer } = render(
        <PrintableDocumentView
          document={{ type: 'RECEIPT', data: makeReceipt() }}
          companyProfile={makeCompanyProfile(mode.visual, { showTotalsSummary: true })}
          currentUser={adminUser}
          embedded={true}
          onClose={vi.fn()}
        />
      );

      for (const surface of getRenderSurfaces(shownContainer).all) {
        expect(surface.getByText(/Allocated to Invoices/i)).toBeTruthy();
        expect(surface.getByText(/Unallocated Credit/i)).toBeTruthy();
        expect(surface.getAllByText('$350.2222').length).toBeGreaterThan(0);
      }
    });

    it(`renders defensively without throwing TypeError if paymentMethod is missing in ${mode.label} (F-06)`, () => {
      const missingMethodReceipt = makeReceipt({
        paymentMethod: undefined as unknown as CustomerReceiptItem['paymentMethod'],
      });

      expect(() =>
        render(
          <PrintableDocumentView
            document={{ type: 'RECEIPT', data: missingMethodReceipt }}
            companyProfile={makeCompanyProfile(mode.visual)}
            currentUser={adminUser}
            embedded={true}
            onClose={vi.fn()}
          />
        )
      ).not.toThrow();

      expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    });
  }

  it('renders VOID receipt banner, top strip, amount, and allocations on Page 1 without false overflow when tableHeadings is unconfigured and preserves distant signatoryLabels (F-05, NEW-05)', () => {
    const profileUnconfigured = makeCompanyProfile(true, { omitTableHeadings: true });
    // Position financialTotals high enough to exercise non-overlapping fallback shift on default A4 portrait
    profileUnconfigured.printSettings!.layouts.RECEIPT.elements.financialTotals = {
      ...profileUnconfigured.printSettings!.layouts.RECEIPT.elements.financialTotals,
      visible: true,
      yMm: 90,
    };
    const savedSignatoryYMm =
      profileUnconfigured.printSettings!.layouts.RECEIPT.elements.signatoryLabels.yMm;

    const cases = [
      {
        label: 'with allocations',
        receipt: makeReceipt({
          status: 'VOID',
          voidReason: 'Bank recall',
          voidedAt: '2026-05-16T08:00:00.000Z',
          voidedByUserName: 'Audit Lead',
        }),
        expectAllocations: true,
      },
      {
        label: 'without allocations',
        receipt: makeReceipt({
          status: 'VOID',
          allocatedTotal: '0.0000',
          unallocatedAmount: '1250.3456',
          allocations: [],
          voidReason: 'Unallocated reversal',
          voidedAt: '2026-05-16T08:05:00.000Z',
          voidedByUserName: 'Audit Lead',
        }),
        expectAllocations: false,
      },
    ];

    for (const c of cases) {
      const { container, unmount } = render(
        <PrintableDocumentView
          document={{ type: 'RECEIPT', data: c.receipt }}
          companyProfile={profileUnconfigured}
          currentUser={adminUser}
          embedded={true}
          onClose={vi.fn()}
        />
      );

      for (const surface of getRenderSurfaces(container).all) {
        expect(surface.getByTestId('void-receipt-top-strip').textContent).toContain('VOID RECEIPT');
        const banner = surface.getByTestId('void-receipt-banner');
        expect(banner.textContent).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
        expect(banner.textContent).toContain(c.receipt.voidReason!);
        expect(banner.textContent).toContain('Audit Lead');
        expect(surface.getAllByText('$1,250.3456').length).toBeGreaterThan(0);
        if (c.expectAllocations) {
          expect(surface.getByText('INV-2026-0701')).toBeTruthy();
        }
      }

      // Single-page invariants: all blocks fit on Page 1 without false multi-page state
      const layoutRoot = container.querySelector('[data-visual-layout-mode]');
      expect(layoutRoot).not.toBeNull();
      expect(layoutRoot?.getAttribute('data-visual-layout-mode')).toBe('single-page');
      expect(layoutRoot?.getAttribute('data-page-count')).toBe('1');
      expect(layoutRoot?.getAttribute('data-page1-overflow')).toBe('false');
      expect(container.querySelector('[data-continuation-header="2"]')).toBeNull();

      // Page-1 blocks must NEVER be marked overflow-continuation
      const page1Blocks = Array.from(
        container.querySelectorAll('[data-visual-page="1"] [data-print-block]')
      );
      expect(page1Blocks.length).toBeGreaterThan(0);
      for (const blk of page1Blocks) {
        expect(blk.getAttribute('data-placement-status')).not.toBe('overflow-continuation');
      }

      const bodyBlock = container.querySelector('[data-print-block="tableHeadings"]');
      expect(bodyBlock).not.toBeNull();
      expect(bodyBlock?.getAttribute('data-placement-status')).toBe('fallback');
      expect(container.innerHTML).not.toMatch(/\bNaN\b/);

      // Colliding financialTotals is shifted cleanly below the fallback receipt body
      const totalsBlock = container.querySelector('[data-print-block="financialTotals"]');
      expect(totalsBlock).not.toBeNull();
      const bodyY = Number(bodyBlock?.getAttribute('data-y-mm'));
      const totalsY = Number(totalsBlock?.getAttribute('data-y-mm'));
      expect(Number.isFinite(bodyY)).toBe(true);
      expect(Number.isFinite(totalsY)).toBe(true);
      expect(totalsY).toBeGreaterThan(bodyY);
      expect(totalsBlock?.getAttribute('data-saved-y-mm')).toBe('90');
      expect(totalsBlock?.getAttribute('data-placement-status')).toBe('shifted-table-overlap');

      // Distant signatoryLabels retains its exact saved position without unnecessary shifting
      const signatoryBlock = container.querySelector('[data-print-block="signatoryLabels"]');
      expect(signatoryBlock).not.toBeNull();
      expect(Number(signatoryBlock?.getAttribute('data-y-mm'))).toBe(savedSignatoryYMm);
      expect(signatoryBlock?.getAttribute('data-placement-status')).toBe('exact');

      unmount();
    }

    // Control: POSTED receipt with unconfigured tableHeadings must NOT show VOID indicators
    render(
      <PrintableDocumentView
        document={{ type: 'RECEIPT', data: makeReceipt({ status: 'POSTED' }) }}
        companyProfile={profileUnconfigured}
        currentUser={adminUser}
        embedded={true}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByTestId('void-receipt-banner')).toBeNull();
    expect(screen.queryByTestId('void-receipt-top-strip')).toBeNull();
  });

  it('creates a valid Page-2 continuation header and consistent placement metadata when a fallback VOID receipt genuinely overflows Page 1', () => {
    const profileUnconfigured = makeCompanyProfile(true, { omitTableHeadings: true });
    profileUnconfigured.printSettings!.layouts.RECEIPT.elements.financialTotals = {
      ...profileUnconfigured.printSettings!.layouts.RECEIPT.elements.financialTotals,
      visible: true,
      yMm: 90,
    };

    const manyAllocations = Array.from({ length: 16 }, (_, idx) => ({
      id: `alloc-overflow-${idx + 1}`,
      receiptId: 'rct-view-overflow',
      invoiceId: `inv-overflow-${idx + 1}`,
      invoiceNumber: `INV-2026-${String(800 + idx + 1)}`,
      invoiceTotal: '100.0000',
      allocatedAmount: '75.0000',
    }));

    const overflowVoidReceipt = makeReceipt({
      id: 'rct-view-overflow',
      status: 'VOID',
      voidReason: 'Multi-invoice settlement reversed after dishonored wire transfer',
      voidedAt: '2026-05-16T09:00:00.000Z',
      voidedByUserName: 'Audit Lead',
      allocations: manyAllocations,
    });

    const { container } = render(
      <PrintableDocumentView
        document={{ type: 'RECEIPT', data: overflowVoidReceipt }}
        companyProfile={profileUnconfigured}
        currentUser={adminUser}
        embedded={true}
        onClose={vi.fn()}
      />
    );

    const layoutRoot = container.querySelector('[data-visual-layout-mode]');
    expect(layoutRoot).not.toBeNull();
    expect(layoutRoot?.getAttribute('data-visual-layout-mode')).toBe('multi-page');
    expect(Number(layoutRoot?.getAttribute('data-page-count'))).toBeGreaterThanOrEqual(2);
    expect(layoutRoot?.getAttribute('data-page1-overflow')).toBe('true');
    expect(container.querySelector('[data-continuation-header="2"]')).not.toBeNull();
    expect(container.innerHTML).not.toMatch(/\bNaN\b/);

    // Page-1 blocks must never be marked overflow-continuation
    const page1Blocks = Array.from(
      container.querySelectorAll('[data-visual-page="1"] [data-print-block]')
    );
    for (const blk of page1Blocks) {
      expect(blk.getAttribute('data-placement-status')).not.toBe('overflow-continuation');
    }

    // Continuation blocks placed on Page 2 must carry overflow-continuation status
    const page2Blocks = Array.from(
      container.querySelectorAll('[data-visual-page="2"] [data-print-block]')
    ).filter((blk) => blk.getAttribute('data-print-block') !== 'footer');
    expect(page2Blocks.length).toBeGreaterThan(0);
    for (const blk of page2Blocks) {
      expect(blk.getAttribute('data-placement-status')).toBe('overflow-continuation');
    }
  });

  it('increases fallback post-table shift when a long wrapped voidReason expands the VOID receipt banner', () => {
    const profileUnconfigured = makeCompanyProfile(true, { omitTableHeadings: true });
    profileUnconfigured.printSettings!.layouts.RECEIPT.elements.financialTotals = {
      ...profileUnconfigured.printSettings!.layouts.RECEIPT.elements.financialTotals,
      visible: true,
      yMm: 90,
    };

    const shortReceipt = makeReceipt({
      status: 'VOID',
      voidReason: 'Bank recall',
      voidedAt: '2026-05-16T08:00:00.000Z',
      voidedByUserName: 'Audit Lead',
    });
    const longReceipt = makeReceipt({
      status: 'VOID',
      voidReason:
        'Duplicate receipt recorded after clearing-house settlement retry; cancelled following treasury reconciliation audit REF-2026-554433 with verified reversal voucher posted to operating bank subledger and customer credit control memo attached.',
      voidedAt: '2026-05-16T08:00:00.000Z',
      voidedByUserName: 'Audit Lead',
    });

    const shortRender = render(
      <PrintableDocumentView
        document={{ type: 'RECEIPT', data: shortReceipt }}
        companyProfile={profileUnconfigured}
        currentUser={adminUser}
        embedded={true}
        onClose={vi.fn()}
      />
    );
    const shortTotalsY = Number(
      shortRender.container
        .querySelector('[data-print-block="financialTotals"]')
        ?.getAttribute('data-y-mm')
    );
    shortRender.unmount();

    const longRender = render(
      <PrintableDocumentView
        document={{ type: 'RECEIPT', data: longReceipt }}
        companyProfile={profileUnconfigured}
        currentUser={adminUser}
        embedded={true}
        onClose={vi.fn()}
      />
    );
    const longTotalsY = Number(
      longRender.container
        .querySelector('[data-print-block="financialTotals"]')
        ?.getAttribute('data-y-mm')
    );

    expect(Number.isFinite(shortTotalsY)).toBe(true);
    expect(Number.isFinite(longTotalsY)).toBe(true);
    expect(longTotalsY).toBeGreaterThan(shortTotalsY);
  });
});
