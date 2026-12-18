import { Request, Response, NextFunction } from 'express';
import {
  AuditSeverity,
  JournalSourceModule,
  ReportExportFormat,
  ReportExportType,
} from '../../shared/types.js';
import { ReportExportService } from '../services/report-export.service.js';

const VALID_REPORT_TYPES = new Set<ReportExportType>([
  'trial-balance',
  'profit-and-loss',
  'balance-sheet',
  'ledger-statement',
  'cash-book',
  'bank-book',
  'day-book',
  'receivables-aging',
  'supplier-payables',
  'sales-tax-summary',
  'audit-trail',
  'financial-integrity',
  'employee-statement',
]);

const VALID_FORMATS = new Set<ReportExportFormat>(['pdf', 'xlsx', 'csv']);

export class ReportExportController {
  /**
   * GET /api/reports/export/:reportType?format=pdf|xlsx|csv&...
   * Strictly read-only, server-authoritative report export endpoint.
   */
  static async exportReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const rawType = String(req.params.reportType || '').trim().toLowerCase();
      if (!VALID_REPORT_TYPES.has(rawType as ReportExportType)) {
        res.status(400).json({
          error: {
            code: 'INVALID_REPORT_TYPE',
            message: `Unsupported reportType "${rawType}".`,
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const rawFormat = String(req.query.format || 'pdf').trim().toLowerCase();
      if (!VALID_FORMATS.has(rawFormat as ReportExportFormat)) {
        res.status(400).json({
          error: {
            code: 'INVALID_EXPORT_FORMAT',
            message: `Unsupported format "${rawFormat}". Supported formats: pdf, xlsx, csv.`,
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const strParam = (val: unknown): string | undefined =>
        typeof val === 'string' && val.trim() ? val.trim() : undefined;

      const rendered = await ReportExportService.exportReport(
        actor,
        rawType as ReportExportType,
        {
          format: rawFormat as ReportExportFormat,
          fromDate: strParam(req.query.fromDate),
          toDate: strParam(req.query.toDate),
          asOfDate: strParam(req.query.asOfDate),
          ledgerId: strParam(req.query.ledgerId),
          employeeId: strParam(req.query.employeeId),
          sourceModule: strParam(req.query.sourceModule) as JournalSourceModule | undefined,
          action: strParam(req.query.action),
          entity: strParam(req.query.entity),
          severity: strParam(req.query.severity)?.toUpperCase() as AuditSeverity | undefined,
          userId: strParam(req.query.userId),
          correlationId: strParam(req.query.correlationId),
        }
      );

      res.setHeader('Content-Type', rendered.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${rendered.filename}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(rendered.buffer);
    } catch (error) {
      next(error);
    }
  }
}
