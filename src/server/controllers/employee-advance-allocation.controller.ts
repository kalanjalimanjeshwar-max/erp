import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  EmployeeAdvanceAllocationError,
  EmployeeAdvanceAllocationService,
} from '../services/employee-advance-allocation.service.js';
import { isCanonicalUuid } from '../db/tx-safety.js';

const STRICT_DECIMAL_4DP_REGEX = /^\d+(?:\.\d{1,4})?$/;

const canonicalUuidSchema = z
  .string()
  .trim()
  .refine((val) => isCanonicalUuid(val), { message: 'Must be a valid canonical UUID.' });

const allocatedAmountSchema = z
  .string()
  .trim()
  .refine((val) => STRICT_DECIMAL_4DP_REGEX.test(val), {
    message: 'allocatedAmount must be a positive decimal string with up to 4 decimal places.',
  })
  .refine((val) => /[1-9]/.test(val), {
    message: 'allocatedAmount must be greater than zero.',
  });

const createAllocationSchema = z
  .object({
    employeeId: canonicalUuidSchema,
    paymentVoucherId: canonicalUuidSchema,
    paymentVoucherLineId: canonicalUuidSchema.nullable().optional(),
    advanceLedgerId: canonicalUuidSchema.nullable().optional(),
    allocatedAmount: allocatedAmountSchema,
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

const reasonSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1, 'A non-blank reason is required.')
      .max(1000, 'Reason must not exceed 1000 characters.'),
  })
  .strict();

function readOptionalQueryString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertParamUuid(id: unknown, label = 'id'): string {
  if (typeof id !== 'string' || !isCanonicalUuid(id.trim())) {
    throw new EmployeeAdvanceAllocationError(
      `Invalid ${label}: canonical UUID required.`,
      400,
      'INVALID_UUID'
    );
  }
  return id.trim();
}

export class EmployeeAdvanceAllocationController {
  static async listEligibleVouchers(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const items = await EmployeeAdvanceAllocationService.listEligibleVouchers(req.user!);
      res.status(200).json(items);
    } catch (error) {
      next(error);
    }
  }

  static async listEmployees(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const rawPage = readOptionalQueryString(req.query.page);
      const rawLimit = readOptionalQueryString(req.query.limit);
      let page: number | undefined;
      let limit: number | undefined;
      if (rawPage !== undefined) {
        if (!/^[1-9]\d*$/.test(rawPage)) {
          throw new EmployeeAdvanceAllocationError(
            'Query parameter page must be a positive integer.',
            400,
            'VALIDATION_ERROR'
          );
        }
        page = Number.parseInt(rawPage, 10);
      }
      if (rawLimit !== undefined) {
        if (!/^[1-9]\d*$/.test(rawLimit)) {
          throw new EmployeeAdvanceAllocationError(
            'Query parameter limit must be a positive integer.',
            400,
            'VALIDATION_ERROR'
          );
        }
        limit = Number.parseInt(rawLimit, 10);
      }
      const result = await EmployeeAdvanceAllocationService.listAllocationEmployeeOptions(
        req.user!,
        {
          search: readOptionalQueryString(req.query.search),
          branchId: readOptionalQueryString(req.query.branchId),
          page,
          limit,
        }
      );
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const items = await EmployeeAdvanceAllocationService.listAllocations(req.user!, {
        status: readOptionalQueryString(req.query.status),
        employeeId: readOptionalQueryString(req.query.employeeId),
        paymentVoucherId: readOptionalQueryString(req.query.paymentVoucherId),
        paymentVoucherLineId: readOptionalQueryString(req.query.paymentVoucherLineId),
        advanceLedgerId: readOptionalQueryString(req.query.advanceLedgerId),
        branchId: readOptionalQueryString(req.query.branchId),
        search: readOptionalQueryString(req.query.search),
      });
      res.status(200).json(items);
    } catch (error) {
      next(error);
    }
  }

  static async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id, 'allocation id');
      const item = await EmployeeAdvanceAllocationService.getAllocationById(req.user!, id);
      res.status(200).json(item);
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = createAllocationSchema.parse(req.body ?? {});
      const created = await EmployeeAdvanceAllocationService.createAllocation(
        req.user!,
        {
          employeeId: parsed.employeeId,
          paymentVoucherId: parsed.paymentVoucherId,
          paymentVoucherLineId: parsed.paymentVoucherLineId ?? null,
          advanceLedgerId: parsed.advanceLedgerId ?? null,
          allocatedAmount: parsed.allocatedAmount,
          notes: parsed.notes ?? null,
        },
        req.correlationId
      );
      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  }

  static async approve(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id, 'allocation id');
      const approved = await EmployeeAdvanceAllocationService.approveAllocation(
        req.user!,
        id,
        req.correlationId
      );
      res.status(200).json(approved);
    } catch (error) {
      next(error);
    }
  }

  static async release(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id, 'allocation id');
      const parsed = reasonSchema.parse(req.body ?? {});
      const released = await EmployeeAdvanceAllocationService.releaseAllocation(
        req.user!,
        id,
        parsed.reason,
        req.correlationId
      );
      res.status(200).json(released);
    } catch (error) {
      next(error);
    }
  }

  static async void(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = assertParamUuid(req.params.id, 'allocation id');
      const parsed = reasonSchema.parse(req.body ?? {});
      const voided = await EmployeeAdvanceAllocationService.voidAllocation(
        req.user!,
        id,
        parsed.reason,
        req.correlationId
      );
      res.status(200).json(voided);
    } catch (error) {
      next(error);
    }
  }
}
