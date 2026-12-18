import { Request, Response, NextFunction } from 'express';
import { ContraService } from '../services/contra.service.js';
import { PermissionService } from '../services/permission.service.js';
import { CreateContraEntryRequest, JournalStatus } from '../../shared/types.js';

export class ContraController {
  static async getEligibleLedgers(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const eligible = await ContraService.getEligibleLedgers(companyId);
      res.status(200).json(eligible);
    } catch (error) {
      next(error);
    }
  }
  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const status = req.query.status as JournalStatus | undefined;
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;
      const search = req.query.search as string | undefined;

      const entries = await ContraService.listContraEntries(companyId, {
        status,
        fromDate,
        toDate,
        search,
      });

      res.status(200).json(entries);
    } catch (error) {
      next(error);
    }
  }

  static async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const id = req.params.id;

      const entry = await ContraService.getContraEntryById(companyId, id);
      res.status(200).json(entry);
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const raw = (req.body || {}) as Partial<CreateContraEntryRequest>;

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

      const sanitizedInput: CreateContraEntryRequest = {
        entryDate: raw.entryDate as string,
        sourceLedgerId: raw.sourceLedgerId as string,
        destinationLedgerId: raw.destinationLedgerId as string,
        amount: raw.amount as string,
        contraType: raw.contraType,
        reference: raw.reference ?? null,
        narration: raw.narration ?? null,
        fiscalPeriodId: raw.fiscalPeriodId ?? null,
        autoPost: Boolean(raw.autoPost),
        idempotencyKey: idempotencyKey ?? null,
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
                'Forbidden: ACCOUNTING:APPROVE permission is required to auto-post contra entries.',
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
      }

      const entry = await ContraService.createContraEntry(
        actor,
        sanitizedInput,
        req.correlationId
      );

      res.status(201).json(entry);
    } catch (error) {
      next(error);
    }
  }

  static async post(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const id = req.params.id;
      const dateOverrideReason =
        typeof req.body?.dateOverrideReason === 'string' ? req.body.dateOverrideReason : null;

      const entry = await ContraService.postContraEntry(actor, id, req.correlationId, undefined, {
        dateOverrideReason,
      });
      res.status(200).json(entry);
    } catch (error) {
      next(error);
    }
  }

  static async reverse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const id = req.params.id;
      const { reason } = req.body;

      if (!reason || !reason.trim()) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Reason for contra reversal is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await ContraService.reverseContraEntry(
        actor,
        id,
        reason.trim(),
        req.correlationId
      );

      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }
}
