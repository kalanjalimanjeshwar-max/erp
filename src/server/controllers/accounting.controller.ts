import { Request, Response, NextFunction } from 'express';
import { CoaService } from '../services/coa.service.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import { JournalService } from '../services/journal.service.js';
import { AccountingReportService } from '../services/accounting-report.service.js';
import {
  DAY_BOOK_DEFAULT_LIMIT,
  DAY_BOOK_DEFAULT_PAGE,
  DAY_BOOK_MAX_LIMIT,
  FinancialControlReportService,
} from '../services/financial-control-report.service.js';
import { PermissionService } from '../services/permission.service.js';
import {
  AccountRootType,
  JournalSourceModule,
  JournalStatus,
  CreateAccountGroupRequest,
  CreateAccountLedgerRequest,
  UpdateAccountLedgerRequest,
  CreateJournalEntryRequest,
  UpdateJournalEntryRequest,
} from '../../shared/types.js';

const VALID_JOURNAL_SOURCE_MODULES = new Set<JournalSourceModule>([
  'MANUAL',
  'CONTRA',
  'INVOICE',
  'RECEIPT',
  'PAYMENT_VOUCHER',
  'EXPENSE_CLAIM',
  'PAYROLL',
  'FINAL_SETTLEMENT',
]);

export class AccountingController {
  // ==========================================
  // Chart of Accounts: Groups
  // ==========================================

