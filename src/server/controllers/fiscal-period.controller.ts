import { Request, Response, NextFunction } from 'express';
import { FiscalPeriodService } from '../services/fiscal-period.service.js';
import { isCanonicalUuid } from '../db/tx-safety.js';

export class FiscalPeriodController {
  /**
   * GET /api/accounting/fiscal-periods
   */
  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const periods = await FiscalPeriodService.listPeriods(companyId);
      res.status(200).json(periods);
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/accounting/fiscal-periods
   */
  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const created = await FiscalPeriodService.createPeriod(actor, req.body, req.correlationId);
      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/accounting/fiscal-periods/generate-year
   */
  static async generateYear(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const periods = await FiscalPeriodService.generateFiscalYearPeriods(
        actor,
        req.body,
        req.correlationId
      );
      res.status(201).json(periods);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/accounting/fiscal-periods/:id/blockers
   */
  static async getBlockers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const periodId = String(req.params.id || '').trim();
      if (!isCanonicalUuid(periodId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_FISCAL_PERIOD_ID',
            message: 'Valid Fiscal Period ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const companyId = req.user!.companyId;
      const blockers = await FiscalPeriodService.getBlockersForPeriodId(companyId, periodId);
      res.status(200).json(blockers);
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/accounting/fiscal-periods/:id/close
   */
  static async close(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const periodId = String(req.params.id || '').trim();
      if (!isCanonicalUuid(periodId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_FISCAL_PERIOD_ID',
            message: 'Valid Fiscal Period ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const actor = req.user!;
      const result = await FiscalPeriodService.closePeriod(
        actor,
        periodId,
        req.body,
        req.correlationId
      );
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/accounting/fiscal-periods/:id/reopen
   */
  static async reopen(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const periodId = String(req.params.id || '').trim();
      if (!isCanonicalUuid(periodId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_FISCAL_PERIOD_ID',
            message: 'Valid Fiscal Period ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const actor = req.user!;
      const result = await FiscalPeriodService.reopenPeriod(
        actor,
        periodId,
        req.body,
        req.correlationId
      );
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/accounting/fiscal-periods/:id/lock
   */
  static async lock(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const periodId = String(req.params.id || '').trim();
      if (!isCanonicalUuid(periodId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_FISCAL_PERIOD_ID',
            message: 'Valid Fiscal Period ID (UUID) is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }
      const actor = req.user!;
      const result = await FiscalPeriodService.lockPeriod(
        actor,
        periodId,
        req.body,
        req.correlationId
      );
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }
}
