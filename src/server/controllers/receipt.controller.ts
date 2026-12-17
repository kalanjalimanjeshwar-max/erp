import { Request, Response } from 'express';
import { ReceiptService } from '../services/receipt.service.js';
import { AuthUser, ReceiptStatus } from '../../shared/types.js';

export class ReceiptController {
  static async getEligibleLedgers(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const eligible = await ReceiptService.getEligibleReceivingLedgers(actor.companyId);
      res.status(200).json(eligible);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      res.status(status).json({
        error: {
          code: 'RECEIPT_ELIGIBLE_LEDGERS_FAILED',
          message: (err as Error).message,
        },
      });
    }
  }

  static async list(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const { customerId, status, fromDate, toDate, search } = req.query;

      const receipts = await ReceiptService.listReceipts(actor.companyId, {
        customerId: typeof customerId === 'string' ? customerId : undefined,
        status: typeof status === 'string' ? (status as ReceiptStatus) : undefined,
        fromDate: typeof fromDate === 'string' ? fromDate : undefined,
        toDate: typeof toDate === 'string' ? toDate : undefined,
        search: typeof search === 'string' ? search : undefined,
      });

      res.json(receipts);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      res.status(status).json({
        error: {
          code: 'RECEIPT_LIST_FAILED',
          message: (err as Error).message,
        },
      });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const receipt = await ReceiptService.getReceiptById(actor.companyId, req.params.id);
      res.json(receipt);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      res.status(status).json({
        error: {
          code: 'RECEIPT_NOT_FOUND',
          message: (err as Error).message,
        },
      });
    }
  }

  static async create(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const headerIdempotencyKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key'].trim()
          : '';
      const bodyIdempotencyKey =
        typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey.trim() : '';

      if (headerIdempotencyKey && bodyIdempotencyKey && headerIdempotencyKey !== bodyIdempotencyKey) {
        res.status(400).json({
          error: {
            code: 'IDEMPOTENCY_KEY_MISMATCH',
            message: 'Idempotency-Key header and request body idempotencyKey must match.',
          },
        });
        return;
      }

      const resolvedIdempotencyKey = headerIdempotencyKey || bodyIdempotencyKey || undefined;
      const correlationId =
        typeof req.headers['x-correlation-id'] === 'string'
          ? req.headers['x-correlation-id']
          : undefined;

      const receipt = await ReceiptService.createReceipt(
        actor,
        {
          ...req.body,
          ...(resolvedIdempotencyKey ? { idempotencyKey: resolvedIdempotencyKey } : {}),
        },
        correlationId
      );
      res.status(201).json(receipt);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      const code = (err as { code?: string }).code || 'RECEIPT_CREATE_FAILED';
      res.status(status).json({
        error: {
          code,
          message: (err as Error).message,
        },
      });
    }
  }

  static async void(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const { reason } = req.body;
      if (!reason || !reason.trim()) {
        res.status(400).json({
          error: {
            code: 'VOID_REASON_REQUIRED',
            message: 'A void reason is required.',
          },
        });
        return;
      }

      const correlationId =
        typeof req.headers['x-correlation-id'] === 'string'
          ? req.headers['x-correlation-id']
          : undefined;

      const receipt = await ReceiptService.voidReceipt(
        actor,
        req.params.id,
        reason,
        correlationId
      );
      res.json(receipt);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      const code = (err as { code?: string }).code || 'RECEIPT_VOID_FAILED';
      res.status(status).json({
        error: {
          code,
          message: (err as Error).message,
        },
      });
    }
  }
}