  static async listGroups(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const groups = await CoaService.listGroups(companyId);
      res.status(200).json(groups);
    } catch (error) {
      next(error);
    }
  }

  static async createGroup(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const input = req.body as CreateAccountGroupRequest;

      const group = await CoaService.createGroup(actor, input, req.correlationId);
      res.status(201).json(group);
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // Chart of Accounts: Ledgers
  // ==========================================

  static async listLedgers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const groupId = req.query.groupId as string | undefined;
      const rootType = req.query.rootType as AccountRootType | undefined;
      const isActive = req.query.isActive !== undefined ? req.query.isActive === 'true' : undefined;
      const search = req.query.search as string | undefined;

      const ledgers = await CoaService.listLedgers(companyId, {
        groupId,
        rootType,
        isActive,
        search,
      });

      res.status(200).json(ledgers);
    } catch (error) {
      next(error);
    }
  }

  static async suggestLedgerCode(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const groupId = String(req.query.groupId || '').trim();

      if (!groupId) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'groupId query parameter is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      if (!isCanonicalUuid(groupId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_GROUP_ID',
            message: 'Valid Account Group ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const suggestion = await CoaService.suggestNextCode(companyId, groupId);
      res.status(200).json(suggestion);
    } catch (error) {
      next(error);
    }
  }

  static async createLedger(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const input = req.body as CreateAccountLedgerRequest;

      const ledger = await CoaService.createLedger(actor, input, req.correlationId);
      res.status(201).json(ledger);
    } catch (error) {
      next(error);
    }
  }

  static async updateLedger(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const ledgerId = req.params.id;
      if (!isCanonicalUuid(ledgerId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_LEDGER_ID',
            message: 'Valid Account Ledger ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const input = req.body as UpdateAccountLedgerRequest;

      const updated = await CoaService.updateLedger(actor, ledgerId, input, req.correlationId);
      res.status(200).json(updated);
    } catch (error) {
      next(error);
    }
  }

  static async toggleLedgerStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const ledgerId = req.params.id;
      if (!isCanonicalUuid(ledgerId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_LEDGER_ID',
            message: 'Valid Account Ledger ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const { isActive } = req.body;

      if (isActive === undefined) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'isActive boolean flag is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      await CoaService.toggleLedgerStatus(actor, ledgerId, Boolean(isActive), req.correlationId);
      res.status(200).json({ success: true, message: 'Ledger status updated successfully.' });
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // Double-Entry Journals
  // ==========================================

  static async listJournals(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const status = req.query.status as JournalStatus | undefined;
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;
      const ledgerId = req.query.ledgerId as string | undefined;
      const search = req.query.search as string | undefined;
      const rawSourceModule =
        typeof req.query.sourceModule === 'string' ? req.query.sourceModule.trim() : undefined;

      let sourceModule: JournalSourceModule | undefined;
      if (rawSourceModule) {
        if (!VALID_JOURNAL_SOURCE_MODULES.has(rawSourceModule as JournalSourceModule)) {
          res.status(400).json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Invalid sourceModule filter "${rawSourceModule}".`,
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
        sourceModule = rawSourceModule as JournalSourceModule;
      }

      const journals = await JournalService.listJournals(companyId, {
        status,
        fromDate,
        toDate,
        ledgerId,
        sourceModule,
        search,
      });

      res.status(200).json(journals);
    } catch (error) {
      next(error);
    }
  }

  static async getJournal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const id = req.params.id;
      if (!isCanonicalUuid(id)) {
        res.status(400).json({
          error: {
            code: 'INVALID_JOURNAL_ID',
            message: 'Valid Journal Entry ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const journal = await JournalService.getJournalById(companyId, id);
      res.status(200).json(journal);
    } catch (error) {
      next(error);
    }
  }

  static async createJournal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const raw = (req.body || {}) as Partial<CreateJournalEntryRequest>;

      const headerIdempotencyKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key'].trim()
          : '';
      const bodyIdempotencyKey =
        typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey.trim() : '';

      if (headerIdempotencyKey && bodyIdempotencyKey && headerIdempotencyKey !== bodyIdempotencyKey) {
        res.status(400).json({
          error: {
            code: 'IDEMPOTENCY_KEY_MISMATCH',
            message: 'Idempotency-Key header and request body idempotencyKey must match.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const idempotencyKey = headerIdempotencyKey || bodyIdempotencyKey || undefined;

      const sanitizedInput: CreateJournalEntryRequest = {
        entryDate: raw.entryDate as string,
        fiscalPeriodId: raw.fiscalPeriodId ?? null,
        narration: raw.narration as string,
        reference: raw.reference ?? null,
        idempotencyKey: idempotencyKey ?? null,
        lines: Array.isArray(raw.lines)
          ? raw.lines.map((line) => ({
              ledgerId: line.ledgerId,
              debit: line.debit,
              credit: line.credit,
              description: line.description ?? null,
            }))
          : [],
        autoPost: Boolean(raw.autoPost),
        dateOverrideReason:
          typeof raw.dateOverrideReason === 'string' ? raw.dateOverrideReason : null,
      };

      if (sanitizedInput.autoPost) {
        const canApprove = await PermissionService.hasPermission(
          actor.companyId,
          actor.role,
          'ACCOUNTING',
          'APPROVE'
        );
        if (!canApprove) {
          res.status(403).json({
            error: {
              code: 'FORBIDDEN',
              message:
                'Forbidden: ACCOUNTING:APPROVE permission is required to auto-post journal entries.',
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
      }

      const journal = await JournalService.createJournal(
        actor,
        sanitizedInput,
        req.correlationId
      );

      res.status(201).json(journal);
    } catch (error) {
      next(error);
    }
  }

  static async updateJournal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const journalId = req.params.id;
      if (!isCanonicalUuid(journalId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_JOURNAL_ID',
            message: 'Valid Journal Entry ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const raw = (req.body || {}) as Partial<UpdateJournalEntryRequest>;
      const sanitizedInput: UpdateJournalEntryRequest = {
        entryDate: raw.entryDate as string,
        fiscalPeriodId: raw.fiscalPeriodId ?? null,
        narration: raw.narration as string,
        reference: raw.reference ?? null,
        lines: Array.isArray(raw.lines)
          ? raw.lines.map((line) => ({
              ledgerId: line.ledgerId,
              debit: line.debit,
              credit: line.credit,
              description: line.description ?? null,
            }))
          : [],
        dateOverrideReason:
          typeof raw.dateOverrideReason === 'string' ? raw.dateOverrideReason : null,
      };

      const journal = await JournalService.updateJournalDraft(
        actor,
        journalId,
        sanitizedInput,
        req.correlationId
      );
      res.status(200).json(journal);
    } catch (error) {
      next(error);
    }
  }

  static async deleteJournal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const journalId = req.params.id;
      if (!isCanonicalUuid(journalId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_JOURNAL_ID',
            message: 'Valid Journal Entry ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await JournalService.deleteJournalDraft(actor, journalId, req.correlationId);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  static async postJournal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const journalId = req.params.id;
      if (!isCanonicalUuid(journalId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_JOURNAL_ID',
            message: 'Valid Journal Entry ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const dateOverrideReason =
        typeof req.body?.dateOverrideReason === 'string' ? req.body.dateOverrideReason : null;

      const journal = await JournalService.postJournal(
        actor,
        journalId,
        req.correlationId,
        undefined,
        { dateOverrideReason }
      );
      res.status(200).json(journal);
    } catch (error) {
      next(error);
    }
  }

  static async reverseJournal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const journalId = req.params.id;
      if (!isCanonicalUuid(journalId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_JOURNAL_ID',
            message: 'Valid Journal Entry ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const { reason } = req.body;

      if (!reason || !reason.trim()) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Reason for reversal is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await JournalService.reverseJournal(
        actor,
        journalId,
        reason.trim(),
        req.correlationId
      );

      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // Financial Reports
  // ==========================================

  static async validateOpeningBalances(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const validation = await AccountingReportService.validateOpeningBalances(companyId);
      res.status(200).json(validation);
    } catch (error) {
      next(error);
    }
  }

  static async getLedgerStatement(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const ledgerId = req.params.ledgerId;
      if (!isCanonicalUuid(ledgerId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_LEDGER_ID',
            message: 'Valid Account Ledger ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const rawPage = req.query.page !== undefined ? Number(req.query.page) : undefined;
      const rawOffset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;

      if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 1000)) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'limit must be an integer between 1 and 1000.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      if (rawPage !== undefined && (!Number.isInteger(rawPage) || rawPage < 1)) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'page must be a positive integer.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      if (rawOffset !== undefined && (!Number.isInteger(rawOffset) || rawOffset < 0)) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'offset must be a non-negative integer.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const resolvedPage =
        rawPage ?? (rawOffset !== undefined ? Math.floor(rawOffset / (rawLimit ?? 200)) + 1 : undefined);

      const report = await AccountingReportService.getLedgerStatement(companyId, ledgerId, {
        fromDate,
        toDate,
        page: resolvedPage,
        limit: rawLimit,
      });

      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getTrialBalance(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;

      const report = await AccountingReportService.getTrialBalance(companyId, {
        fromDate,
        toDate,
      });

      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getProfitAndLoss(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;

      const report = await AccountingReportService.getProfitAndLoss(companyId, {
        fromDate,
        toDate,
      });

      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getBalanceSheet(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const asOfDate = req.query.asOfDate as string | undefined;

      const report = await AccountingReportService.getBalanceSheet(companyId, {
        asOfDate,
      });

      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getCashBook(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const ledgerId =
        typeof req.query.ledgerId === 'string' && req.query.ledgerId.trim()
          ? req.query.ledgerId.trim()
          : undefined;
      if (ledgerId && !isCanonicalUuid(ledgerId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_LEDGER_ID',
            message: 'Valid Account Ledger ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;

      const report = await AccountingReportService.getCashBook(companyId, {
        ledgerId,
        fromDate,
        toDate,
      });

      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getBankBook(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const ledgerId =
        typeof req.query.ledgerId === 'string' && req.query.ledgerId.trim()
          ? req.query.ledgerId.trim()
          : undefined;
      if (ledgerId && !isCanonicalUuid(ledgerId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_LEDGER_ID',
            message: 'Valid Account Ledger ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;

      const report = await AccountingReportService.getBankBook(companyId, {
        ledgerId,
        fromDate,
        toDate,
      });

      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // Batch 9: Financial Control Reports
  // ==========================================

  static async getDayBook(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;
      const rawSourceModule =
        typeof req.query.sourceModule === 'string' && req.query.sourceModule.trim()
          ? req.query.sourceModule.trim()
          : undefined;

      let sourceModule: JournalSourceModule | undefined;
      if (rawSourceModule && rawSourceModule !== 'ALL') {
        if (!VALID_JOURNAL_SOURCE_MODULES.has(rawSourceModule as JournalSourceModule)) {
          res.status(400).json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Invalid sourceModule filter "${rawSourceModule}".`,
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
        sourceModule = rawSourceModule as JournalSourceModule;
      }

      const parseStrictIntQuery = (raw: unknown): number | undefined => {
        if (raw === undefined || raw === '') return undefined;
        if (typeof raw !== 'string') return NaN;
        const trimmed = raw.trim();
        if (!/^-?\d+$/.test(trimmed)) return NaN;
        return Number(trimmed);
      };

      const rawPage = parseStrictIntQuery(req.query.page);
      const rawLimit = parseStrictIntQuery(req.query.limit);
      const rawOffset = parseStrictIntQuery(req.query.offset);

      if (rawPage !== undefined && (!Number.isInteger(rawPage) || rawPage < 1)) {
        res.status(400).json({
          error: {
            code: 'INVALID_PAGINATION',
            message: 'page must be a positive integer.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      if (
        rawLimit !== undefined &&
        (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > DAY_BOOK_MAX_LIMIT)
      ) {
        res.status(400).json({
          error: {
            code: 'INVALID_PAGINATION',
            message: `limit must be an integer between 1 and ${DAY_BOOK_MAX_LIMIT}.`,
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      if (rawOffset !== undefined && (!Number.isInteger(rawOffset) || rawOffset < 0)) {
        res.status(400).json({
          error: {
            code: 'INVALID_PAGINATION',
            message: 'offset must be a non-negative integer.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const limit = rawLimit ?? DAY_BOOK_DEFAULT_LIMIT;
      const page =
        rawPage ??
        (rawOffset !== undefined ? Math.floor(rawOffset / limit) + 1 : DAY_BOOK_DEFAULT_PAGE);

      const report = await FinancialControlReportService.getDayBook(companyId, {
        fromDate,
        toDate,
        sourceModule,
        page,
        limit,
      });
      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getReceivablesAging(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const asOfDate = req.query.asOfDate as string | undefined;
      const report = await FinancialControlReportService.getCustomerReceivablesAging(companyId, {
        asOfDate,
      });
      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getSupplierPayables(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const asOfDate = req.query.asOfDate as string | undefined;
      const report = await FinancialControlReportService.getSupplierPayables(companyId, {
        asOfDate,
      });
      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getSalesTaxSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;
      const report = await FinancialControlReportService.getSalesTaxSummary(companyId, {
        fromDate,
        toDate,
      });
      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  static async getFinancialIntegrity(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const asOfDate = req.query.asOfDate as string | undefined;
      const report = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        companyId,
        { asOfDate }
      );
      res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }
}
