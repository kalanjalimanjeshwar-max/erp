import React, { useEffect, useId, useRef } from 'react';
import {
  X,
  DollarSign,
  CreditCard,
  FileText,
  ArrowLeftRight,
  FileSpreadsheet,
  ShieldAlert,
  Scale,
  Keyboard,
} from 'lucide-react';
import { useVoucherKeyboardNavigation } from './useVoucherKeyboardNavigation.ts';

export type TallyVoucherMode = 'RECEIPT' | 'PAYMENT' | 'QUOTATION' | 'CONTRA' | 'JOURNAL';

export interface TallyVoucherPreviewLine {
  id: string;
  side: 'DR' | 'CR';
  accountLabel: string;
  detail?: string;
  formattedAmount: string;
  tone?: 'default' | 'advance' | 'credit';
}

export interface TallyVoucherPreviewMetric {
  label: string;
  value: string;
  tone?: 'default' | 'positive' | 'warning';
}

export interface TallyVoucherAccountingPreview {
  heading: string;
  postingNote: string;
  lines: TallyVoucherPreviewLine[];
  layout?: 'table' | 'compact';
  totalLabel?: string;
  totalDebitFormatted: string;
  totalCreditFormatted: string;
  metrics?: TallyVoucherPreviewMetric[];
  disclaimer?: string;
}

export interface TallyVoucherEntryModalProps {
  isOpen: boolean;
  mode: TallyVoucherMode;
  title: string;
  subtitle?: string;
  voucherTypeLabel: string;
  voucherNumberDisplay: string;
  statusBadge?: string;
  closeAriaLabel?: string;
  disableEscapeClose?: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  dateControl: React.ReactNode;
  feedbackRegion?: React.ReactNode;
  accountHeaderTitle?: string;
  accountHeaderSubtitle?: string;
  accountHeader: React.ReactNode;
  particularsHeading?: string;
  particularsMeta?: React.ReactNode;
  particularsBody: React.ReactNode;
  accountingPreview?: TallyVoucherAccountingPreview;
  summaryPanel?: React.ReactNode;
  narrationArea: React.ReactNode;
  footerLeftActions?: React.ReactNode;
  footerExtraActions?: React.ReactNode;
  cancelLabel?: string;
  cancelDisabled?: boolean;
  submitLabel: string;
  submittingLabel?: string;
  isSubmitting?: boolean;
  submitDisabled?: boolean;
  canSubmit?: boolean;
  onShortcutSubmit?: () => void;
  submitIcon?: React.ReactNode;
  submitButtonClassName?: string;
  maxWidthClass?: string;
}

const MODE_VISUALS: Record<
  TallyVoucherMode,
  {
    Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
    accentPillClass: string;
    accentRibbonBorder: string;
    accentIconColor: string;
    defaultAccountTitle: string;
    defaultAccountSubtitle: string;
  }
> = {
  RECEIPT: {
    Icon: DollarSign,
    accentPillClass: 'bg-emerald-950/80 text-emerald-300 border-emerald-700/70',
    accentRibbonBorder: 'border-l-emerald-500',
    accentIconColor: 'text-emerald-400',
    defaultAccountTitle: 'Receipt Account & Instrument',
    defaultAccountSubtitle:
      'Specify voucher date, receiving Cash/Bank ledger, and inward payment instrument.',
  },
  PAYMENT: {
    Icon: CreditCard,
    accentPillClass: 'bg-indigo-950/80 text-indigo-300 border-indigo-700/70',
    accentRibbonBorder: 'border-l-indigo-500',
    accentIconColor: 'text-indigo-400',
    defaultAccountTitle: 'Payment Account & Instrument',
    defaultAccountSubtitle:
      'Specify voucher date, paying Bank/Cash account, and outgoing payment instrument.',
  },
  QUOTATION: {
    Icon: FileText,
    accentPillClass: 'bg-sky-950/80 text-sky-300 border-sky-700/70',
    accentRibbonBorder: 'border-l-sky-500',
    accentIconColor: 'text-sky-400',
    defaultAccountTitle: 'Party, Validity & Commercial Header',
    defaultAccountSubtitle:
      'Pre-sales estimate header only. Strictly non-accounting with zero General Ledger impact.',
  },
  CONTRA: {
    Icon: ArrowLeftRight,
    accentPillClass: 'bg-teal-950/80 text-teal-300 border-teal-700/70',
    accentRibbonBorder: 'border-l-teal-500',
    accentIconColor: 'text-teal-400',
    defaultAccountTitle: 'Transfer Modality & Reference',
    defaultAccountSubtitle:
      'Select posting date, transfer preset, and internal instrument reference.',
  },
  JOURNAL: {
    Icon: FileSpreadsheet,
    accentPillClass: 'bg-violet-950/80 text-violet-300 border-violet-700/70',
    accentRibbonBorder: 'border-l-violet-500',
    accentIconColor: 'text-violet-400',
    defaultAccountTitle: 'Voucher Date & Reference',
    defaultAccountSubtitle:
      'Specify entry date and supporting reference for this manual double-entry journal voucher.',
  },
};

