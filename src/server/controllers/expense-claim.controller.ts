import { Request, Response, NextFunction } from 'express';
import { AuthUser } from '../../shared/types.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import { ExpenseClaimService } from '../services/expense-claim.service.js';
import { ReceiptStorageService } from '../services/receipt-storage.service.js';

function rejectInvalidIdentifier(res: Response, fieldName: string): void {
  res.status(400).json({
    error: {
      code: 'INVALID_IDENTIFIER',
      message: `Valid ${fieldName} (UUID) is required.`,
    },
  });
}

function validateRequiredUuid(value: unknown, fieldName: string, res: Response): value is string {
  if (!isCanonicalUuid(value)) {
    rejectInvalidIdentifier(res, fieldName);
    return false;
  }
  return true;
}

function validateOptionalUuid(value: unknown, fieldName: string, res: Response): boolean {
  if (value === undefined || value === null || value === '') {
    return true;
  }
  if (!isCanonicalUuid(value)) {
    rejectInvalidIdentifier(res, fieldName);
    return false;
  }
  return true;
}

function validateExpenseLineUuids(lines: unknown, res: Response): boolean {
  if (!Array.isArray(lines)) {
    return true;
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as { expenseLedgerId?: unknown } | null | undefined;
    if (
      line &&
      line.expenseLedgerId !== undefined &&
      line.expenseLedgerId !== null &&
      line.expenseLedgerId !== '' &&
      !isCanonicalUuid(line.expenseLedgerId)
    ) {
      rejectInvalidIdentifier(res, `lines[${i}].expenseLedgerId`);
      return false;
    }
  }
  return true;
}

