import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  FinalSettlementService,
  FinalSettlementServiceError,
} from '../services/final-settlement.service.js';
import { isCanonicalUuid } from '../db/tx-safety.js';

// Decimal(18,4) capacity: at most 14 integer digits and up to 4 fractional digits
const STRICT_DECIMAL_18_4_REGEX = /^\d{1,14}(?:\.\d{1,4})?$/;
const MAX_SEARCH_QUERY_LENGTH = 200;

const canonicalUuidSchema = z
  .string()
  .trim()
  .refine((val) => isCanonicalUuid(val), { message: 'Must be a valid canonical UUID.' });

const positiveDecimalSchema = z
  .string()
  .trim()
  .refine((val) => STRICT_DECIMAL_18_4_REGEX.test(val), {
    message:
      'Amount must be a positive decimal string within Decimal(18,4) capacity (up to 14 integer digits and up to 4 decimal places).',
  })
  .refine((val) => /[1-9]/.test(val), {
    message: 'Amount must be greater than zero.',
  });

const createFinalSettlementSchema = z
  .object({
    employeeId: canonicalUuidSchema,
    idempotencyKey: z
      .string()
      .trim()
      .min(1)
      .max(64, 'Idempotency key must not exceed 64 characters.')
      .nullable()
      .optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

const calendarDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format.');

const calculateFinalSettlementSchema = z
  .object({
    selectedAdvanceRecoveries: z
      .array(
        z
          .object({
            paymentVoucherId: canonicalUuidSchema,
            advanceAllocationId: canonicalUuidSchema.nullable().optional(),
            recoveryAmount: positiveDecimalSchema,
            notes: z.string().max(1000).nullable().optional(),
          })
          .strict()
      )
      .max(500, 'At most 500 advance recoveries may be selected in a single calculation.')
      .optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

const approveAccountsSchema = z
  .object({
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

const cancelSettlementSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1, 'A non-blank cancellation reason is required.')
      .max(1000, 'Cancellation reason must not exceed 1000 characters.'),
  })
  .strict();

const postSettlementSchema = z
  .object({
    postingDate: calendarDateSchema,
    payrollExpenseLedgerId: canonicalUuidSchema.nullable().optional(),
    deductionsLedgerId: canonicalUuidSchema.nullable().optional(),
    recoverableLedgerId: canonicalUuidSchema.nullable().optional(),
    fiscalPeriodId: canonicalUuidSchema.nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

const reverseSettlementSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1, 'A non-blank reversal reason is required.')
      .max(1000, 'Reversal reason must not exceed 1000 characters.'),
  })
  .strict();

const createPayoutSchema = z
  .object({
    voucherDate: calendarDateSchema,
    employeeId: canonicalUuidSchema.nullable().optional(),
    paidToLedgerId: canonicalUuidSchema.nullable().optional(),
    bankAccountId: canonicalUuidSchema.nullable().optional(),
    paymentFromLedgerId: canonicalUuidSchema.nullable().optional(),
    amount: z.union([positiveDecimalSchema, z.number().finite().positive()]),
    paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT_CARD', 'OTHER']),
    referenceNumber: z.string().max(128).nullable().optional(),
    payeeName: z.string().max(128).nullable().optional(),
    narration: z
      .string()
      .trim()
      .min(1, 'Narration is required for a Final Settlement payout.')
      .max(2000, 'Narration must not exceed 2000 characters.'),
    idempotencyKey: z
      .string()
      .trim()
      .min(1)
      .max(64, 'Idempotency key must not exceed 64 characters.')
      .nullable()
      .optional(),
  })
  .strict();

function readOptionalQueryString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertParamUuid(id: unknown, label = 'final settlement id'): string {
  if (typeof id !== 'string' || !isCanonicalUuid(id.trim())) {
    throw new FinalSettlementServiceError(
      `Invalid ${label}: canonical UUID required.`,
      400,
      'INVALID_UUID'
    );
  }
  return id.trim();
}

/**
 * CoreERP Phase 5E-C1 / 5E-C2-B / 5E-C2-C2 Final Settlement Controller.
 * Exposes lifecycle endpoints (list, detail, create draft, calculate & save,
 * accounts approval, cancel, GL posting, GL reversal, and linked payout listing/creation).
 * Recovery receipt and write-off endpoints remain deferred to Phase 5E-C2-C3/C4.
 */
export class FinalSettlementController {
  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const search = readOptionalQueryString(req.query.search);
      if (search && search.length > MAX_SEARCH_QUERY_LENGTH) {
        throw new FinalSettlementServiceError(
          `Search query must not exceed ${MAX_SEARCH_QUERY_LENGTH} characters.`,
          400,
          'VALIDATION_ERROR'
        );
      }

      const items = await FinalSettlementService.listSettlements(req.user!, {
        status: readOptionalQueryString(req.query.status),
        employeeId: readOptionalQueryString(req.query.employeeId),
        branchId: readOptionalQueryString(req.query.branchId),
        search,
      });
      res.status(200).json(items);
    } catch (error) {
      next(error);
    }
  }

  static async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const item = await FinalSettlementService.getSettlementById(req.user!, id);
      res.status(200).json(item);
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = createFinalSettlementSchema.parse(req.body ?? {});
      const created = await FinalSettlementService.createDraftSettlement(
        req.user!,
        {
          employeeId: parsed.employeeId,
          idempotencyKey: parsed.idempotencyKey ?? null,
          notes: parsed.notes ?? null,
        },
        req.correlationId
      );
      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  }

  static async calculate(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const parsed = calculateFinalSettlementSchema.parse(req.body ?? {});
      const calculated = await FinalSettlementService.calculateAndSaveSettlement(
        req.user!,
        id,
        parsed,
        req.correlationId
      );
      res.status(200).json(calculated);
    } catch (error) {
      next(error);
    }
  }

  static async approveAccounts(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const parsed = approveAccountsSchema.parse(req.body ?? {});
      const approved = await FinalSettlementService.approveAccounts(
        req.user!,
        id,
        parsed.notes ?? null,
        req.correlationId
      );
      res.status(200).json(approved);
    } catch (error) {
      next(error);
    }
  }

  static async cancel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const parsed = cancelSettlementSchema.parse(req.body ?? {});
      const cancelled = await FinalSettlementService.cancelSettlement(
        req.user!,
        id,
        parsed.reason,
        req.correlationId
      );
      res.status(200).json(cancelled);
    } catch (error) {
      next(error);
    }
  }

  static async post(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const parsed = postSettlementSchema.parse(req.body ?? {});
      const posted = await FinalSettlementService.postSettlement(
        req.user!,
        id,
        {
          postingDate: parsed.postingDate,
          payrollExpenseLedgerId: parsed.payrollExpenseLedgerId ?? null,
          deductionsLedgerId: parsed.deductionsLedgerId ?? null,
          recoverableLedgerId: parsed.recoverableLedgerId ?? null,
          fiscalPeriodId: parsed.fiscalPeriodId ?? null,
          notes: parsed.notes,
        },
        req.correlationId
      );
      res.status(200).json(posted);
    } catch (error) {
      next(error);
    }
  }

  static async reverse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const parsed = reverseSettlementSchema.parse(req.body ?? {});
      const reversed = await FinalSettlementService.reverseSettlement(
        req.user!,
        id,
        { reason: parsed.reason },
        req.correlationId
      );
      res.status(200).json(reversed);
    } catch (error) {
      next(error);
    }
  }

  static async listPayouts(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const result = await FinalSettlementService.listPayouts(req.user!, id);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  static async createPayout(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id);
      const parsed = createPayoutSchema.parse(req.body ?? {});
      const headerIdempotencyKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key'].trim()
          : undefined;
      const created = await FinalSettlementService.createPayout(
        req.user!,
        id,
        {
          voucherDate: parsed.voucherDate,
          employeeId: parsed.employeeId ?? null,
          paidToLedgerId: parsed.paidToLedgerId ?? null,
          bankAccountId: parsed.bankAccountId ?? null,
          paymentFromLedgerId: parsed.paymentFromLedgerId ?? null,
          amount: parsed.amount!,
          paymentMethod: parsed.paymentMethod,
          referenceNumber: parsed.referenceNumber ?? null,
          payeeName: parsed.payeeName ?? null,
          narration: parsed.narration,
          idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey ?? null,
        },
        req.correlationId
      );
      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  }
}