export const TallyVoucherEntryModal: React.FC<TallyVoucherEntryModalProps> = ({
  isOpen,
  mode,
  title,
  subtitle,
  voucherTypeLabel,
  voucherNumberDisplay,
  statusBadge,
  closeAriaLabel,
  disableEscapeClose = false,
  onClose,
  onSubmit,
  dateControl,
  feedbackRegion,
  accountHeaderTitle,
  accountHeaderSubtitle,
  accountHeader,
  particularsHeading = 'Particulars & Accounting Details',
  particularsMeta,
  particularsBody,
  accountingPreview,
  summaryPanel,
  narrationArea,
  footerLeftActions,
  footerExtraActions,
  cancelLabel = 'Cancel',
  cancelDisabled = false,
  submitLabel,
  submittingLabel = 'Saving...',
  isSubmitting = false,
  submitDisabled = false,
  canSubmit = true,
  onShortcutSubmit,
  submitIcon,
  submitButtonClassName,
  maxWidthClass = 'max-w-3xl',
}) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const hasFeedback = Boolean(feedbackRegion);

  useVoucherKeyboardNavigation({
    isOpen,
    containerRef: dialogRef,
    formRef,
    onClose,
    disableEscapeClose,
    isSubmitting,
    submitDisabled,
    canSubmit,
    onShortcutSubmit,
  });

  useEffect(() => {
    if (isOpen && hasFeedback && typeof feedbackRef.current?.scrollIntoView === 'function') {
      feedbackRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [isOpen, hasFeedback]);

  if (!isOpen) return null;

  const visuals = MODE_VISUALS[mode];
  const ModeIcon = visuals.Icon;
  const accentPillClass = visuals.accentPillClass;
  const accentRibbonBorder = visuals.accentRibbonBorder;
  const accentIconColor = visuals.accentIconColor;

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="tally-voucher-entry-modal"
      data-voucher-mode={mode}
    >
      <div
        className={`bg-slate-900 border border-slate-800 rounded-2xl ${maxWidthClass} w-full shadow-2xl my-6 overflow-visible`}
      >
        {/* 1. Tally-Style Voucher Header */}
        <div
          className={`px-6 py-4 bg-slate-950/80 rounded-t-2xl border-b border-slate-800 border-l-4 ${accentRibbonBorder}`}
          data-testid="tally-voucher-header"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider border ${accentPillClass}`}
                >
                  <ModeIcon className="w-3.5 h-3.5 shrink-0" aria-hidden={true} />
                  {voucherTypeLabel}
                </span>
                <span className="font-mono text-[11px] text-slate-300 bg-slate-900 border border-slate-800 px-2 py-0.5 rounded">
                  No. {voucherNumberDisplay}
                </span>
                {statusBadge && (
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-300 bg-slate-800/80 border border-slate-700 px-2 py-0.5 rounded">
                    {statusBadge}
                  </span>
                )}
              </div>
              <h3 id={titleId} className="text-base font-bold text-white flex items-center gap-2">
                <ModeIcon className={`w-5 h-5 shrink-0 ${accentIconColor}`} aria-hidden={true} />
                <span>{title}</span>
              </h3>
              {subtitle && (
                <p className="text-[11px] text-slate-400 leading-relaxed">{subtitle}</p>
              )}
            </div>

            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="text-slate-400 hover:text-white transition p-1 rounded-lg hover:bg-slate-800/80 cursor-pointer disabled:opacity-50"
              aria-label={closeAriaLabel || `Close ${title} Modal`}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Form Body */}
        <form ref={formRef} onSubmit={onSubmit} className="p-6 space-y-5">
          {/* 2. Validation & Feedback Region */}
          {feedbackRegion && (
            <div ref={feedbackRef} data-testid="tally-voucher-feedback">
              {feedbackRegion}
            </div>
          )}

          {/* 3. Tally Voucher Date & Account / Party Header Band */}
          <div
            className="rounded-xl bg-slate-950/60 border border-slate-800 p-4 space-y-3"
            data-testid="tally-voucher-account-header"
          >
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 pb-3 border-b border-slate-800/80">
              <div>
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  {accountHeaderTitle || visuals.defaultAccountTitle}
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {accountHeaderSubtitle || visuals.defaultAccountSubtitle}
                </p>
              </div>
              <div className="sm:min-w-[180px]" data-testid="tally-voucher-date-area">
                {dateControl}
              </div>
            </div>

            <div>{accountHeader}</div>
          </div>

          {/* 4. Tally Particulars / Accounting Body Grid */}
          <div
            className="rounded-xl border border-slate-800 bg-slate-900/60 overflow-visible"
            data-testid="tally-voucher-particulars"
          >
            <div className="px-4 py-2.5 bg-slate-800/70 rounded-t-xl border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
                {particularsHeading}
              </h4>
              {particularsMeta && (
                <div className="text-[11px] text-slate-400">{particularsMeta}</div>
              )}
            </div>
            <div className="p-4 space-y-4">{particularsBody}</div>
          </div>

          {/* 5. Live Informational Dr/Cr Summary Preview (Accounting Vouchers Only) OR Non-Accounting Summary Panel */}
          {accountingPreview ? (
            <div
              className="rounded-xl border border-slate-800 bg-slate-950/70 overflow-hidden"
              data-testid="tally-voucher-drcr-preview"
            >
              <div className="px-4 py-2.5 bg-slate-900/90 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Scale className={`w-4 h-4 shrink-0 ${accentIconColor}`} aria-hidden="true" />
                  <span>{accountingPreview.heading}</span>
                </div>
                <span className="text-[10px] font-medium text-slate-400">
                  {accountingPreview.postingNote}
                </span>
              </div>

              <div className="p-3.5 space-y-3">
                {accountingPreview.layout === 'compact' ? (
                  <div className="space-y-2.5" data-testid="tally-voucher-drcr-compact">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs font-mono">
                      <div className="rounded-lg bg-slate-900/80 border border-slate-800 px-3 py-2 flex items-center justify-between gap-2">
                        <span className="font-sans text-[11px] text-slate-400">Total Debit</span>
                        <span className="font-bold text-emerald-300 tabular-nums">
                          {accountingPreview.totalDebitFormatted}
                        </span>
                      </div>
                      <div className="rounded-lg bg-slate-900/80 border border-slate-800 px-3 py-2 flex items-center justify-between gap-2">
                        <span className="font-sans text-[11px] text-slate-400">Total Credit</span>
                        <span className="font-bold text-sky-300 tabular-nums">
                          {accountingPreview.totalCreditFormatted}
                        </span>
                      </div>
                      <div className="rounded-lg bg-slate-900/80 border border-slate-800 px-3 py-2 flex items-center justify-between gap-2">
                        <span className="font-sans text-[11px] text-slate-400">Equilibrium</span>
                        <span className="font-sans font-semibold text-slate-200 truncate">
                          {accountingPreview.totalLabel || 'Balanced Entry'}
                        </span>
                      </div>
                    </div>

                    {accountingPreview.lines.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {accountingPreview.lines.map((line) => (
                          <div
                            key={line.id}
                            data-testid={`tally-preview-line-${line.side.toLowerCase()}`}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900/80 border border-slate-800 text-[11px]"
                          >
                            <span
                              className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                                line.side === 'DR'
                                  ? line.tone === 'advance'
                                    ? 'bg-amber-950/70 text-amber-300 border border-amber-800/60'
                                    : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/60'
                                  : 'bg-sky-950/70 text-sky-300 border border-sky-800/60'
                              }`}
                            >
                              {line.side === 'DR' ? 'Dr' : 'Cr'}
                            </span>
                            <span className="text-slate-200 font-medium">{line.accountLabel}</span>
                            <span
                              className={`font-mono font-semibold tabular-nums ${
                                line.side === 'DR' ? 'text-emerald-300' : 'text-sky-300'
                              }`}
                            >
                              {line.formattedAmount}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-800/80">
                        <tr>
                          <th className="py-1.5 pr-2 w-14">Dr/Cr</th>
                          <th className="py-1.5 px-2">Ledger / Account</th>
                          <th className="py-1.5 px-2 text-right w-32">Debit</th>
                          <th className="py-1.5 pl-2 text-right w-32">Credit</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {accountingPreview.lines.map((line) => (
                          <tr key={line.id} data-testid={`tally-preview-line-${line.side.toLowerCase()}`}>
                            <td className="py-2 pr-2 font-mono font-bold">
                              <span
                                className={`inline-block px-1.5 py-0.5 rounded text-[10px] ${
                                  line.side === 'DR'
                                    ? line.tone === 'advance'
                                      ? 'bg-amber-950/70 text-amber-300 border border-amber-800/60'
                                      : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/60'
                                    : 'bg-sky-950/70 text-sky-300 border border-sky-800/60'
                                }`}
                              >
                                {line.side === 'DR' ? 'Dr' : 'Cr'}
                              </span>
                            </td>
                            <td className="py-2 px-2">
                              <div className="text-slate-200 font-medium">{line.accountLabel}</div>
                              {line.detail && (
                                <div className="text-[10px] text-slate-400 mt-0.5">{line.detail}</div>
                              )}
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums text-emerald-300 font-semibold">
                              {line.side === 'DR' ? line.formattedAmount : '—'}
                            </td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums text-sky-300 font-semibold">
                              {line.side === 'CR' ? line.formattedAmount : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot className="border-t border-slate-700/80 bg-slate-900/50">
                        <tr className="text-[11px] font-mono font-bold text-slate-200">
                          <td colSpan={2} className="py-2 pr-2 uppercase tracking-wider text-slate-400">
                            {accountingPreview.totalLabel || 'Total (Balanced Entry)'}
                          </td>
                          <td className="py-2 px-2 text-right tabular-nums text-emerald-300">
                            {accountingPreview.totalDebitFormatted}
                          </td>
                          <td className="py-2 pl-2 text-right tabular-nums text-sky-300">
                            {accountingPreview.totalCreditFormatted}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}

                {accountingPreview.metrics && accountingPreview.metrics.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {accountingPreview.metrics.map((metric) => (
                      <div
                        key={metric.label}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono border ${
                          metric.tone === 'positive'
                            ? 'bg-emerald-950/50 border-emerald-800/60 text-emerald-300'
                            : metric.tone === 'warning'
                            ? 'bg-amber-950/50 border-amber-800/60 text-amber-300'
                            : 'bg-slate-900 border-slate-800 text-slate-300'
                        }`}
                      >
                        <span className="text-slate-400 font-sans">{metric.label}:</span>
                        <span className="font-semibold">{metric.value}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex items-start gap-1.5 text-[11px] text-slate-400 pt-1 border-t border-slate-800/60">
                  <ShieldAlert className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    {accountingPreview.disclaimer ||
                      'Informational preview only. Authoritative double-entry journal lines are validated and posted by the backend General Ledger engine.'}
                  </span>
                </div>
              </div>
            </div>
          ) : summaryPanel ? (
            <div data-testid="tally-voucher-summary">{summaryPanel}</div>
          ) : null}

          {/* 6. Narration / Notes Area */}
          <div data-testid="tally-voucher-narration">{narrationArea}</div>

          {/* 7. Consistent Footer */}
          <div className="pt-4 border-t border-slate-800 space-y-2.5" data-testid="tally-voucher-footer">
            <div
              className={`flex flex-wrap items-center ${
                footerLeftActions ? 'justify-between' : 'justify-end'
              } gap-3`}
            >
              {footerLeftActions && (
                <div className="flex items-center gap-2">{footerLeftActions}</div>
              )}
              <div className="flex flex-wrap items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={cancelDisabled}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium rounded-lg transition cursor-pointer disabled:opacity-50"
                >
                  {cancelLabel}
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || submitDisabled || !canSubmit}
                  className={
                    submitButtonClassName ||
                    'px-5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
                  }
                >
                  <span>{isSubmitting ? submittingLabel : submitLabel}</span>
                  {!isSubmitting && submitIcon}
                </button>
                {footerExtraActions}
              </div>
            </div>
            <div
              className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-[10px] text-slate-500"
              data-testid="tally-voucher-keyboard-hints"
            >
              <span className="inline-flex items-center gap-1">
                <Keyboard className="w-3 h-3 text-slate-500" aria-hidden="true" />
                <span>Enter: Next field</span>
              </span>
              <span>↑↓: Navigate options / rows</span>
              <span>Ctrl+Enter: Save</span>
              <span>Esc: Close</span>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
