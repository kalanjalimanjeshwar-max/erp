import { NextFunction, Request, Response } from 'express';
import { PayrollService } from '../services/payroll.service.js';
import { defaultPayrollMonthEndScheduler } from '../services/payroll-month-end.scheduler.js';
import { AuthUser, PayrollStatus, PayslipStatus } from '../../shared/types.js';
import { isCanonicalUuid } from '../db/tx-safety.js';

function rejectInvalidIdentifier(res: Response, message: string): void {
  res.status(400).json({
    error: {
      code: 'INVALID_IDENTIFIER',
      message,
    },
  });
}

function handlePayrollControllerError(
  err: unknown,
  res: Response,
  next: NextFunction | undefined,
  fallbackCode: string
): void {
  const typedErr = err as {
    statusCode?: number;
    code?: string;
    errorCode?: string;
    message?: string;
  };
  const status = typedErr?.statusCode;

  if (typeof status === 'number' && status >= 400 && status < 500) {
    const resolvedCode =
      typedErr.code ||
      typedErr.errorCode ||
      (status === 403 ? 'FORBIDDEN' : fallbackCode);
    res.status(status).json({
      error: {
        code: resolvedCode,
        message: typedErr.message || 'Payroll request failed.',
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

export class PayrollController {
  static async listPeriods(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const { year, status } = req.query;

      const periods = await PayrollService.listPeriods(actor, {
        year: typeof year === 'string' ? parseInt(year, 10) : undefined,
        status: typeof status === 'string' ? (status as PayrollStatus) : undefined,
      });

      res.json(periods);
    } catch (err: unknown) {
      handlePayrollControllerError(err, res, next, 'PAYROLL_PERIOD_LIST_FAILED');
    }
  }

  static async getPeriodById(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (!isCanonicalUuid(req.params.id)) {
        rejectInvalidIdentifier(res, 'Valid Payroll Period ID (UUID) is required.');
        return;
      }
      const period = await PayrollService.getPeriodById(actor, req.params.id);
      res.json(period);
    } catch (err: unknown) {
      handlePayrollControllerError(err, res, next, 'PAYROLL_PERIOD_NOT_FOUND');
    }
  }

  static async createPeriod(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const created = await PayrollService.createPeriod(actor, req.body, req.correlationId);
      res.status(201).json(created);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number })?.statusCode;
      handlePayrollControllerError(
        err,
        res,
        next,
        status === 409 ? 'PAYROLL_PERIOD_CONFLICT' : 'PAYROLL_PERIOD_CREATE_FAILED'
      );
    }
  }

  static async processPeriod(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (!isCanonicalUuid(req.params.id)) {
        rejectInvalidIdentifier(res, 'Valid Payroll Period ID (UUID) is required.');
        return;
      }
      const processed = await PayrollService.processPeriod(actor, req.params.id, req.correlationId);
      res.json(processed);
    } catch (err: unknown) {
      handlePayrollControllerError(err, res, next, 'PAYROLL_PROCESS_FAILED');
    }
  }

  static async approveAccounts(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (!isCanonicalUuid(req.params.id)) {
        rejectInvalidIdentifier(res, 'Valid Payroll Period ID (UUID) is required.');
        return;
      }
      const { notes } = req.body || {};
      const approved = await PayrollService.approveAccounts(
        actor,
        req.params.id,
        notes,
        req.correlationId
      );
      res.json(approved);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number })?.statusCode;
      handlePayrollControllerError(
        err,
        res,
        next,
        status === 404 ? 'PAYROLL_PERIOD_NOT_FOUND' : 'PAYROLL_ACCOUNTS_APPROVAL_FAILED'
      );
    }
  }

  static async postPeriod(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (!isCanonicalUuid(req.params.id)) {
        rejectInvalidIdentifier(res, 'Valid Payroll Period ID (UUID) is required.');
        return;
      }
      const body = req.body || {};
      for (const field of [
        'payrollExpenseLedgerId',
        'payrollPayableLedgerId',
        'deductionsLedgerId',
      ] as const) {
        if (body[field] !== undefined && body[field] !== null && body[field] !== '') {
          if (!isCanonicalUuid(body[field])) {
            rejectInvalidIdentifier(res, `Valid UUID is required for ${field}.`);
            return;
          }
        }
      }
      const posted = await PayrollService.postPeriod(actor, req.params.id, body, req.correlationId);
      res.json(posted);
    } catch (err: unknown) {
      handlePayrollControllerError(err, res, next, 'PAYROLL_POST_FAILED');
    }
  }

  static async cancelPeriod(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (!isCanonicalUuid(req.params.id)) {
        rejectInvalidIdentifier(res, 'Valid Payroll Period ID (UUID) is required.');
        return;
      }
      const cancelled = await PayrollService.cancelPeriod(actor, req.params.id, req.correlationId);
      res.json(cancelled);
    } catch (err: unknown) {
      handlePayrollControllerError(err, res, next, 'PAYROLL_CANCEL_FAILED');
    }
  }

  static async listPayslips(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (!isCanonicalUuid(req.params.id)) {
        rejectInvalidIdentifier(res, 'Valid Payroll Period ID (UUID) is required.');
        return;
      }
      const { employeeId, status } = req.query;
      if (typeof employeeId === 'string' && employeeId.trim() && !isCanonicalUuid(employeeId.trim())) {
        rejectInvalidIdentifier(res, 'Valid employeeId (UUID) is required.');
        return;
      }

      const payslips = await PayrollService.listPayslips(actor, req.params.id, {
        employeeId: typeof employeeId === 'string' ? employeeId : undefined,
        status: typeof status === 'string' ? (status as PayslipStatus) : undefined,
      });

      res.json(payslips);
    } catch (err: unknown) {
      handlePayrollControllerError(err, res, next, 'PAYSLIP_LIST_FAILED');
    }
  }

  static async listMyPayslips(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const { year } = req.query;

      const payslips = await PayrollService.listMyPayslips(actor, {
        year: typeof year === 'string' ? parseInt(year, 10) : undefined,
      });

      res.json(payslips);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number })?.statusCode;
      handlePayrollControllerError(
        err,
        res,
        next,
        status === 404 ? 'EMPLOYEE_NOT_FOUND' : 'MY_PAYSLIPS_LIST_FAILED'
      );
    }
  }

  static async getPayslipById(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (!isCanonicalUuid(req.params.id)) {
        rejectInvalidIdentifier(res, 'Valid Payslip ID (UUID) is required.');
        return;
      }
      const payslip = await PayrollService.getPayslipById(actor, req.params.id);
      res.json(payslip);
    } catch (err: unknown) {
      handlePayrollControllerError(err, res, next, 'PAYSLIP_NOT_FOUND');
    }
  }

  static getSchedulerStatus(req: Request, res: Response): void {
    const actor = req.user as AuthUser | undefined;
    if (!actor?.companyId) {
      res.status(401).json({
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Authenticated company context is required to inspect payroll scheduler status.',
        },
      });
      return;
    }
    if (actor.role === 'EMPLOYEE') {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Employees are not authorized to view company payroll scheduler status.',
        },
      });
      return;
    }
    res.json(defaultPayrollMonthEndScheduler.getCompanyStatus(actor.companyId));
  }
}