function handleExpenseClaimError(
  err: unknown,
  res: Response,
  fallbackCode: string,
  fallbackMessage: string,
  next?: NextFunction
): void {
  const typedErr = err as { statusCode?: number; code?: string; message?: string };
  const status = typedErr?.statusCode;

  if (typeof status === 'number' && status >= 400 && status < 500) {
    const code =
      typeof typedErr.code === 'string' && typedErr.code.trim().length > 0
        ? typedErr.code.trim()
        : fallbackCode;
    res.status(status).json({
      error: {
        code,
        message: typedErr.message || fallbackMessage,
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
      code: fallbackCode,
      message: fallbackMessage,
    },
  });
}

export class ExpenseClaimController {
  static async getCapabilities(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const capabilities = await ExpenseClaimService.getCapabilities(actor);
      res.json(capabilities);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CAPABILITIES_FAILED',
        'Failed to resolve expense capabilities.',
        next
      );
    }
  }

  // ==========================================================================
  // RECEIPT ATTACHMENT HANDLERS
  // ==========================================================================

  static async uploadAttachment(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateOptionalUuid(req.query.claimId, 'claimId', res)) return;

      const actor = req.user as AuthUser;
      let fileName = 'receipt.pdf';
      let mimeType = 'application/pdf';
      let buffer: Buffer;

      if (req.body && typeof req.body === 'object' && req.body.dataBase64) {
        fileName = req.body.fileName || fileName;
        mimeType = req.body.mimeType || mimeType;
        buffer = Buffer.from(req.body.dataBase64, 'base64');
      } else if (Buffer.isBuffer(req.body)) {
        buffer = req.body;
        fileName = (req.query.fileName as string) || fileName;
        mimeType = req.headers['content-type'] || mimeType;
      } else {
        res.status(400).json({
          error: {
            code: 'INVALID_PAYLOAD',
            message: 'Provide receipt attachment either as JSON with dataBase64 or as raw file body.',
          },
        });
        return;
      }

      const attachment = await ReceiptStorageService.storeReceipt(
        actor,
        fileName,
        buffer,
        mimeType,
        req.query.claimId as string | undefined
      );

      res.status(201).json(attachment);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'ATTACHMENT_UPLOAD_FAILED',
        'Failed to upload receipt attachment.',
        next
      );
    }
  }

  static async getAttachmentFile(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'attachment id', res)) return;

      const actor = req.user as AuthUser;
      const { filePath, attachment } = await ReceiptStorageService.getReceiptFile(actor, req.params.id);

      res.setHeader('Content-Type', attachment.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${attachment.fileName}"`);
      res.setHeader('X-Content-SHA256', attachment.sha256Hash);
      res.sendFile(filePath);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'ATTACHMENT_RETRIEVAL_FAILED',
        'Failed to retrieve receipt attachment.',
        next
      );
    }
  }

  // ==========================================================================
  // EXPENSE CLAIM LIFECYCLE HANDLERS
  // ==========================================================================

  static async listClaims(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateOptionalUuid(req.query.employeeId, 'employeeId', res)) return;
      if (!validateOptionalUuid(req.query.departmentId, 'departmentId', res)) return;

      const actor = req.user as AuthUser;
      const claims = await ExpenseClaimService.listClaims(actor, {
        status: req.query.status as any,
        employeeId: req.query.employeeId as string,
        departmentId: req.query.departmentId as string,
        startDate: req.query.startDate as string,
        endDate: req.query.endDate as string,
        search: req.query.search as string,
        queue: req.query.queue as any,
      });

      res.json(claims);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_LIST_FAILED',
        'Failed to list expense claims.',
        next
      );
    }
  }

  static async getClaimById(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'expense claim id', res)) return;

      const actor = req.user as AuthUser;
      const claim = await ExpenseClaimService.getClaimById(actor, req.params.id);
      res.json(claim);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_NOT_FOUND',
        'Failed to fetch expense claim.',
        next
      );
    }
  }

  static async createClaim(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateExpenseLineUuids(req.body?.lines, res)) return;

      const actor = req.user as AuthUser;
      const created = await ExpenseClaimService.createClaim(actor, req.body, req.correlationId);
      res.status(201).json(created);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_CREATE_FAILED',
        'Failed to create expense claim.',
        next
      );
    }
  }

  static async updateClaim(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'expense claim id', res)) return;
      if (!validateExpenseLineUuids(req.body?.lines, res)) return;

      const actor = req.user as AuthUser;
      const updated = await ExpenseClaimService.updateClaim(actor, req.params.id, req.body, req.correlationId);
      res.json(updated);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_UPDATE_FAILED',
        'Failed to update expense claim.',
        next
      );
    }
  }

  static async submitClaim(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'expense claim id', res)) return;

      const actor = req.user as AuthUser;
      const submitted = await ExpenseClaimService.submitClaim(actor, req.params.id, req.correlationId);
      res.json(submitted);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_SUBMIT_FAILED',
        'Failed to submit expense claim.',
        next
      );
    }
  }

  static async cancelClaim(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'expense claim id', res)) return;

      const actor = req.user as AuthUser;
      const cancelled = await ExpenseClaimService.cancelClaim(actor, req.params.id, req.body?.reason, req.correlationId);
      res.json(cancelled);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_CANCEL_FAILED',
        'Failed to cancel expense claim.',
        next
      );
    }
  }

  static async managerReview(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'expense claim id', res)) return;

      const actor = req.user as AuthUser;
      const reviewed = await ExpenseClaimService.reviewAsManager(actor, req.params.id, req.body, req.correlationId);
      res.json(reviewed);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_MANAGER_REVIEW_FAILED',
        'Expense claim manager review failed.',
        next
      );
    }
  }

  static async accountsReview(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'expense claim id', res)) return;
      if (!validateOptionalUuid(req.body?.payableLedgerId, 'payableLedgerId', res)) return;
      if (!validateOptionalUuid(req.body?.expenseLedgerId, 'expenseLedgerId', res)) return;

      const actor = req.user as AuthUser;
      const reviewed = await ExpenseClaimService.reviewAsAccounts(actor, req.params.id, req.body, req.correlationId);
      res.json(reviewed);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_ACCOUNTS_REVIEW_FAILED',
        'Expense claim accounts review failed.',
        next
      );
    }
  }

  static async recordPayment(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      if (!validateRequiredUuid(req.params.id, 'expense claim id', res)) return;
      if (!validateOptionalUuid(req.body?.bankAccountId, 'bankAccountId', res)) return;
      if (!validateOptionalUuid(req.body?.bankLedgerId, 'bankLedgerId', res)) return;

      const actor = req.user as AuthUser;
      const paid = await ExpenseClaimService.recordPayment(actor, req.params.id, req.body, req.correlationId);
      res.json(paid);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_CLAIM_PAYMENT_FAILED',
        'Expense claim payment failed.',
        next
      );
    }
  }

  static async getSummaryReport(req: Request, res: Response, next?: NextFunction): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const report = await ExpenseClaimService.getSummaryReport(actor);
      res.json(report);
    } catch (err: unknown) {
      handleExpenseClaimError(
        err,
        res,
        'EXPENSE_REPORT_FAILED',
        'Failed to generate expense summary report.',
        next
      );
    }
  }
}
