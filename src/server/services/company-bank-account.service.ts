/**
 * Company Bank Account Service (Phase 2.3)
 *
 * Implements corporate bank account management with:
 * 1. Strict Tenant Isolation: Every query and mutation is scoped to actor.companyId.
 * 2. Authenticated Encryption at Rest: AES-256-GCM via EncryptionService.
 * 3. Default Account Concurrency: Transactional default swap respecting partial unique index.
 * 4. Masked API Boundary: Never exposes full credentials in list or detail responses.
 * 5. Tamper-evident Audit Logging: Zero plaintext secrets or ciphertext payloads in audit logs.
 * 6. Business Invariants: Active default accounts cannot be deactivated or deleted without replacement.
 */

import { prisma } from '../db/client.js';
import type { PrismaClient } from '@prisma/client';
import {
  AuthUser,
  CompanyBankAccountItem,
  CreateCompanyBankAccountRequest,
  UpdateCompanyBankAccountRequest,
} from '../../shared/types.js';
import { EncryptionService } from '../security/encryption.service.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import { PermissionService } from './permission.service.js';
import {
  extractDbErrorCode,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

export class CompanyBankAccountService {
  /**
   * Ensures only users with billing, accounting, or company-admin privileges can view company bank details.
   * Standard EMPLOYEE users have COMPANY:VIEW by default and must NOT be exposed to company bank details.
   */
  public static async canViewBankDetails(actor: AuthUser): Promise<boolean> {
    if (!actor || !actor.isActive) return false;
    if (actor.role === 'BRANCH_ADMIN') return false;
    if (actor.role === 'SUPER_ADMIN') return true;

    const checks = await Promise.all([
      PermissionService.hasPermission(actor.companyId, actor.role, 'COMPANY', 'EDIT'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'INVOICE', 'VIEW'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'QUOTATION', 'VIEW'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'RECEIPT', 'VIEW'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'PAYMENT_VOUCHER', 'VIEW'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'ACCOUNTING', 'VIEW'),
    ]);

    return checks.some(Boolean);
  }
  private static readonly LEDGER_INCLUDE = {
    ledger: {
      select: {
        id: true,
        code: true,
        name: true,
        isActive: true,
      },
    },
  } as const;

  /**
   * Acquires CompanyBankAccount row locks in deterministic sorted canonical order.
   */
  private static async lockBankAccountsInCanonicalOrder(
    tx: any,
    companyId: string,
    bankAccountIds: Array<string | null | undefined>
  ): Promise<string[]> {
    const sortedUniqueIds = Array.from(
      new Set(
        bankAccountIds
          .map((value) => (typeof value === 'string' ? value.trim() : ''))
          .filter((value): value is string => value.length > 0)
      )
    ).sort();

    for (const bankAccountId of sortedUniqueIds) {
      await lockAccountingRowForUpdate(tx, 'CompanyBankAccount', companyId, bankAccountId);
    }

    return sortedUniqueIds;
  }

  /**
   * Ensures no DRAFT or APPROVED Payment Vouchers depend on the target bank account.
   */
  private static async assertNoPendingPaymentVouchersForBankAccount(
    tx: any,
    companyId: string,
    bankAccountId: string,
    bankName: string,
    actionDescription: string
  ): Promise<void> {
    const pvClient =
      typeof tx?.paymentVoucher?.count === 'function'
        ? tx.paymentVoucher
        : (prisma as any).paymentVoucher;
    if (typeof pvClient?.count !== 'function') {
      return;
    }

    const pendingCount = await pvClient.count({
      where: {
        companyId,
        bankAccountId,
        status: { in: ['DRAFT', 'APPROVED'] },
      },
    });
    if (pendingCount > 0) {
      const err = new Error(
        `Cannot ${actionDescription} "${bankName}" while ${pendingCount} DRAFT/APPROVED Payment Voucher(s) reference this bank account.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code =
        'BANK_ACCOUNT_IN_USE_BY_PENDING_VOUCHERS';
      throw err;
    }
  }

  /**
   * Validates an optional General Ledger account mapping for a CompanyBankAccount.
   * Many CompanyBankAccount records may map to the same active Cash/Bank ASSET AccountLedger.
   *
   * HIGH-1A Guardrails:
   * - Must belong to company, be active, and have rootType === 'ASSET'.
   * - Must NOT have a Payment Voucher paymentClassification (e.g. EMPLOYEE_ADVANCE, VENDOR_ADVANCE).
   * - Must NOT be referenced by Customer.receivableLedgerId (even without "receivable"/"debtor" in name).
   * - Must NOT match receivable/debtor control account naming.
   */
  public static async validateBankLedgerMapping(
    companyId: string,
    ledgerId: string | null | undefined,
    txClient: any = prisma
  ): Promise<string | null> {
    if (ledgerId === undefined || ledgerId === null) {
      return null;
    }
    const normalizedLedgerId = ledgerId.trim();
    if (!normalizedLedgerId) {
      return null;
    }

    const ledgerDelegate =
      typeof txClient?.accountLedger?.findFirst === 'function'
        ? txClient.accountLedger
        : prisma.accountLedger;

    const ledger = await ledgerDelegate.findFirst({
      where: {
        id: normalizedLedgerId,
        companyId,
      },
      include: {
        group: true,
      },
    });

    if (!ledger) {
      const err = new Error('Invalid ledgerId: General Ledger account was not found in this company.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!ledger.isActive) {
      const err = new Error(`Invalid ledgerId: ledger "${ledger.name}" is inactive.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (ledger.group?.rootType !== 'ASSET') {
      const err = new Error(
        `Invalid ledgerId: bank account must be mapped to an active ASSET General Ledger account (found ${ledger.group?.rootType || 'UNKNOWN'}).`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (
      (ledger as any).paymentClassification !== null &&
      (ledger as any).paymentClassification !== undefined
    ) {
      const err = new Error(
        `Invalid ledgerId: ledger "${ledger.name}" is classified as "${(ledger as any).paymentClassification}" for Payment Vouchers and cannot be mapped to a company bank account.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'BANK_LEDGER_CLASSIFICATION_CONFLICT';
      throw err;
    }

    if (typeof txClient?.customer?.findFirst === 'function') {
      const mappedCustomer = await txClient.customer.findFirst({
        where: {
          companyId,
          receivableLedgerId: ledger.id,
        },
        select: {
          id: true,
          name: true,
        },
      });
      if (mappedCustomer) {
        const err = new Error(
          `Invalid ledgerId: ledger "${ledger.name}" is linked as a Customer Receivable control ledger for "${mappedCustomer.name}" and cannot be mapped to a company bank account.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'CUSTOMER_AR_BANK_MAPPING_FORBIDDEN';
        throw err;
      }
    }

    if (
      /\b(receivable|debtor)\b/i.test(ledger.name) ||
      /\b(receivable|debtor)\b/i.test(ledger.group?.name || '')
    ) {
      const err = new Error(
        `Invalid ledgerId: ledger "${ledger.name}" is a receivable/debtor account and cannot be mapped to a company bank account.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'CUSTOMER_AR_BANK_MAPPING_FORBIDDEN';
      throw err;
    }

    return ledger.id;
  }

  /**
   * Helper to format database record into masked API response
   */
  public static mapToMaskedItem(record: any): CompanyBankAccountItem {
    // Decrypt credentials internally, then apply safe masks for API boundary
    const plainAccountNumber = EncryptionService.decrypt(record.accountNumber);
    const plainIban = record.iban ? EncryptionService.decrypt(record.iban) : null;
    const plainRouting = record.routingCode ? EncryptionService.decrypt(record.routingCode) : null;
    const plainSwift = record.swiftBic ? EncryptionService.decrypt(record.swiftBic) : null;
    const plainUpi = record.upiId ? EncryptionService.decrypt(record.upiId) : null;

    return {
      id: record.id,
      companyId: record.companyId,
      bankName: record.bankName,
      accountHolderName: record.accountHolderName,
      accountNumber: EncryptionService.maskAccountNumber(plainAccountNumber),
      routingCode: EncryptionService.maskRoutingCode(plainRouting),
      branchName: record.branchName,
      swiftBic: plainSwift,
      iban: EncryptionService.maskIban(plainIban),
      upiId: EncryptionService.maskUpiId(plainUpi),
      accountType: record.accountType,
      currency: record.currency,
      isDefault: record.isDefault,
      isActive: record.isActive,
      showOnInvoices: record.showOnInvoices,
      showOnQuotations: record.showOnQuotations,
      ledgerId: record.ledgerId ?? null,
      ledgerCode: record.ledger?.code ?? null,
      ledgerName: record.ledger?.name ?? null,
      createdAt: record.createdAt instanceof Date ? record.createdAt.toISOString() : record.createdAt,
      updatedAt: record.updatedAt instanceof Date ? record.updatedAt.toISOString() : record.updatedAt,
    };
  }

  /**
   * Creates a new company bank account with encrypted credentials
   */
  public static async createBankAccount(
    actor: AuthUser,
    input: CreateCompanyBankAccountRequest,
    correlationId?: string
  ): Promise<CompanyBankAccountItem> {
    if (!input.bankName || !input.bankName.trim()) {
      const err = new Error('bankName is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.accountHolderName || !input.accountHolderName.trim()) {
      const err = new Error('accountHolderName is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.accountNumber || !input.accountNumber.trim()) {
      const err = new Error('accountNumber is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const currency = (
      input.currency || (await CompanyService.getBaseCurrency(actor.companyId))
    )
      .trim()
      .toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      const err = new Error('currency must be a valid 3-letter ISO code (e.g. USD, EUR, INR).');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const shouldBeDefault = input.isDefault ?? false;
    const requestedLedgerId =
      typeof input.ledgerId === 'string' && input.ledgerId.trim()
        ? input.ledgerId.trim()
        : null;

    // Encrypt sensitive values using AES-256-GCM
    const encryptedAccountNumber = EncryptionService.encrypt(input.accountNumber.trim())!;
    const encryptedRouting = input.routingCode ? EncryptionService.encrypt(input.routingCode.trim()) : null;
    const encryptedSwift = input.swiftBic ? EncryptionService.encrypt(input.swiftBic.trim().toUpperCase()) : null;
    const encryptedIban = input.iban ? EncryptionService.encrypt(input.iban.trim().toUpperCase()) : null;
    const encryptedUpi = input.upiId ? EncryptionService.encrypt(input.upiId.trim()) : null;

    try {
      const created = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // Canonical lock hierarchy (HIGH-1B): AccountLedger BEFORE CompanyBankAccount
          let validatedLedgerId: string | null = null;
          if (requestedLedgerId) {
            await lockAccountingRowForUpdate(tx, 'AccountLedger', actor.companyId, requestedLedgerId);
            const validationClient = {
              accountLedger:
                typeof tx.accountLedger?.findFirst === 'function'
                  ? tx.accountLedger
                  : prisma.accountLedger,
              customer:
                typeof tx.customer?.findFirst === 'function' ? tx.customer : undefined,
            };
            validatedLedgerId = await this.validateBankLedgerMapping(
              actor.companyId,
              requestedLedgerId,
              validationClient
            );
          }

          // If new account is marked default, lock existing default row(s) in canonical order before unsetting
          if (shouldBeDefault) {
            if (typeof tx.companyBankAccount?.findMany === 'function') {
              const currentDefaults = await tx.companyBankAccount.findMany({
                where: { companyId: actor.companyId, isDefault: true },
                select: { id: true },
              });
              const lockedIds = await this.lockBankAccountsInCanonicalOrder(
                tx,
                actor.companyId,
                currentDefaults.map((row: { id: string }) => row.id)
              );
              const refreshedDefaults = await tx.companyBankAccount.findMany({
                where: { companyId: actor.companyId, isDefault: true },
                select: { id: true },
              });
              if (refreshedDefaults.some((row: { id: string }) => !lockedIds.includes(row.id))) {
                const retryErr = new Error(
                  'Concurrent default bank account update detected; retrying transaction.'
                );
                (retryErr as { code?: string }).code = 'P2034';
                throw retryErr;
              }
            }

            await tx.companyBankAccount.updateMany({
              where: {
                companyId: actor.companyId,
                isDefault: true,
              },
              data: { isDefault: false },
            });
          }

          const createdRecord = await tx.companyBankAccount.create({
            data: {
              companyId: actor.companyId,
              bankName: input.bankName.trim(),
              accountHolderName: input.accountHolderName.trim(),
              accountNumber: encryptedAccountNumber,
              routingCode: encryptedRouting,
              branchName: input.branchName?.trim() || null,
              swiftBic: encryptedSwift,
              iban: encryptedIban,
              upiId: encryptedUpi,
              accountType: input.accountType?.trim() || null,
              currency,
              isDefault: shouldBeDefault,
              isActive: true,
              showOnInvoices: input.showOnInvoices ?? true,
              showOnQuotations: input.showOnQuotations ?? false,
              ledgerId: validatedLedgerId,
            },
            include: this.LEDGER_INCLUDE,
          });

          // Atomic in-transaction audit log (NEW-8; never logs plaintext secrets or ciphertexts)
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: 'COMPANY_BANK_ACCOUNT_CREATE',
              entity: 'CompanyBankAccount',
              entityId: createdRecord.id,
              correlationId,
              details: {
                bankName: createdRecord.bankName,
                accountHolderName: createdRecord.accountHolderName,
                currency: createdRecord.currency,
                isDefault: createdRecord.isDefault,
                ledgerId: createdRecord.ledgerId ?? null,
                maskedAccountNumber: EncryptionService.maskAccountNumber(input.accountNumber),
              },
            },
            tx
          );

          return createdRecord;
        })
      );

      return this.mapToMaskedItem(created);
    } catch (err: any) {
      if (isPgUniqueViolation(err) || isRetryablePgTransactionError(err)) {
        const conflictErr = new Error(
          'A concurrent transaction modified the default bank account for this company. Please retry.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }
  }

  /**
   * Lists bank accounts for the authenticated company
   */
  public static async listBankAccounts(
    actor: AuthUser,
    filters?: { isActive?: boolean }
  ): Promise<CompanyBankAccountItem[]> {
    const where: any = { companyId: actor.companyId };
    if (filters?.isActive !== undefined) {
      where.isActive = filters.isActive;
    }

    const accounts = await prisma.companyBankAccount.findMany({
      where,
      include: this.LEDGER_INCLUDE,
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });

    return accounts.map((acc) => this.mapToMaskedItem(acc));
  }

  /**
   * Retrieves single bank account by ID with strict tenant scoping
   */
  public static async getBankAccountById(actor: AuthUser, id: string): Promise<CompanyBankAccountItem> {
    const account = await prisma.companyBankAccount.findUnique({
      where: { id },
      include: this.LEDGER_INCLUDE,
    });

    if (!account || account.companyId !== actor.companyId) {
      const err = new Error('Bank account not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    return this.mapToMaskedItem(account);
  }

  /**
   * Updates an existing bank account
   */
  public static async updateBankAccount(
    actor: AuthUser,
    id: string,
    input: UpdateCompanyBankAccountRequest,
    correlationId?: string
  ): Promise<CompanyBankAccountItem> {
    const existing = await prisma.companyBankAccount.findUnique({
      where: { id },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Bank account not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const data: any = {};
    const changedFields: string[] = [];

    if (input.bankName !== undefined) {
      data.bankName = input.bankName.trim();
      changedFields.push('bankName');
    }
    if (input.accountHolderName !== undefined) {
      data.accountHolderName = input.accountHolderName.trim();
      changedFields.push('accountHolderName');
    }
    if (input.branchName !== undefined) {
      data.branchName = input.branchName?.trim() || null;
      changedFields.push('branchName');
    }
    if (input.accountType !== undefined) {
      data.accountType = input.accountType?.trim() || null;
      changedFields.push('accountType');
    }
    if (input.currency !== undefined) {
      const curr = input.currency.trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(curr)) {
        const err = new Error('currency must be a valid 3-letter ISO code.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      data.currency = curr;
      changedFields.push('currency');
    }
    if (input.showOnInvoices !== undefined) {
      data.showOnInvoices = input.showOnInvoices;
      changedFields.push('showOnInvoices');
    }
    if (input.showOnQuotations !== undefined) {
      data.showOnQuotations = input.showOnQuotations;
      changedFields.push('showOnQuotations');
    }

    // Encrypt sensitive fields if updated
    if (input.accountNumber !== undefined) {
      data.accountNumber = EncryptionService.encrypt(input.accountNumber.trim());
      changedFields.push('accountNumber');
    }
    if (input.routingCode !== undefined) {
      data.routingCode = input.routingCode ? EncryptionService.encrypt(input.routingCode.trim()) : null;
      changedFields.push('routingCode');
    }
    if (input.swiftBic !== undefined) {
      data.swiftBic = input.swiftBic ? EncryptionService.encrypt(input.swiftBic.trim().toUpperCase()) : null;
      changedFields.push('swiftBic');
    }
    if (input.iban !== undefined) {
      data.iban = input.iban ? EncryptionService.encrypt(input.iban.trim().toUpperCase()) : null;
      changedFields.push('iban');
    }
    if (input.upiId !== undefined) {
      data.upiId = input.upiId ? EncryptionService.encrypt(input.upiId.trim()) : null;
      changedFields.push('upiId');
    }
    const wantsDefault = input.isDefault;
    const requestedLedgerId =
      input.ledgerId !== undefined
        ? typeof input.ledgerId === 'string' && input.ledgerId.trim()
          ? input.ledgerId.trim()
          : null
        : undefined;

    try {
      const updated = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          const txData: any = { ...data };
          const txChangedFields = [...changedFields];

          // Canonical lock hierarchy (HIGH-1B): AccountLedger BEFORE CompanyBankAccount
          if (requestedLedgerId) {
            await lockAccountingRowForUpdate(tx, 'AccountLedger', actor.companyId, requestedLedgerId);
          }

          // Canonical lock hierarchy (MEDIUM-1D): lock target + existing default CompanyBankAccount rows in sorted order
          const bankIdsToLock: string[] = [id];
          if (wantsDefault === true && typeof tx.companyBankAccount?.findMany === 'function') {
            const existingDefaults = await tx.companyBankAccount.findMany({
              where: { companyId: actor.companyId, isDefault: true },
              select: { id: true },
            });
            for (const row of existingDefaults) {
              bankIdsToLock.push(row.id);
            }
          }
          const lockedBankIds = await this.lockBankAccountsInCanonicalOrder(
            tx,
            actor.companyId,
            bankIdsToLock
          );

          if (wantsDefault === true && typeof tx.companyBankAccount?.findMany === 'function') {
            const refreshedDefaults = await tx.companyBankAccount.findMany({
              where: { companyId: actor.companyId, isDefault: true },
              select: { id: true },
            });
            if (refreshedDefaults.some((row: { id: string }) => !lockedBankIds.includes(row.id))) {
              const retryErr = new Error(
                'Concurrent default bank account update detected; retrying transaction.'
              );
              (retryErr as { code?: string }).code = 'P2034';
              throw retryErr;
            }
          }

          // Re-read authoritative Bank Account state AFTER acquiring row locks
          const bankReadClient =
            typeof tx.companyBankAccount?.findUnique === 'function'
              ? tx.companyBankAccount
              : prisma.companyBankAccount;
          const locked = await bankReadClient.findUnique({ where: { id } });

          if (!locked || locked.companyId !== actor.companyId) {
            const err = new Error('Bank account not found in this company.');
            (err as { statusCode?: number }).statusCode = 404;
            throw err;
          }

          // NEW-3: Block currency changes while DRAFT/APPROVED Payment Vouchers reference this bank account
          const lockedCurrency =
            typeof locked.currency === 'string' ? locked.currency.trim().toUpperCase() : null;
          if (txData.currency !== undefined && txData.currency !== lockedCurrency) {
            await this.assertNoPendingPaymentVouchersForBankAccount(
              tx,
              actor.companyId,
              id,
              locked.bankName,
              'change the currency for'
            );
          }

          if (input.ledgerId !== undefined) {
            const validationClient = {
              accountLedger:
                typeof tx.accountLedger?.findFirst === 'function'
                  ? tx.accountLedger
                  : prisma.accountLedger,
              customer:
                typeof tx.customer?.findFirst === 'function' ? tx.customer : undefined,
            };
            const validatedLedgerId = await this.validateBankLedgerMapping(
              actor.companyId,
              input.ledgerId,
              validationClient
            );

            // HIGH-1B: Block ANY ledgerId change (unmap OR L1 -> L2 remap) while DRAFT/APPROVED Payment Vouchers reference this bank account
            if (validatedLedgerId !== (locked.ledgerId ?? null)) {
              await this.assertNoPendingPaymentVouchersForBankAccount(
                tx,
                actor.companyId,
                id,
                locked.bankName,
                'change or unmap the General Ledger account for'
              );
            }

            txData.ledgerId = validatedLedgerId;
            txChangedFields.push('ledgerId');
          }

          if (wantsDefault === true) {
            if (!locked.isActive) {
              const err = new Error(
                'Cannot designate an inactive bank account as default. Activate it first.'
              );
              (err as { statusCode?: number }).statusCode = 400;
              throw err;
            }
            await tx.companyBankAccount.updateMany({
              where: {
                companyId: actor.companyId,
                isDefault: true,
                id: { not: id },
              },
              data: { isDefault: false },
            });
            txData.isDefault = true;
            txChangedFields.push('isDefault');
          } else if (wantsDefault === false && locked.isDefault) {
            // Invariant: Cannot directly unset default without designating a replacement
            const err = new Error(
              'Cannot unset the active default account directly. Please designate another account as default.'
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          const saved = await tx.companyBankAccount.update({
            where: { id },
            data: txData,
            include: this.LEDGER_INCLUDE,
          });

          // Atomic in-transaction audit log (NEW-8)
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: 'COMPANY_BANK_ACCOUNT_UPDATE',
              entity: 'CompanyBankAccount',
              entityId: id,
              correlationId,
              details: {
                changedFields: txChangedFields,
                bankName: saved.bankName,
                ledgerId: saved.ledgerId ?? null,
              },
            },
            tx
          );

          return saved;
        })
      );

      return this.mapToMaskedItem(updated);
    } catch (err: any) {
      if (isPgUniqueViolation(err) || isRetryablePgTransactionError(err)) {
        const conflictErr = new Error(
          'A concurrent transaction modified the bank account. Please retry.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }
  }

  /**
   * Sets an account as the active default account transactionally
   */
  public static async setDefaultAccount(
    actor: AuthUser,
    id: string,
    correlationId?: string,
    client: PrismaClient = prisma
  ): Promise<CompanyBankAccountItem> {
    const existing = await client.companyBankAccount.findUnique({
      where: { id },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Bank account not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (!existing.isActive) {
      const err = new Error('Cannot designate an inactive bank account as default. Activate it first.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    try {
      const updated = await runWithPgTransactionRetry(() =>
        client.$transaction(async (tx: any) => {
          // Canonical lock order (MEDIUM-1B): lock target + current default bank account(s) in sorted order
          const bankIdsToLock: string[] = [id];
          if (typeof tx.companyBankAccount?.findMany === 'function') {
            const currentDefaults = await tx.companyBankAccount.findMany({
              where: { companyId: actor.companyId, isDefault: true },
              select: { id: true },
            });
            for (const row of currentDefaults) {
              bankIdsToLock.push(row.id);
            }
          }
          const lockedIds = await this.lockBankAccountsInCanonicalOrder(
            tx,
            actor.companyId,
            bankIdsToLock
          );

          if (typeof tx.companyBankAccount?.findMany === 'function') {
            const refreshedDefaults = await tx.companyBankAccount.findMany({
              where: { companyId: actor.companyId, isDefault: true },
              select: { id: true },
            });
            if (refreshedDefaults.some((row: { id: string }) => !lockedIds.includes(row.id))) {
              const retryErr = new Error(
                'Concurrent default bank account update detected; retrying transaction.'
              );
              (retryErr as { code?: string }).code = 'P2034';
              throw retryErr;
            }
          }

          // Re-read authoritative target bank account state AFTER acquiring row lock
          const bankReadClient =
            typeof tx.companyBankAccount?.findUnique === 'function'
              ? tx.companyBankAccount
              : client.companyBankAccount;
          const locked = await bankReadClient.findUnique({ where: { id } });

          if (!locked || locked.companyId !== actor.companyId) {
            const err = new Error('Bank account not found in this company.');
            (err as { statusCode?: number }).statusCode = 404;
            throw err;
          }

          if (!locked.isActive) {
            const err = new Error(
              'Cannot designate an inactive bank account as default. Activate it first.'
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          // Unset previous default
          await tx.companyBankAccount.updateMany({
            where: {
              companyId: actor.companyId,
              isDefault: true,
              id: { not: id },
            },
            data: { isDefault: false },
          });

          // Set new default
          const saved = await tx.companyBankAccount.update({
            where: { id },
            data: { isDefault: true },
            include: this.LEDGER_INCLUDE,
          });

          // Atomic in-transaction audit log (NEW-8)
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: 'COMPANY_BANK_ACCOUNT_SET_DEFAULT',
              entity: 'CompanyBankAccount',
              entityId: id,
              correlationId,
              details: {
                bankName: saved.bankName,
                accountHolderName: saved.accountHolderName,
              },
            },
            tx
          );

          return saved;
        })
      );

      return this.mapToMaskedItem(updated);
    } catch (err: any) {
      const dbCode = extractDbErrorCode(err);
      if (
        isPgUniqueViolation(err) ||
        dbCode === 'P2034' ||
        dbCode === '40001' ||
        dbCode === '40P01'
      ) {
        const conflictErr = new Error(
          'A concurrent update modified the default bank account. Please refresh and try again.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }
  }

  /**
   * Activates a bank account transactionally under canonical CompanyBankAccount locks (AUDIT-MED-1).
   * Preserves active-default uniqueness so activation can never create multiple active default accounts.
   */
  public static async activateBankAccount(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<CompanyBankAccountItem> {
    const existing = await prisma.companyBankAccount.findUnique({
      where: { id },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Bank account not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    try {
      const updated = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // Canonical lock hierarchy (AUDIT-MED-1): lock target + any default CompanyBankAccount rows in sorted order
          const bankIdsToLock: string[] = [id];
          if (typeof tx.companyBankAccount?.findMany === 'function') {
            const currentDefaults = await tx.companyBankAccount.findMany({
              where: { companyId: actor.companyId, isDefault: true },
              select: { id: true },
            });
            for (const row of currentDefaults) {
              bankIdsToLock.push(row.id);
            }
          }
          const lockedIds = await this.lockBankAccountsInCanonicalOrder(
            tx,
            actor.companyId,
            bankIdsToLock
          );

          if (typeof tx.companyBankAccount?.findMany === 'function') {
            const refreshedDefaults = await tx.companyBankAccount.findMany({
              where: { companyId: actor.companyId, isDefault: true },
              select: { id: true },
            });
            if (refreshedDefaults.some((row: { id: string }) => !lockedIds.includes(row.id))) {
              const retryErr = new Error(
                'Concurrent default bank account update detected; retrying transaction.'
              );
              (retryErr as { code?: string }).code = 'P2034';
              throw retryErr;
            }
          }

          const bankReadClient =
            typeof tx.companyBankAccount?.findUnique === 'function'
              ? tx.companyBankAccount
              : prisma.companyBankAccount;
          const locked = await bankReadClient.findUnique({ where: { id } });

          if (!locked || locked.companyId !== actor.companyId) {
            const err = new Error('Bank account not found in this company.');
            (err as { statusCode?: number }).statusCode = 404;
            throw err;
          }

          // Defensive invariant: if the inactive account had a stale isDefault=true flag and
          // another active default already exists, clear isDefault on activation so only one
          // active default account exists in the company.
          const updateData: { isActive: boolean; isDefault?: boolean } = { isActive: true };
          if (locked.isDefault && typeof tx.companyBankAccount?.findFirst === 'function') {
            const otherActiveDefault = await tx.companyBankAccount.findFirst({
              where: {
                companyId: actor.companyId,
                isActive: true,
                isDefault: true,
                id: { not: id },
              },
              select: { id: true },
            });
            if (otherActiveDefault) {
              updateData.isDefault = false;
            }
          }

          const saved = await tx.companyBankAccount.update({
            where: { id },
            data: updateData,
            include: this.LEDGER_INCLUDE,
          });

          // Atomic in-transaction audit log (NEW-8)
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: 'COMPANY_BANK_ACCOUNT_ACTIVATE',
              entity: 'CompanyBankAccount',
              entityId: id,
              correlationId,
              details: { bankName: saved.bankName },
            },
            tx
          );

          return saved;
        })
      );

      return this.mapToMaskedItem(updated);
    } catch (err: any) {
      const dbCode = extractDbErrorCode(err);
      if (
        isPgUniqueViolation(err) ||
        dbCode === 'P2034' ||
        dbCode === '40001' ||
        dbCode === '40P01'
      ) {
        const conflictErr = new Error(
          'A concurrent update modified the bank account state. Please refresh and try again.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }
  }

  /**
   * Deactivates a bank account.
   * Protects active default accounts from being deactivated without a designated replacement.
   */
  public static async deactivateBankAccount(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<CompanyBankAccountItem> {
    const existing = await prisma.companyBankAccount.findUnique({
      where: { id },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Bank account not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // Invariant: Cannot deactivate the active default account
    if (existing.isDefault && existing.isActive) {
      const err = new Error(
        'Cannot deactivate the active default bank account. Please designate another active account as default before deactivating this account.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    try {
      const updated = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          await lockAccountingRowForUpdate(tx, 'CompanyBankAccount', actor.companyId, id);

          const bankReadClient =
            typeof tx.companyBankAccount?.findUnique === 'function'
              ? tx.companyBankAccount
              : prisma.companyBankAccount;
          const locked = await bankReadClient.findUnique({ where: { id } });
          if (!locked || locked.companyId !== actor.companyId) {
            const err = new Error('Bank account not found in this company.');
            (err as { statusCode?: number }).statusCode = 404;
            throw err;
          }
          if (locked.isDefault && locked.isActive) {
            const err = new Error(
              'Cannot deactivate the active default bank account. Please designate another active account as default before deactivating this account.'
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          // MEDIUM-1C: Block deactivating bank account while DRAFT/APPROVED Payment Vouchers rely on it
          await this.assertNoPendingPaymentVouchersForBankAccount(
            tx,
            actor.companyId,
            id,
            locked.bankName,
            'deactivate bank account'
          );

          const saved = await tx.companyBankAccount.update({
            where: { id },
            data: { isActive: false },
            include: this.LEDGER_INCLUDE,
          });

          // Atomic in-transaction audit log (NEW-8)
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId || actor.id,
              action: 'COMPANY_BANK_ACCOUNT_DEACTIVATE',
              entity: 'CompanyBankAccount',
              entityId: id,
              correlationId,
              details: { bankName: saved.bankName },
            },
            tx
          );

          return saved;
        })
      );

      return this.mapToMaskedItem(updated);
    } catch (err: any) {
      if (isPgUniqueViolation(err) || isRetryablePgTransactionError(err)) {
        const conflictErr = new Error(
          'A concurrent update modified the bank account state. Please refresh and try again.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }
  }

  /**
   * Deletes a bank account atomically under CompanyBankAccount FOR UPDATE lock (MEDIUM-1A).
   */
  public static async deleteBankAccount(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<{ success: boolean; id: string }> {
    try {
      await runWithPgTransactionRetry(async () => {
        try {
          await prisma.$transaction(async (tx: any) => {
            await lockAccountingRowForUpdate(tx, 'CompanyBankAccount', actor.companyId, id);

            const bankReadClient =
              typeof tx.companyBankAccount?.findUnique === 'function'
                ? tx.companyBankAccount
                : prisma.companyBankAccount;
            const locked = await bankReadClient.findUnique({ where: { id } });

            if (!locked || locked.companyId !== actor.companyId) {
              const err = new Error('Bank account not found in this company.');
              (err as { statusCode?: number }).statusCode = 404;
              throw err;
            }

            // Invariant under lock: Cannot delete default account
            if (locked.isDefault) {
              const err = new Error(
                'Cannot delete the default bank account. Please designate another account as default first.'
              );
              (err as { statusCode?: number }).statusCode = 400;
              throw err;
            }

            // Invariant under lock: Bank accounts referenced by any Payment Vouchers (including DRAFT/APPROVED) cannot be deleted
            const pvClient =
              typeof tx.paymentVoucher?.count === 'function'
                ? tx.paymentVoucher
                : (prisma as any).paymentVoucher;
            if (typeof pvClient?.count === 'function') {
              const referencedVoucherCount = await pvClient.count({
                where: { companyId: actor.companyId, bankAccountId: id },
              });
              if (referencedVoucherCount > 0) {
                const err = new Error(
                  `Cannot delete bank account "${locked.bankName}" because it is referenced by ${referencedVoucherCount} Payment Voucher(s). Deactivate the bank account instead to preserve financial audit history.`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 409;
                (err as { statusCode?: number; code?: string }).code = 'BANK_ACCOUNT_IN_USE';
                throw err;
              }
            }

            const deleteDelegate =
              typeof tx.companyBankAccount?.delete === 'function'
                ? tx.companyBankAccount
                : prisma.companyBankAccount;
            await deleteDelegate.delete({
              where: { id },
            });

            // Atomic in-transaction audit log (NEW-8)
            await AuditService.log(
              {
                companyId: actor.companyId,
                userId: actor.userId || actor.id,
                action: 'COMPANY_BANK_ACCOUNT_DELETE',
                entity: 'CompanyBankAccount',
                entityId: id,
                correlationId,
                details: { bankName: locked.bankName as string },
              },
              tx
            );
          });
        } catch (err: any) {
          const dbCode = extractDbErrorCode(err);
          if (dbCode === 'P2003' || dbCode === '23503') {
            const conflictErr = new Error(
              'Cannot delete bank account because it is referenced by existing financial records. Deactivate the bank account instead.'
            );
            (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
            (conflictErr as { statusCode?: number; code?: string }).code = 'BANK_ACCOUNT_IN_USE';
            throw conflictErr;
          }
          throw err;
        }
      });

      return { success: true, id };
    } catch (err: any) {
      if (isPgUniqueViolation(err) || isRetryablePgTransactionError(err)) {
        const conflictErr = new Error(
          'A concurrent update modified the bank account state. Please refresh and try again.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { statusCode?: number; code?: string }).code =
          'CONCURRENT_TRANSACTION_CONFLICT';
        throw conflictErr;
      }
      throw err;
    }
  }
}
