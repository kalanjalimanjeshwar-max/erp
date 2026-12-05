import { Request, Response } from 'express';
import { CustomerService } from '../services/customer.service.js';
import { AuthUser } from '../../shared/types.js';

export class CustomerController {
  static async list(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const { search, isActive } = req.query;

      const customers = await CustomerService.listCustomers(actor.companyId, {
        search: typeof search === 'string' ? search : undefined,
        isActive: isActive !== undefined ? isActive === 'true' : undefined,
      });

      res.json(customers);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      res.status(status).json({
        error: {
          code: 'CUSTOMER_LIST_FAILED',
          message: (err as Error).message,
        },
      });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const customer = await CustomerService.getCustomerById(actor.companyId, req.params.id);
      res.json(customer);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      res.status(status).json({
        error: {
          code: 'CUSTOMER_NOT_FOUND',
          message: (err as Error).message,
        },
      });
    }
  }

  static async checkDuplicates(req: Request, res: Response): Promise<void> {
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
      const status = (err as { statusCode?: number }).statusCode || 500;
      res.status(status).json({
        error: {
          code: 'CUSTOMER_DUPLICATE_CHECK_FAILED',
          message: (err as Error).message,
        },
      });
    }
  }

  static async create(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const customer = await CustomerService.createCustomer(
        actor,
        req.body,
        req.headers['x-correlation-id'] as string
      );
      res.status(201).json(customer);
    } catch (err: unknown) {
      const typedErr = err as { statusCode?: number; details?: unknown };
      const status = typedErr.statusCode || 500;
      res.status(status).json({
        error: {
          code: status === 409 ? 'CUSTOMER_DUPLICATE' : 'CUSTOMER_CREATE_FAILED',
          message: (err as Error).message,
          details: typedErr.details,
        },
      });
    }
  }

  static async update(req: Request, res: Response): Promise<void> {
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
      const typedErr = err as { statusCode?: number; details?: unknown };
      const status = typedErr.statusCode || 500;
      res.status(status).json({
        error: {
          code: status === 409 ? 'CUSTOMER_DUPLICATE' : 'CUSTOMER_UPDATE_FAILED',
          message: (err as Error).message,
          details: typedErr.details,
        },
      });
    }
  }

  static async delete(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const correlationId =
        req.correlationId || (req.headers['x-correlation-id'] as string | undefined);
      const result = await CustomerService.deleteCustomer(actor, req.params.id, correlationId);
      res.status(200).json(result);
    } catch (err: unknown) {
      const typedErr = err as { statusCode?: number; code?: string; details?: unknown; message?: string };
      const status =
        typeof typedErr.statusCode === 'number' && typedErr.statusCode >= 400 && typedErr.statusCode < 600
          ? typedErr.statusCode
          : 500;
      const isServerError = status >= 500;
      const code =
        typedErr.code ||
        (status === 404
          ? 'CUSTOMER_NOT_FOUND'
          : status === 409
          ? 'CUSTOMER_DELETE_BLOCKED'
          : status === 400
          ? 'INVALID_CUSTOMER_ID'
          : 'CUSTOMER_DELETE_FAILED');
      const message = isServerError
        ? 'Unable to delete customer due to an unexpected error. Please try again later.'
        : typedErr.message || 'Unable to delete customer.';

      res.status(status).json({
        error: {
          code,
          message,
          ...(isServerError || typedErr.details === undefined ? {} : { details: typedErr.details }),
        },
      });
    }
  }
}
