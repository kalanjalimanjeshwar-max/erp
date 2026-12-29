import { Request, Response } from 'express';
import { AuthUser } from '../../shared/types.js';
import { BranchService } from '../services/branch.service.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';

export class BranchController {
  /**
   * GET /api/branches
   * Lists company-scoped branches (requires ATTENDANCE:VIEW or BIOMETRIC:VIEW)
   */
  static async list(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.role === 'EMPLOYEE') {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN_PERMISSION_DENIED',
            message: 'Access denied. Employee self-service accounts cannot list company branches.',
          },
        });
        return;
      }
      const scope =
        req.branchScope ?? BranchScopePolicy.resolveReadScope(actor, req.query.branchId);
      const includeInactive = scope.isCompanyWide && req.query.includeInactive === 'true';
      const branches = await BranchService.listBranches(actor.companyId, {
        includeInactive,
        branchIds: scope.scopedBranchIds ?? undefined,
      });
      res.json(branches);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      const explicitCode = (err as { code?: string }).code;
      res.status(status).json({
        error: {
          code: explicitCode || 'BRANCH_LIST_FAILED',
          message: (err as Error).message,
        },
      });
    }
  }

  /**
   * POST /api/branches
   * Creates a new company-scoped branch (requires BIOMETRIC:CREATE)
   */
  static async create(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const branch = await BranchService.createBranch(actor, req.body, req.correlationId);
      res.status(201).json(branch);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      const explicitCode = (err as { code?: string }).code;
      res.status(status).json({
        error: {
          code: explicitCode || (status === 409 ? 'BRANCH_CONFLICT' : 'BRANCH_CREATE_FAILED'),
          message: (err as Error).message,
        },
      });
    }
  }

  /**
   * PATCH /api/branches/:id
   * Updates an existing company-scoped branch (requires BIOMETRIC:EDIT)
   */
  static async update(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const branch = await BranchService.updateBranch(actor, req.params.id, req.body, req.correlationId);
      res.json(branch);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      const explicitCode = (err as { code?: string }).code;
      res.status(status).json({
        error: {
          code: explicitCode || (status === 404 ? 'BRANCH_NOT_FOUND' : 'BRANCH_UPDATE_FAILED'),
          message: (err as Error).message,
        },
      });
    }
  }

  /**
   * GET /api/biometric/multi-branch/summary
   * Returns aggregated branch, device, bridge, sync-log, punch history, and online telemetry (requires BIOMETRIC:VIEW)
   */
  static async getMultiBranchSummary(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      const reportDate = typeof req.query.reportDate === 'string' ? req.query.reportDate : undefined;
      const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : undefined;
      const summary = await BranchService.getMultiBranchSummary(actor, { reportDate, branchId });
      res.json(summary);
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode || 500;
      const explicitCode = (err as { code?: string }).code;
      res.status(status).json({
        error: {
          code: explicitCode || 'MULTI_BRANCH_SUMMARY_FAILED',
          message: (err as Error).message,
        },
      });
    }
  }
}
