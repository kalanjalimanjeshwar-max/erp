import { Request, Response, NextFunction } from 'express';
import { PaymentVoucherService } from '../services/payment-voucher.service.js';
import { PermissionService } from '../services/permission.service.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import {
  CancelPaymentVoucherRequest,
  CreatePaymentVoucherRequest,
  PaymentVoucherCategory,
  PaymentVoucherStatus,
  ReturnPaymentVoucherToDraftRequest,
  ReversePaymentVoucherRequest,
  UpdatePaymentVoucherRequest,
} from '../../shared/types.js';

function readOptionalQueryString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class PaymentVoucherController {
  static async getEligibleLedgers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;
      const category = String(req.query.category || '').trim() as PaymentVoucherCategory;
      const result = await PaymentVoucherService.getEligibleLedgers(companyId, category);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const companyId = actor.companyId;
      const status = readOptionalQueryString(req.query.status) as PaymentVoucherStatus | undefined;
      const category = readOptionalQueryString(req.query.category) as PaymentVoucherCategory | undefined;
      const paidToLedgerId = readOptionalQueryString(req.query.paidToLedgerId);
      const bankAccountId = readOptionalQueryString(req.query.bankAccountId);
      const finalSettlementId = readOptionalQueryString(req.query.finalSettlementId);
      const branchId = readOptionalQueryString(req.query.branchId);
      const fromDate = readOptionalQueryString(req.query.fromDate);
      const toDate = readOptionalQueryString(req.query.toDate);
      const search = readOptionalQueryString(req.query.search);

      const items = await PaymentVoucherService.listPaymentVouchers(
        companyId,
        {
          status,
          category,
          paidToLedgerId,
          bankAccountId,
          finalSettlementId,
          branchId,
          fromDate,
          toDate,
          search,
        },
        actor
      );

      res.status(200).json(items);
    } catch (error) {
      next(error);
    }
  }

  static async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const item = await PaymentVoucherService.getPaymentVoucherById(
        actor.companyId,
        req.params.id,
        undefined,
        actor
      );
      res.status(200).json(item);
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const body = req.body as CreatePaymentVoucherRequest;
      const requestedFinalSettlementId =
        typeof body?.finalSettlementId === 'string' ? body.finalSettlementId.trim() : '';
      if (requestedFinalSettlementId.length > 0) {
        BranchScopePolicy.assertCompanyWideOnly(actor, 'create Final Settlement payout vouchers');
        const canEditFinalSettlement = await PermissionService.hasPermission(
          actor.companyId,
          actor.role,
          'FINAL_SETTLEMENT',
          'EDIT'
        );
        if (!canEditFinalSettlement) {
          res.status(403).json({
            error: {
              code: 'FORBIDDEN_PERMISSION_DENIED',
              message:
                'Permission denied: FINAL_SETTLEMENT:EDIT is required to create a Final Settlement payout voucher.',
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
      }
      const headerIdempotencyKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;

      const created = await PaymentVoucherService.createPaymentVoucher(
        actor,
        {
          ...body,
          idempotencyKey: body?.idempotencyKey ?? headerIdempotencyKey,
        },
        req.correlationId
      );

      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const input = req.body as UpdatePaymentVoucherRequest;
      const updated = await PaymentVoucherService.updatePaymentVoucher(
        actor,
        req.params.id,
        input,
        req.correlationId
      );
      res.status(200).json(updated);
    } catch (error) {
      next(error);
    }
  }

  static async approve(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const approved = await PaymentVoucherService.approvePaymentVoucher(
        actor,
        req.params.id,
        req.correlationId
      );
      res.status(200).json(approved);
    } catch (error) {
      next(error);
    }
  }

  static async returnToDraft(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const { reason } = (req.body || {}) as ReturnPaymentVoucherToDraftRequest;
      const returned = await PaymentVoucherService.returnToDraft(
        actor,
        req.params.id,
        reason,
        req.correlationId
      );
      res.status(200).json(returned);
    } catch (error) {
      next(error);
    }
  }

  static async cancel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const { reason } = (req.body || {}) as CancelPaymentVoucherRequest;
      const cancelled = await PaymentVoucherService.cancelPaymentVoucher(
        actor,
        req.params.id,
        reason,
        req.correlationId
      );
      res.status(200).json(cancelled);
    } catch (error) {
      next(error);
    }
  }

  static async post(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const posted = await PaymentVoucherService.postPaymentVoucher(
        actor,
        req.params.id,
        req.correlationId
      );
      res.status(200).json(posted);
    } catch (error) {
      next(error);
    }
  }

  static async reverse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const { reason } = (req.body || {}) as ReversePaymentVoucherRequest;
      const reversed = await PaymentVoucherService.reversePaymentVoucher(
        actor,
        req.params.id,
        reason,
        req.correlationId
      );
      res.status(200).json(reversed);
    } catch (error) {
      next(error);
    }
  }
}
