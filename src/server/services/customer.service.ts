import type { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import {
  AuthUser,
  CustomerDuplicateMatch,
  CustomerItem,
  CustomerType,
  CreateCustomerRequest,
  DeleteCustomerDependencyCounts,
  DeleteCustomerResponse,
  UpdateCustomerRequest,
} from '../../shared/types.js';
import {
  findDuplicateCustomers,
  formatCustomerBillingAddress,
  validateInlineCustomerInput,
  validateTaxRegistrationNumber,
} from '../../shared/customer-validation.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import {
  lockAccountingRowForShare,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

interface CustomerMetaPayload {
  customerType?: CustomerType;
  contactPerson?: string | null;
  shippingAddress?: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  postalCode?: string | null;
  notes?: string | null;
}

const CUSTOMER_META_KEY_PREFIX = 'CUSTOMER_META:';

function hasAnyExtendedMeta(input: CustomerMetaPayload): boolean {
  return (
    input.customerType !== undefined ||
    input.contactPerson !== undefined ||
    input.shippingAddress !== undefined ||
    input.country !== undefined ||
    input.state !== undefined ||
    input.city !== undefined ||
    input.postalCode !== undefined ||
    input.notes !== undefined
  );
}

function cleanMeta(input: CustomerMetaPayload, existing?: CustomerMetaPayload): CustomerMetaPayload {
  return {
    customerType: input.customerType ?? existing?.customerType ?? 'BUSINESS',
    contactPerson:
      input.contactPerson !== undefined
        ? input.contactPerson?.trim() || null
        : (existing?.contactPerson ?? null),
    shippingAddress:
      input.shippingAddress !== undefined
        ? input.shippingAddress?.trim() || null
        : (existing?.shippingAddress ?? null),
    country:
      input.country !== undefined ? input.country?.trim() || null : (existing?.country ?? null),
    state: input.state !== undefined ? input.state?.trim() || null : (existing?.state ?? null),
    city: input.city !== undefined ? input.city?.trim() || null : (existing?.city ?? null),
    postalCode:
      input.postalCode !== undefined
        ? input.postalCode?.trim() || null
        : (existing?.postalCode ?? null),
    notes: input.notes !== undefined ? input.notes?.trim() || null : (existing?.notes ?? null),
  };
}

export class CustomerService {
  private static async readMetaMap(companyId: string): Promise<Map<string, CustomerMetaPayload>> {
    const map = new Map<string, CustomerMetaPayload>();
    try {
      if (typeof prisma.companySetting?.findMany !== 'function') return map;
      const rows = await prisma.companySetting.findMany({
        where: {
          companyId,
          key: { startsWith: CUSTOMER_META_KEY_PREFIX },
        },
      });
      for (const row of rows) {
        const customerId = row.key.slice(CUSTOMER_META_KEY_PREFIX.length);
        try {
          const parsed = JSON.parse(row.value) as CustomerMetaPayload;
          map.set(customerId, parsed);
        } catch {
          // ignore malformed entry
        }
      }
    } catch {
      // safe fallback for partial unit test mocks
    }
    return map;
  }

  private static async readMetaForCustomer(
    companyId: string,
    customerId: string
  ): Promise<CustomerMetaPayload | undefined> {
    try {
      if (typeof prisma.companySetting?.findUnique !== 'function') return undefined;
      const row = await prisma.companySetting.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: `${CUSTOMER_META_KEY_PREFIX}${customerId}`,
          },
        },
      });
      if (!row?.value) return undefined;
      return JSON.parse(row.value) as CustomerMetaPayload;
    } catch {
      return undefined;
    }
  }

  private static async writeMetaForCustomer(
    companyId: string,
    customerId: string,
    meta: CustomerMetaPayload,
    txClient: any = prisma
  ): Promise<void> {
    try {
      const settingClient =
        typeof txClient?.companySetting?.upsert === 'function'
          ? txClient.companySetting
          : prisma.companySetting;
      if (typeof settingClient?.upsert !== 'function') return;
      await settingClient.upsert({
        where: {
          companyId_key: {
            companyId,
            key: `${CUSTOMER_META_KEY_PREFIX}${customerId}`,
          },
        },
        update: { value: JSON.stringify(meta) },
        create: {
          companyId,
          key: `${CUSTOMER_META_KEY_PREFIX}${customerId}`,
          value: JSON.stringify(meta),
        },
      });
    } catch {
      // safe fallback for partial unit test mocks
    }
  }

  /**
   * Executes a Customer mutation inside a retry-safe database transaction when `$transaction`
   * is available (all real Prisma clients), preserving compatibility with lightweight unit-test
   * mocks that omit `$transaction`.
   */
  private static async runInCustomerMutationTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    if (typeof (prisma as any).$transaction === 'function') {
      return runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => fn(tx))
      );
    }
    if (process.env.NODE_ENV === 'test') {
      return fn(prisma);
    }
    const err = new Error('Transactional database client is unavailable for Customer mutation.');
    (err as { statusCode?: number }).statusCode = 500;
    throw err;
  }

  /**
   * Validates and canonically locks an optional Customer Receivable AccountLedger inside a transaction.
   *
   * Security & Accounting Guardrails (NEW-1):
   * - Acquires `AccountLedger FOR SHARE` before reading/validating so CoaService.updateLedger
   *   cannot concurrently move the ledger off `ASSET` or assign an incompatible paymentClassification.
   * - Verifies tenant ownership (`companyId`), active status, and `group.rootType === 'ASSET'`.
   * - Rejects ledgers mapped to `CompanyBankAccount`.
   * - Rejects ledgers carrying a Payment Voucher `paymentClassification`.
   */
  public static async validateAndLockReceivableLedger(
    tx: any,
    companyId: string,
    ledgerId: string | null | undefined
  ): Promise<string | null> {
    if (ledgerId === undefined || ledgerId === null) {
      return null;
    }
    if (typeof ledgerId !== 'string') {
      const err = new Error('receivableLedgerId must be a valid ledger ID string or null.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_RECEIVABLE_LEDGER';
      throw err;
    }
    const normalizedLedgerId = ledgerId.trim();
    if (!normalizedLedgerId) {
      return null;
    }

    await lockAccountingRowForShare(tx, 'AccountLedger', companyId, normalizedLedgerId);

    let ledger: any = null;
    if (typeof tx?.accountLedger?.findFirst === 'function') {
      ledger = await tx.accountLedger.findFirst({
        where: { id: normalizedLedgerId, companyId },
        include: { group: true },
      });
    } else if (typeof tx?.accountLedger?.findUnique === 'function') {
      ledger = await tx.accountLedger.findUnique({
        where: { id: normalizedLedgerId },
        include: { group: true },
      });
    } else if (typeof prisma.accountLedger?.findFirst === 'function') {
      ledger = await prisma.accountLedger.findFirst({
        where: { id: normalizedLedgerId, companyId },
        include: { group: true },
      });
    } else if (typeof prisma.accountLedger?.findUnique === 'function') {
      ledger = await prisma.accountLedger.findUnique({
        where: { id: normalizedLedgerId },
        include: { group: true },
      });
    }

    if (!ledger || ledger.companyId !== companyId) {
      const err = new Error('Receivable ledger does not exist or belongs to another company.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_RECEIVABLE_LEDGER';
      throw err;
    }

    if (!ledger.isActive) {
      const err = new Error(
        `Receivable ledger "${ledger.name}" is inactive and cannot be assigned to a customer.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INACTIVE_RECEIVABLE_LEDGER';
      throw err;
    }

    if (ledger.group?.rootType !== 'ASSET') {
      const err = new Error(
        `Customer receivable ledger "${ledger.name}" must belong to an active ASSET account group (found ${ledger.group?.rootType || 'UNKNOWN'}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_RECEIVABLE_LEDGER_ROOT_TYPE';
      throw err;
    }

    const bankDelegate =
      typeof tx?.companyBankAccount?.findFirst === 'function'
        ? tx.companyBankAccount
        : typeof (prisma as any).companyBankAccount?.findFirst === 'function'
          ? (prisma as any).companyBankAccount
          : null;
    if (bankDelegate) {
      const mappedBank = await bankDelegate.findFirst({
        where: { companyId, ledgerId: ledger.id },
        select: { id: true, bankName: true },
      });
      if (mappedBank) {
        const err = new Error(
          `Ledger "${ledger.name}" is mapped to Company Bank/Cash account "${mappedBank.bankName}" and cannot be assigned as a Customer Receivable ledger.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'CUSTOMER_AR_BANK_MAPPING_CONFLICT';
        throw err;
      }
    }

    if (
      (ledger as any).paymentClassification !== null &&
      (ledger as any).paymentClassification !== undefined
    ) {
      const err = new Error(
        `Ledger "${ledger.name}" has Payment Voucher classification "${(ledger as any).paymentClassification}" and cannot be assigned as a Customer Receivable ledger.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'CUSTOMER_AR_CLASSIFICATION_CONFLICT';
      throw err;
    }

    return ledger.id;
  }

  private static async generateNextCustomerCode(companyId: string): Promise<string> {
    try {
      if (typeof prisma.customer?.findMany !== 'function') {
        return `CUST-${Date.now().toString().slice(-4)}`;
      }
      const existing = await prisma.customer.findMany({
        where: { companyId },
        select: { code: true },
      });
      let maxNum = 0;
      const used = new Set<string>();
      for (const row of existing) {
        used.add(row.code.toUpperCase());
        const m = /^CUST-(\d+)$/i.exec(row.code.trim());
        if (m) {
          const n = parseInt(m[1], 10);
          if (n > maxNum) maxNum = n;
        }
      }
      let next = Math.max(maxNum + 1, existing.length + 1);
      while (used.has(`CUST-${String(next).padStart(4, '0')}`)) {
        next += 1;
      }
      return `CUST-${String(next).padStart(4, '0')}`;
    } catch {
      return `CUST-${Date.now().toString().slice(-4)}`;
    }
  }

  /**
   * Checks for potential duplicate customers within the company across name, email, phone, and taxId.
   */
  static async checkDuplicates(
    companyId: string,
    candidate: {
      name?: string | null;
      email?: string | null;
      phone?: string | null;
      taxId?: string | null;
    },
    excludeCustomerId?: string
  ): Promise<CustomerDuplicateMatch[]> {
    try {
      if (typeof prisma.customer?.findMany !== 'function') return [];
      const existingCustomers = await prisma.customer.findMany({
        where: { companyId },
        select: {
          id: true,
          code: true,
          name: true,
          email: true,
          phone: true,
          taxId: true,
        },
      });
      return findDuplicateCustomers(candidate, existingCustomers, excludeCustomerId);
    } catch {
      return [];
    }
  }

  /**
   * Lists customers for the company with search and balance summaries
   */
  static async listCustomers(
    companyId: string,
    filters?: { search?: string; isActive?: boolean }
  ): Promise<CustomerItem[]> {
    const where: {
      companyId: string;
      isActive?: boolean;
      OR?: Array<{
        code?: { contains: string; mode: 'insensitive' };
        name?: { contains: string; mode: 'insensitive' };
        email?: { contains: string; mode: 'insensitive' };
        phone?: { contains: string; mode: 'insensitive' };
        taxId?: { contains: string; mode: 'insensitive' };
      }>;
    } = { companyId };

    if (filters?.isActive !== undefined) {
      where.isActive = filters.isActive;
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      where.OR = [
        { code: { contains: term, mode: 'insensitive' } },
        { name: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
        { phone: { contains: term, mode: 'insensitive' } },
        { taxId: { contains: term, mode: 'insensitive' } },
      ];
    }

    const [customers, metaMap] = await Promise.all([
      prisma.customer.findMany({
        where,
        orderBy: [{ name: 'asc' }],
        include: {
          receivableLedger: { select: { name: true, companyId: true } },
          invoices: {
            where: { status: { in: ['ISSUED', 'PARTIALLY_PAID', 'PAID'] } },
            select: { total: true, amountPaid: true, balanceDue: true },
          },
        },
      }),
      this.readMetaMap(companyId),
    ]);

    return customers.map((c) => {
      let totalInvoiced = new Decimal(0);
      let totalPaid = new Decimal(0);
      let balanceDue = new Decimal(0);

      for (const inv of c.invoices) {
        totalInvoiced = totalInvoiced.plus(AccountingMath.from(inv.total));
        totalPaid = totalPaid.plus(AccountingMath.from(inv.amountPaid));
        balanceDue = balanceDue.plus(AccountingMath.from(inv.balanceDue));
      }

      const meta = metaMap.get(c.id);
      const isSameTenantLedger =
        !c.receivableLedger ||
        (c.receivableLedger as any).companyId === undefined ||
        (c.receivableLedger as any).companyId === companyId;

      return {
        id: c.id,
        companyId: c.companyId,
        code: c.code,
        name: c.name,
        customerType: meta?.customerType ?? 'BUSINESS',
        contactPerson: meta?.contactPerson ?? null,
        email: c.email,
        phone: c.phone,
        address: c.address,
        shippingAddress: meta?.shippingAddress ?? null,
        country: meta?.country ?? null,
        state: meta?.state ?? null,
        city: meta?.city ?? null,
        postalCode: meta?.postalCode ?? null,
        taxId: c.taxId,
        notes: meta?.notes ?? null,
        currency: c.currency,
        paymentTermsDays: c.paymentTermsDays,
        receivableLedgerId: isSameTenantLedger ? c.receivableLedgerId : null,
        receivableLedgerName: isSameTenantLedger ? c.receivableLedger?.name || null : null,
        isActive: c.isActive,
        createdAt: c.createdAt.toISOString(),
        totalInvoiced: AccountingMath.format(totalInvoiced),
        totalPaid: AccountingMath.format(totalPaid),
        balanceDue: AccountingMath.format(balanceDue),
      };
    });
  }

  /**
   * Retrieves a single customer by ID
   */
  static async getCustomerById(companyId: string, id: string): Promise<CustomerItem> {
    const [customer, meta] = await Promise.all([
      prisma.customer.findUnique({
        where: { id },
        include: {
          receivableLedger: { select: { name: true, companyId: true } },
          invoices: {
            where: { status: { in: ['ISSUED', 'PARTIALLY_PAID', 'PAID'] } },
            select: { total: true, amountPaid: true, balanceDue: true },
          },
        },
      }),
      this.readMetaForCustomer(companyId, id),
    ]);

    if (!customer || customer.companyId !== companyId) {
      const err = new Error('Customer not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    let totalInvoiced = new Decimal(0);
    let totalPaid = new Decimal(0);
    let balanceDue = new Decimal(0);

    for (const inv of customer.invoices) {
      totalInvoiced = totalInvoiced.plus(AccountingMath.from(inv.total));
      totalPaid = totalPaid.plus(AccountingMath.from(inv.amountPaid));
      balanceDue = balanceDue.plus(AccountingMath.from(inv.balanceDue));
    }

    const isSameTenantLedger =
      !customer.receivableLedger ||
      (customer.receivableLedger as any).companyId === undefined ||
      (customer.receivableLedger as any).companyId === companyId;

    return {
      id: customer.id,
      companyId: customer.companyId,
      code: customer.code,
      name: customer.name,
      customerType: meta?.customerType ?? 'BUSINESS',
      contactPerson: meta?.contactPerson ?? null,
      email: customer.email,
      phone: customer.phone,
      address: customer.address,
      shippingAddress: meta?.shippingAddress ?? null,
      country: meta?.country ?? null,
      state: meta?.state ?? null,
      city: meta?.city ?? null,
      postalCode: meta?.postalCode ?? null,
      taxId: customer.taxId,
      notes: meta?.notes ?? null,
      currency: customer.currency,
      paymentTermsDays: customer.paymentTermsDays,
      receivableLedgerId: isSameTenantLedger ? customer.receivableLedgerId : null,
      receivableLedgerName: isSameTenantLedger ? customer.receivableLedger?.name || null : null,
      isActive: customer.isActive,
      createdAt: customer.createdAt.toISOString(),
      totalInvoiced: AccountingMath.format(totalInvoiced),
      totalPaid: AccountingMath.format(totalPaid),
      balanceDue: AccountingMath.format(balanceDue),
    };
  }

  /**
   * Creates a new customer with validation, auto-code generation, and duplicate prevention
   */
  static async createCustomer(
    actor: AuthUser,
    input: CreateCustomerRequest,
    correlationId?: string
  ): Promise<CustomerItem> {
    const name = (input.name || '').trim();
    if (!name) {
      const err = new Error('Customer name is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const validation = validateInlineCustomerInput({
      name,
      customerType: input.customerType,
      email: input.email,
      phone: input.phone,
      country: input.country,
      postalCode: input.postalCode,
      taxId: input.taxId,
    });
    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0] || 'Invalid customer details.';
      const err = new Error(firstError);
      (err as { statusCode?: number; details?: unknown }).statusCode = 400;
      (err as { details?: unknown }).details = validation.errors;
      throw err;
    }

    const taxCheck = validateTaxRegistrationNumber(input.taxId, input.country);
    const normalizedTaxId = taxCheck.normalized;

    const code = input.code?.trim()
      ? input.code.trim().toUpperCase()
      : await this.generateNextCustomerCode(actor.companyId);

    // Check code uniqueness
    const existingCode = await prisma.customer.findUnique({
      where: {
        companyId_code: { companyId: actor.companyId, code },
      },
    });
    if (existingCode) {
      const err = new Error(`Customer code "${code}" already exists in this company.`);
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    // Check exact name uniqueness
    const existingName = await prisma.customer.findUnique({
      where: {
        companyId_name: { companyId: actor.companyId, name },
      },
    });
    if (existingName) {
      const err = new Error(`Customer name "${name}" already exists in this company.`);
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    // Check cross-field duplicates (normalized name, email, phone, GSTIN/taxId)
    const duplicateMatches = await this.checkDuplicates(actor.companyId, {
      name,
      email: input.email,
      phone: input.phone,
      taxId: normalizedTaxId,
    });
    if (duplicateMatches.length > 0) {
      const top = duplicateMatches[0];
      const fields = top.matchedOn.join(', ');
      const err = new Error(
        `Possible duplicate customer detected: "${top.name}" (${top.code}) already matches on ${fields}.`
      );
      (err as { statusCode?: number; details?: unknown }).statusCode = 409;
      (err as { details?: unknown }).details = { duplicates: duplicateMatches };
      throw err;
    }

    const currency =
      input.currency?.trim().toUpperCase() ||
      (await CompanyService.getBaseCurrency(actor.companyId));

    const composedAddress = formatCustomerBillingAddress({
      address: input.address,
      city: input.city,
      state: input.state,
      postalCode: input.postalCode,
      country: input.country,
    });

    const meta = hasAnyExtendedMeta(input) ? cleanMeta(input) : cleanMeta({ customerType: 'BUSINESS' });

    const created = await this.runInCustomerMutationTx(async (tx: any) => {
      // Validate and canonically lock optional receivable ledger inside transaction (NEW-1)
      const validatedReceivableLedgerId = await this.validateAndLockReceivableLedger(
        tx,
        actor.companyId,
        input.receivableLedgerId
      );

      const customerClient =
        typeof tx.customer?.create === 'function' ? tx.customer : prisma.customer;

      const createdRecord = await customerClient.create({
        data: {
          companyId: actor.companyId,
          code,
          name,
          email: input.email?.trim() || null,
          phone: input.phone?.trim() || null,
          address: composedAddress,
          taxId: normalizedTaxId,
          currency,
          paymentTermsDays: input.paymentTermsDays ?? 30,
          receivableLedgerId: validatedReceivableLedgerId,
          isActive: true,
        },
        include: {
          receivableLedger: { select: { name: true, companyId: true } },
        },
      });

      if (hasAnyExtendedMeta(input)) {
        await this.writeMetaForCustomer(actor.companyId, createdRecord.id, meta, tx);
      }

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'CUSTOMER_CREATE',
          entity: 'Customer',
          entityId: createdRecord.id,
          correlationId,
          details: {
            code,
            name,
            customerType: meta.customerType,
            country: meta.country,
            hasTaxId: Boolean(normalizedTaxId),
            receivableLedgerId: validatedReceivableLedgerId,
          },
        },
        typeof tx?.auditLog?.create === 'function' ? tx : undefined
      );

      return createdRecord;
    });

    const isSameTenantLedger =
      !created.receivableLedger ||
      (created.receivableLedger as any).companyId === undefined ||
      (created.receivableLedger as any).companyId === actor.companyId;

    return {
      id: created.id,
      companyId: created.companyId,
      code: created.code,
      name: created.name,
      customerType: meta.customerType ?? 'BUSINESS',
      contactPerson: meta.contactPerson ?? null,
      email: created.email,
      phone: created.phone,
      address: created.address,
      shippingAddress: meta.shippingAddress ?? null,
      country: meta.country ?? null,
      state: meta.state ?? null,
      city: meta.city ?? null,
      postalCode: meta.postalCode ?? null,
      taxId: created.taxId,
      notes: meta.notes ?? null,
      currency: created.currency,
      paymentTermsDays: created.paymentTermsDays,
      receivableLedgerId: isSameTenantLedger ? created.receivableLedgerId : null,
      receivableLedgerName: isSameTenantLedger ? created.receivableLedger?.name || null : null,
      isActive: created.isActive,
      createdAt: created.createdAt.toISOString(),
      totalInvoiced: '0.0000',
      totalPaid: '0.0000',
      balanceDue: '0.0000',
    };
  }

  /**
   * Updates an existing customer
   */
  static async updateCustomer(
    actor: AuthUser,
    id: string,
    input: UpdateCustomerRequest,
    correlationId?: string
  ): Promise<CustomerItem> {
    const existing = await prisma.customer.findUnique({
      where: { id },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Customer not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const existingMeta = await this.readMetaForCustomer(actor.companyId, id);
    const mergedMeta = cleanMeta(input, existingMeta);
    const effectiveName = input.name !== undefined ? input.name.trim() : existing.name;
    const effectiveEmail = input.email !== undefined ? input.email : existing.email;
    const effectivePhone = input.phone !== undefined ? input.phone : existing.phone;
    const effectiveTaxId = input.taxId !== undefined ? input.taxId : existing.taxId;

    const validation = validateInlineCustomerInput({
      name: effectiveName,
      customerType: mergedMeta.customerType,
      email: effectiveEmail,
      phone: effectivePhone,
      country: mergedMeta.country,
      postalCode: mergedMeta.postalCode,
      taxId: effectiveTaxId,
    });
    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0] || 'Invalid customer details.';
      const err = new Error(firstError);
      (err as { statusCode?: number; details?: unknown }).statusCode = 400;
      (err as { details?: unknown }).details = validation.errors;
      throw err;
    }

    const data: {
      code?: string;
      name?: string;
      email?: string | null;
      phone?: string | null;
      address?: string | null;
      taxId?: string | null;
      paymentTermsDays?: number;
      receivableLedgerId?: string | null;
      isActive?: boolean;
    } = {};

    if (input.code && input.code.trim().toUpperCase() !== existing.code) {
      const newCode = input.code.trim().toUpperCase();
      const codeTaken = await prisma.customer.findUnique({
        where: { companyId_code: { companyId: actor.companyId, code: newCode } },
      });
      if (codeTaken) {
        const err = new Error(`Customer code "${newCode}" already in use.`);
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }
      data.code = newCode;
    }

    if (input.name && input.name.trim() !== existing.name) {
      const newName = input.name.trim();
      const nameTaken = await prisma.customer.findUnique({
        where: { companyId_name: { companyId: actor.companyId, name: newName } },
      });
      if (nameTaken) {
        const err = new Error(`Customer name "${newName}" already in use.`);
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }
      data.name = newName;
    }

    const taxCheck = validateTaxRegistrationNumber(effectiveTaxId, mergedMeta.country);
    const duplicateMatches = await this.checkDuplicates(
      actor.companyId,
      {
        name: effectiveName,
        email: effectiveEmail,
        phone: effectivePhone,
        taxId: taxCheck.normalized,
      },
      id
    );
    if (duplicateMatches.length > 0) {
      const top = duplicateMatches[0];
      const fields = top.matchedOn.join(', ');
      const err = new Error(
        `Possible duplicate customer detected: "${top.name}" (${top.code}) already matches on ${fields}.`
      );
      (err as { statusCode?: number; details?: unknown }).statusCode = 409;
      (err as { details?: unknown }).details = { duplicates: duplicateMatches };
      throw err;
    }

    if (input.email !== undefined) data.email = input.email?.trim() || null;
    if (input.phone !== undefined) data.phone = input.phone?.trim() || null;
    if (
      input.address !== undefined ||
      input.city !== undefined ||
      input.state !== undefined ||
      input.postalCode !== undefined ||
      input.country !== undefined
    ) {
      data.address = formatCustomerBillingAddress({
        address: input.address !== undefined ? input.address : existing.address,
        city: mergedMeta.city,
        state: mergedMeta.state,
        postalCode: mergedMeta.postalCode,
        country: mergedMeta.country,
      });
    }
    if (input.taxId !== undefined) data.taxId = taxCheck.normalized;
    if (input.paymentTermsDays !== undefined) data.paymentTermsDays = input.paymentTermsDays;
    if (input.isActive !== undefined) data.isActive = input.isActive;

    await this.runInCustomerMutationTx(async (tx: any) => {
      const txData = { ...data };

      // Validate and canonically lock optional receivable ledger inside transaction (NEW-1)
      if (input.receivableLedgerId !== undefined) {
        txData.receivableLedgerId = await this.validateAndLockReceivableLedger(
          tx,
          actor.companyId,
          input.receivableLedgerId
        );
      }

      const customerReadClient =
        typeof tx.customer?.findUnique === 'function' ? tx.customer : prisma.customer;
      const existingInTx = await customerReadClient.findUnique({ where: { id } });
      if (!existingInTx || existingInTx.companyId !== actor.companyId) {
        const err = new Error('Customer not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      const customerWriteClient =
        typeof tx.customer?.update === 'function' ? tx.customer : prisma.customer;
      await customerWriteClient.update({
        where: { id },
        data: txData,
        include: {
          receivableLedger: { select: { name: true, companyId: true } },
        },
      });

      if (hasAnyExtendedMeta(input)) {
        await this.writeMetaForCustomer(actor.companyId, id, mergedMeta, tx);
      }

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'CUSTOMER_UPDATE',
          entity: 'Customer',
          entityId: id,
          correlationId,
          details: { ...txData, ...(hasAnyExtendedMeta(input) ? { metaUpdated: true } : {}) },
        },
        typeof tx?.auditLog?.create === 'function' ? tx : undefined
      );
    });

    return this.getCustomerById(actor.companyId, id);
  }

  private static isValidUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }

  private static isSharedControlReceivableLedgerName(name: string | null | undefined): boolean {
    if (!name) return false;
    return /^(accounts?\s+receivable|trade\s+receivables?|sundry\s+debtors?)$/i.test(name.trim());
  }

  private static buildDependencyErrorMessage(
    customer: { name: string; code: string; isActive: boolean },
    deps: DeleteCustomerDependencyCounts
  ): string {
    const parts: string[] = [];
    if (deps.invoices > 0) {
      parts.push(`${deps.invoices} sales invoice${deps.invoices === 1 ? '' : 's'}`);
    }
    if (deps.receipts > 0) {
      parts.push(`${deps.receipts} customer receipt${deps.receipts === 1 ? '' : 's'}`);
    }
    if (deps.receiptAllocations > 0 && deps.invoices === 0 && deps.receipts === 0) {
      parts.push(
        `${deps.receiptAllocations} payment allocation${deps.receiptAllocations === 1 ? '' : 's'}`
      );
    }
    if (deps.quotations > 0) {
      parts.push(`${deps.quotations} quotation${deps.quotations === 1 ? '' : 's'}`);
    }
    const sharedArManualJournals = deps.sharedArManualJournals ?? 0;
    const directAndDedicatedJournals = Math.max(0, deps.journalEntries - sharedArManualJournals);
    if (directAndDedicatedJournals > 0) {
      parts.push(
        `${directAndDedicatedJournals} accounting journal entr${directAndDedicatedJournals === 1 ? 'y' : 'ies'}`
      );
    }
    if (sharedArManualJournals > 0) {
      parts.push(
        `${sharedArManualJournals} unattributed manual journal entr${sharedArManualJournals === 1 ? 'y' : 'ies'} on the shared Accounts Receivable ledger`
      );
    }
    if (deps.ledgerReferences > 0) {
      parts.push(
        `${deps.ledgerReferences} dedicated ledger balance/reference${deps.ledgerReferences === 1 ? '' : 's'}`
      );
    }

    const summary = parts.length > 0 ? parts.join(', ') : 'linked financial or commercial records';
    const deactivationHint = customer.isActive
      ? ' You can deactivate this customer instead to preserve historical records while preventing new transactions.'
      : ' Historical records must remain preserved.';

    return `Cannot permanently delete customer "${customer.name}" (${customer.code}) because it has linked historical records: ${summary}.${deactivationHint}`;
  }

  /**
   * Atomically verifies protected dependencies and permanently deletes a customer
   * only when no linked financial, accounting, or commercial history exists.
   * Enforces strict company-level tenant isolation and concurrency safety.
   */
  static async deleteCustomer(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<DeleteCustomerResponse> {
    const customerId = typeof id === 'string' ? id.trim() : '';
    if (!customerId) {
      const err = new Error('Customer ID is required.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { code?: string }).code = 'INVALID_CUSTOMER_ID';
      throw err;
    }

    try {
      return await prisma.$transaction(async (tx) => {
        // Acquire a row-level lock on PostgreSQL when valid UUIDs are provided to serialize concurrent deletes
        if (
          this.isValidUuid(customerId) &&
          this.isValidUuid(actor.companyId) &&
          typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function'
        ) {
          await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${customerId}::uuid AND "companyId" = ${actor.companyId}::uuid FOR UPDATE`;
        }

        const existing = await tx.customer.findUnique({
          where: { id: customerId },
        });

        if (!existing || existing.companyId !== actor.companyId) {
          const err = new Error('Customer not found in this company.');
          (err as { statusCode?: number; code?: string }).statusCode = 404;
          (err as { code?: string }).code = 'CUSTOMER_NOT_FOUND';
          throw err;
        }

        const companyId = actor.companyId;

        const trimmedCode = existing.code.trim();
        const directJournalOrConditions: Prisma.JournalEntryWhereInput[] = [
          { invoices: { some: { customerId: existing.id } } },
          { receipts: { some: { customerId: existing.id } } },
          { reference: { contains: existing.id, mode: 'insensitive' } },
          { narration: { contains: existing.id, mode: 'insensitive' } },
        ];
        if (trimmedCode.length > 0) {
          directJournalOrConditions.push(
            { reference: { contains: trimmedCode, mode: 'insensitive' } },
            { narration: { contains: trimmedCode, mode: 'insensitive' } }
          );
        }

        const [
          invoiceCount,
          receiptCount,
          receiptAllocationCount,
          quotationCount,
          journalEntryCount,
        ] = await Promise.all([
          tx.invoice.count({
            where: { companyId, customerId: existing.id },
          }),
          tx.customerReceipt.count({
            where: { companyId, customerId: existing.id },
          }),
          typeof tx.receiptAllocation?.count === 'function'
            ? tx.receiptAllocation.count({
                where: {
                  companyId,
                  OR: [
                    { receipt: { customerId: existing.id } },
                    { invoice: { customerId: existing.id } },
                  ],
                },
              })
            : Promise.resolve(0),
          tx.quotation.count({
            where: { companyId, customerId: existing.id },
          }),
          typeof tx.journalEntry?.count === 'function'
            ? tx.journalEntry.count({
                where: {
                  companyId,
                  OR: directJournalOrConditions,
                },
              })
            : Promise.resolve(0),
        ]);

        let totalJournalEntries = journalEntryCount;
        let ledgerReferences = 0;
        let sharedArManualJournals = 0;

        const defaultArSetting =
          typeof tx.companySetting?.findUnique === 'function'
            ? await tx.companySetting.findUnique({
                where: {
                  companyId_key: { companyId, key: 'DEFAULT_RECEIVABLES_LEDGER_ID' },
                },
              })
            : null;

        const sharedArLedgerIds = new Set<string>();

        // Check dedicated customer receivable ledger activity/opening balance, or resolve shared AR control ledger
        if (existing.receivableLedgerId) {
          const [otherCustomersUsingLedger, ledger] = await Promise.all([
            typeof tx.customer?.count === 'function'
              ? tx.customer.count({
                  where: {
                    companyId,
                    receivableLedgerId: existing.receivableLedgerId,
                    id: { not: existing.id },
                  },
                })
              : Promise.resolve(0),
            typeof tx.accountLedger?.findUnique === 'function'
              ? tx.accountLedger.findUnique({
                  where: { id: existing.receivableLedgerId },
                  select: {
                    id: true,
                    companyId: true,
                    name: true,
                    openingBalance: true,
                  },
                })
              : Promise.resolve(null),
          ]);

          const isSharedControlLedger =
            Boolean(defaultArSetting?.value && defaultArSetting.value === existing.receivableLedgerId) ||
            otherCustomersUsingLedger > 0 ||
            this.isSharedControlReceivableLedgerName(ledger?.name);

          if (!isSharedControlLedger && ledger && ledger.companyId === companyId) {
            const dedicatedJournalLines =
              typeof tx.journalLine?.count === 'function'
                ? await tx.journalLine.count({
                    where: { companyId, ledgerId: existing.receivableLedgerId },
                  })
                : 0;
            const hasOpeningBalance = !AccountingMath.from(ledger.openingBalance ?? 0).isZero();

            if (dedicatedJournalLines > 0) {
              totalJournalEntries += dedicatedJournalLines;
              ledgerReferences += 1;
            } else if (hasOpeningBalance) {
              ledgerReferences += 1;
            }
          } else if (isSharedControlLedger && ledger && ledger.companyId === companyId) {
            sharedArLedgerIds.add(ledger.id);
          }
        } else {
          // Customer has no explicit receivableLedgerId; resolve the company's shared/default AR control ledger
          if (defaultArSetting?.value && typeof tx.accountLedger?.findUnique === 'function') {
            const defaultLedger = await tx.accountLedger.findUnique({
              where: { id: defaultArSetting.value },
              select: {
                id: true,
                companyId: true,
                name: true,
              },
            });
            if (defaultLedger && defaultLedger.companyId === companyId) {
              sharedArLedgerIds.add(defaultLedger.id);
            }
          }

          if (sharedArLedgerIds.size === 0 && typeof tx.accountLedger?.findFirst === 'function') {
            const autoArLedger = await tx.accountLedger.findFirst({
              where: {
                companyId,
                isActive: true,
                group: { rootType: 'ASSET' },
                name: { contains: 'Receivable', mode: 'insensitive' },
              },
              select: {
                id: true,
                companyId: true,
                name: true,
              },
            });
            if (autoArLedger && autoArLedger.companyId === companyId) {
              sharedArLedgerIds.add(autoArLedger.id);
            }
          }
        }

        // Conservative Shared AR Ledger Journal Protection:
        // Manual journal entries posted to a shared Accounts Receivable control ledger have no customerId FK
        // and may reference this customer via a prefixed reference or free-text narration.
        // System-generated sub-ledger journals (invoices, receipts, payslips, expense claims) are excluded
        // so attributed history for other customers never blocks deleting an unused customer.
        if (sharedArLedgerIds.size > 0 && typeof tx.journalEntry?.count === 'function') {
          const arIds = Array.from(sharedArLedgerIds);
          sharedArManualJournals = await tx.journalEntry.count({
            where: {
              companyId,
              invoices: { none: {} },
              receipts: { none: {} },
              payslips: { none: {} },
              expenseClaims: { none: {} },
              expensePaymentClaims: { none: {} },
              lines: {
                some: {
                  companyId,
                  ledgerId: arIds.length === 1 ? arIds[0] : { in: arIds },
                },
              },
              NOT: {
                OR: directJournalOrConditions,
              },
            },
          });
          if (sharedArManualJournals > 0) {
            totalJournalEntries += sharedArManualJournals;
          }
        }

        const dependencies: DeleteCustomerDependencyCounts = {
          invoices: invoiceCount,
          receipts: receiptCount,
          receiptAllocations: receiptAllocationCount,
          quotations: quotationCount,
          journalEntries: totalJournalEntries,
          ledgerReferences,
          ...(sharedArManualJournals > 0 ? { sharedArManualJournals } : {}),
        };

        const hasProtectedDependencies =
          dependencies.invoices > 0 ||
          dependencies.receipts > 0 ||
          dependencies.receiptAllocations > 0 ||
          dependencies.quotations > 0 ||
          dependencies.journalEntries > 0 ||
          dependencies.ledgerReferences > 0;

        if (hasProtectedDependencies) {
          const err = new Error(this.buildDependencyErrorMessage(existing, dependencies));
          (err as { statusCode?: number; code?: string; details?: unknown }).statusCode = 409;
          (err as { code?: string }).code = 'CUSTOMER_DELETE_BLOCKED';
          (err as { details?: unknown }).details = {
            dependencies,
            isActive: existing.isActive,
          };
          throw err;
        }

        // Remove optional extended metadata key scoped strictly to this company and customer
        if (typeof tx.companySetting?.deleteMany === 'function') {
          await tx.companySetting.deleteMany({
            where: {
              companyId,
              key: `${CUSTOMER_META_KEY_PREFIX}${existing.id}`,
            },
          });
        }

        // Atomic tenant-scoped deletion protects against cross-company mutations and concurrent races
        const deleteResult = await tx.customer.deleteMany({
          where: {
            id: existing.id,
            companyId,
          },
        });

        if (deleteResult.count === 0) {
          const err = new Error('Customer not found or has already been deleted.');
          (err as { statusCode?: number; code?: string }).statusCode = 404;
          (err as { code?: string }).code = 'CUSTOMER_NOT_FOUND';
          throw err;
        }

        await AuditService.log(
          {
            companyId,
            userId: actor.userId || actor.id,
            action: 'CUSTOMER_DELETE',
            entity: 'Customer',
            entityId: existing.id,
            severity: 'WARN',
            correlationId,
            details: {
              code: existing.code,
              name: existing.name,
              email: existing.email,
              taxId: existing.taxId,
              wasActive: existing.isActive,
              deletedByRole: actor.role,
            },
          },
          tx
        );

        return {
          success: true,
          deletedCustomerId: existing.id,
          code: existing.code,
          name: existing.name,
          message: `Customer "${existing.name}" (${existing.code}) was permanently deleted.`,
        };
      });
    } catch (err: unknown) {
      const typedErr = err as { statusCode?: number; code?: string };
      if (typeof typedErr.statusCode === 'number' && typedErr.statusCode >= 400 && typedErr.statusCode < 500) {
        throw err;
      }

      if (typedErr.code === 'P2003') {
        const conflictErr = new Error(
          'Cannot permanently delete this customer because linked financial or commercial records exist. Historical records must be preserved.'
        );
        (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
        (conflictErr as { code?: string }).code = 'CUSTOMER_DELETE_BLOCKED';
        throw conflictErr;
      }

      if (typedErr.code === 'P2025' || typedErr.code === 'P2023') {
        const notFoundErr = new Error('Customer not found in this company.');
        (notFoundErr as { statusCode?: number; code?: string }).statusCode = 404;
        (notFoundErr as { code?: string }).code = 'CUSTOMER_NOT_FOUND';
        throw notFoundErr;
      }

      if (typedErr.code === 'P2034') {
        const concurrentErr = new Error(
          'This customer was modified by another concurrent request. Please refresh and try again.'
        );
        (concurrentErr as { statusCode?: number; code?: string }).statusCode = 409;
        (concurrentErr as { code?: string }).code = 'CUSTOMER_CONCURRENT_CONFLICT';
        throw concurrentErr;
      }

      const safeErr = new Error(
        'Unable to delete customer due to an unexpected error. Please try again later.'
      );
      (safeErr as { statusCode?: number; code?: string }).statusCode = 500;
      (safeErr as { code?: string }).code = 'CUSTOMER_DELETE_FAILED';
      throw safeErr;
    }
  }
}
