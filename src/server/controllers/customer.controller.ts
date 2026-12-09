import { NextFunction, Request, Response } from 'express';
import { CustomerService } from '../services/customer.service.js';
import { AuthUser } from '../../shared/types.js';

interface CustomerControllerErrorLike {
  statusCode?: number;
  code?: string;
  details?: unknown;
  message?: string;
}

function handleCustomerControllerError(
  err: unknown,
  res: Response,
  next: NextFunction | undefined,
  resolveCode: (status: number, typedErr: CustomerControllerErrorLike) => string,
  defaultMessage = 'Invalid customer request.'
): void {
  const typedErr = (err || {}) as CustomerControllerErrorLike;
  if (
    typeof typedErr.statusCode === 'number' &&
    typedErr.statusCode >= 400 &&
    typedErr.statusCode < 500
  ) {
    res.status(typedErr.statusCode).json({
      error: {
        code: resolveCode(typedErr.statusCode, typedErr),
        message: typedErr.message || defaultMessage,
        ...(typedErr.details !== undefined ? { details: typedErr.details } : {}),
      },
    });
    return;
  }

  if (typeof next === 'function') {
    next(err);
    return;
  }

  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error.',
    },
  });
}

export class CustomerController {
  static async list(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const { search, isActive } = req.query;

      const customers = await CustomerService.listCustomers(actor.companyId, {
        search: typeof search === 'string' ? search : undefined,
        isActive: isActive !== undefined ? isActive === 'true' : undefined,
      });

      res.json(customers);
    } catch (err: unknown) {
      handleCustomerControllerError(
        err,
        res,
        next,
        (_status, typedErr) => typedErr.code || 'CUSTOMER_LIST_FAILED',
        'Unable to list customers.'
      );
    }
  }

  static async getById(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const customer = await CustomerService.getCustomerById(actor.companyId, req.params.id);
      res.json(customer);
    } catch (err: unknown) {
      handleCustomerControllerError(
        err,
        res,
        next,
        (_status, typedErr) => typedErr.code || 'CUSTOMER_NOT_FOUND',
        'Customer not found.'
      );
    }
  }

  static async checkDuplicates(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const { name, email, phone, taxId, excludeId } = req.body || {};
      const matches = await CustomerService.checkDuplicates(
        actor.companyId,
        { name, email, phone, taxId },
        typeof excludeId === 'string' ? excludeId : undefined
      );
      res.json({ duplicates: matches });
    } catch (err: unknown) {
      handleCustomerControllerError(
        err,
        res,
        next,
        (_status, typedErr) => typedErr.code || 'CUSTOMER_DUPLICATE_CHECK_FAILED',
        'Unable to check duplicate customers.'
      );
    }
  }

  static async create(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const customer = await CustomerService.createCustomer(
        actor,
        req.body,
        req.headers['x-correlation-id'] as string
      );
      res.status(201).json(customer);
    } catch (err: unknown) {
      handleCustomerControllerError(
        err,
        res,
        next,
        (status, typedErr) =>
          typedErr.code || (status === 409 ? 'CUSTOMER_DUPLICATE' : 'CUSTOMER_CREATE_FAILED'),
        'Invalid customer request.'
      );
    }
  }

  static async update(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const customer = await CustomerService.updateCustomer(
        actor,
        req.params.id,
        req.body,
        req.headers['x-correlation-id'] as string
      );
      res.json(customer);
    } catch (err: unknown) {
      handleCustomerControllerError(
        err,
        res,
        next,
        (status, typedErr) =>
          typedErr.code || (status === 409 ? 'CUSTOMER_DUPLICATE' : 'CUSTOMER_UPDATE_FAILED'),
        'Invalid customer update request.'
      );
    }
  }

  static async delete(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const correlationId =
        req.correlationId || (req.headers['x-correlation-id'] as string | undefined);
      const result = await CustomerService.deleteCustomer(actor, req.params.id, correlationId);
      res.status(200).json(result);
    } catch (err: unknown) {
      handleCustomerControllerError(
        err,
        res,
        next,
        (status, typedErr) =>
          typedErr.code ||
          (status === 404
            ? 'CUSTOMER_NOT_FOUND'
            : status === 409
            ? 'CUSTOMER_DELETE_BLOCKED'
            : status === 400
            ? 'INVALID_CUSTOMER_ID'
            : 'CUSTOMER_DELETE_FAILED'),
        'Unable to delete customer.'
      );
    }
  }
}
