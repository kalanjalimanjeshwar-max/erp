import { prisma } from '../db/client.js';
import { AccountRootType, PaymentLedgerClassification } from '../../shared/types.js';

/**
 * Shared authoritative Payroll Expense ledger identification and isolation guards.
 *
 * Consumed by:
 * - PayrollService (resolveAccountMappings, postPeriod)
 * - PaymentVoucherService (loadEligibilityContext, evaluateLedgerEligibility)
 * - CoaService (assertPaymentClassificationGuardrails)
 *
 * Design principles:
 * 1. Primary protection is explicit schema/database state — NOT a fragile name-only regex:
 *    a) Explicit `CompanySetting` key `PAYROLL_EXPENSE_LEDGER_ID`.
 *    b) Historical posted Payroll journal debit lines (`JournalEntry` linked via
 *       `Payslip.journalEntryId` or `idempotencyKey LIKE 'PAYROLL-%'`), which also
 *       authoritatively captures per-run `accountOverrides.payrollExpenseLedgerId`.
 *    c) Bidirectional guardrail in `PayrollService`: payroll posting refuses to debit any
 *       ledger classified as `OPERATING_EXPENSE` (or any Payment Voucher expense/direct
 *       classification) and verifies the target ledger under `AccountLedger FOR UPDATE`.
 * 2. Secondary auto-discovery fallback (for tenants without `PAYROLL_EXPENSE_LEDGER_ID`):
 *    Uses ONE shared substring rule across PayrollService, CoaService, and PaymentVoucherService
 *    so compound names (`StaffSalaries`, `PayrollExpenses`, `MonthlyWages`, `DirectWages`)
 *    match consistently, while legitimate vendor/software/service operating expenses
 *    (`Payroll Software Subscription`, `Payroll Processing Fees`, `Payroll Outsourcing Fees`,
 *    `Salary Survey Expense`, etc.) are explicitly excluded and remain eligible for
 *    `OPERATING_EXPENSE` and `EXPENSE_PAYMENT`.
 */

const PAYROLL_CORE_SUBSTRING_REGEX =
  /(?:salar(?:y|ies)|payroll|wages|\bwage\b|(?:daily|staff|direct|monthly|hourly|basic|worker|labor|labour)wage\b)/i;

/**
 * Narrow, conservative vendor/service exclusion patterns (HIGH-3 & AUDIT-HIGH-2):
 * Exclude a ledger from payroll protection ONLY when the name provides explicit
 * evidence of a third-party vendor fee, subscription, processing charge, bureau,
 * survey, filing, or vendor software/platform expense.
 *
 * Explicitly preserves legitimate departmental/workforce payroll ledgers:
 * - Colon/slash departmental hierarchy ("Salaries: Software Engineering",
 *   "Salaries/Software Engineering", "Salaries: Platform Engineering",
 *   "Salaries: Consulting Team", "Salaries: Advisory Team", "Software: Salaries")
 * - Division-prefixed salaries ("Cloud Salaries", "SaaS Salaries")
 * - Workforce/role-qualified names ("Payroll Software Engineers",
 *   "Payroll Compliance Employees", "Payroll Support Engineers",
 *   "Software Engineering Salaries", "Field Services Wages", "Support Team Wages",
 *   "Audit Department Salaries", "Compliance Staff Payroll")
 */
const WORKFORCE_ROLE_OR_UNIT_NOUN_SOURCE =
  '(?:engineering|engineers?|developers?|department|dept|team|staff|division|unit|group|employees?|personnel|workers?|specialists?|analysts?|officers?|managers?|leads?|administrators?|coordinators?|associates?|supervisors?|directors?|executives?|technicians?|clerks?|interns?|contractors?|crew|workforce|headcount)';

const COMPENSATION_NOUN_SOURCE =
  '(?:salar(?:y|ies)|wages?|overtime|bonuses?|allowances?|stipends?|compensation|remuneration)';

const TRAILING_WORKFORCE_OR_PAYROLL_NOUN_SOURCE =
  `(?:${WORKFORCE_ROLE_OR_UNIT_NOUN_SOURCE}|${COMPENSATION_NOUN_SOURCE}|payroll)`;

const WORKFORCE_ROLE_OR_UNIT_NOUN_REGEX = new RegExp(
  `\\b${WORKFORCE_ROLE_OR_UNIT_NOUN_SOURCE}\\b`,
  'i'
);

// Explicit extra compensation nouns that are never vendor service expenses in a head phrase
// (note: "compensation" is evaluated separately so explicit "Compensation Survey Fees" is allowed).
const DIRECT_EXTRA_COMPENSATION_REGEX =
  /\b(?:overtime|bonuses?|allowances?|stipends?|remuneration)\b/i;

const COMPENSATION_WORD_REGEX = /\bcompensation\b/i;

// Unambiguous commercial/billing vendor head terms (fee, charge, subscription, software,
// SaaS, hosting, license, survey, bureau, vendor, provider, seminar). Required when a
// workforce/org-unit pre-modifier or cost-center suffix appears alongside the vendor phrase.
const EXPLICIT_COMMERCIAL_VENDOR_TERM_REGEX =
  /\b(?:fees?|charges?|subscriptions?|software|saas|hosting|licen[cs](?:e|es|ing)|surveys?|bureaus?|vendors?|providers?|seminars?)\b/i;

// Distinguishes genuine vendor-headed names (e.g. "Salary Survey - External",
// "Payroll Processing Fees - ADP") from compensation-headed names
// (e.g. "Salaries - Payroll Processing", "Wages - Processing for Payroll", "Outsourced Salaries").
const VENDOR_SERVICE_HEAD_TERM_REGEX =
  /\b(?:subscriptions?|processing|fees?|charges?|outsourcing|bureaus?|vendors?|providers?|surveys?|licen[cs](?:e|es|ing)|filing|seminars?|software|saas|platforms?|tools?|hosting|portals?|systems?|services?|agenc(?:y|ies)|consult(?:ing|ants?)|advisory|compliance|audit|support|maintenance|training|bank)\b/i;

const DIRECT_SALARY_OR_WAGE_HEAD_REGEX = /\b(?:salar(?:y|ies)|wages?)\b/i;
const DIRECT_WAGE_OR_EXTRA_COMP_TAIL_REGEX =
  /\b(?:wages?|overtime|bonuses?|allowances?|stipends?|remuneration|compensation|payroll)\b/i;
const SALARY_OR_WAGE_BEFORE_PAYROLL_REGEX = /\b(?:salar(?:y|ies)|wages?)\b.*\bpayroll\b/i;

// Splits top-level clause delimiters (` - `, ` – `, ` — `, `:`, `/`, `(`, `[`)
// while intentionally NOT splitting hyphenated compound words such as `Third-Party`.
const CLAUSE_DELIMITER_REGEX = /\s+[-–—]\s+|[:/([]/;

const SURVEY_EXPENSE_HEAD_REGEX =
  /\bsurveys?\b/i;

const COMPENSATION_SURVEY_VENDOR_PATTERN = new RegExp(
  `\\bcompensation(?:\\s+benchmarking)?\\s+surveys?(?:\\s+(?:fees?|charges?|expenses?|costs?|services?|subscriptions?))\\b(?!.*\\b${TRAILING_WORKFORCE_OR_PAYROLL_NOUN_SOURCE}\\b)`,
  'i'
);

const PAYROLL_VENDOR_SERVICE_EXCLUSION_PATTERNS: ReadonlyArray<RegExp> = [
  // 1. Whitespace-joined (NEVER ':' or '/') payroll/salary/wage(s) followed by an unambiguous
  //    vendor fee, subscription, processing, outsourcing, bureau, vendor, provider, survey,
  //    license, filing, or seminar head term — and NOT followed anywhere later in the head clause
  //    by workforce, department, compensation, or payroll/salary/wage nouns.
  new RegExp(
    `\\b(?:payroll|salar(?:y|ies)|wages?)(?:\\s+(?:tax|benchmarking|admin(?:istration)?|management|bank|software|saas|cloud|platform|system|portal|hosting|service|processing|outsourcing|compliance|audit|support|maintenance|training|advisory|consulting))*\\s+(?:subscriptions?|processing|fees?|charges?|outsourc(?:ing|ed)|bureaus?|vendors?|providers?|surveys?|licen[cs](?:e|es|ing)|filing|seminars?)\\b(?!.*\\b${TRAILING_WORKFORCE_OR_PAYROLL_NOUN_SOURCE}\\b)`,
    'i'
  ),

  // 2. Explicit "Payroll <software/platform/tool/hosting/services/consulting/advisory/compliance/...>"
  //    strictly whitespace-separated after "payroll" (never "Salaries: ...") and NEVER followed
  //    anywhere later in the head clause by engineering, department, team, staff, employee, or other workforce/payroll nouns.
  new RegExp(
    `\\bpayroll(?:\\s+tax)?\\s+(?:software|saas|platforms?|tools?|hosting|portals?|systems?|services?|outsourc(?:ing|ed)|agenc(?:y|ies)|consult(?:ing|ants?)|advisory|compliance|audit|support|maintenance|training)\\b(?!.*\\b${TRAILING_WORKFORCE_OR_PAYROLL_NOUN_SOURCE}\\b)`,
    'i'
  ),

  // 3a. Explicitly outsourced / third-party / external vendor-prefixed payroll/salary phrases
  //     ONLY when paired with an explicit commercial service, fee, processing, software, provider,
  //     subscription, or administration term (AUDIT-4B: bare "Outsourced Salaries", "Outsourced Wages",
  //     "External Payroll", and "Third-Party Payroll" remain protected as payroll-like names).
  new RegExp(
    `\\b(?:outsourced|third[- ]party|external)\\s+(?:payroll|salar(?:y|ies)|wages?)(?:\\s+(?:tax|benchmarking|admin(?:istration)?|management|bank|software|saas|cloud|platform|system|portal|hosting|service|processing|compliance|audit|support|maintenance|training|advisory|consulting))*\\s+(?:services?|processing|fees?|charges?|subscriptions?|software|saas|platforms?|tools?|hosting|portals?|systems?|bureaus?|vendors?|providers?|admin(?:istration)?|management|filing|support|maintenance|licen[cs](?:e|es|ing))\\b(?!.*\\b${TRAILING_WORKFORCE_OR_PAYROLL_NOUN_SOURCE}\\b)`,
    'i'
  ),

  // 3b. Cloud/SaaS prefix ONLY when paired with "payroll" + an explicit vendor/software/service/fee/hosting term
  //     and NOT followed anywhere later in the head clause by workforce/department/payroll nouns.
  new RegExp(
    `\\b(?:saas|cloud)\\s+payroll\\s+(?:software|subscriptions?|platforms?|hosting|services?|fees?|charges?|processing|tools?|systems?|portals?|vendors?|providers?)\\b(?!.*\\b${TRAILING_WORKFORCE_OR_PAYROLL_NOUN_SOURCE}\\b)`,
    'i'
  ),

  // 4. Reversed prepositional vendor/fee phrases ("Fees for Payroll", "Bank Charges on Salaries",
  //    "Subscription for Payroll") — strictly prepositions (for/of/on), NEVER colon/slash/dash,
  //    and NEVER followed anywhere later in the head clause by workforce, compensation, or payroll nouns
  //    (e.g. "Processing Services for Payroll Staff" stays protected).
  new RegExp(
    `\\b(?:software\\s+subscriptions?|saas\\s+(?:subscriptions?|fees?|charges?)|subscriptions?|processing(?:\\s+(?:fees?|charges?|services?))?|outsourcing(?:\\s+(?:fees?|charges?|services?))?|bureaus?|vendors?|providers?|surveys?|bank\\s+charges?|service\\s+(?:fees?|charges?)|hosting\\s+(?:fees?|charges?)|advisory\\s+(?:fees?|charges?)|consulting\\s+(?:fees?|charges?)|fees?|charges?)\\s+(?:for|of|on)\\s+(?:payroll|salar(?:y|ies)|wages?)\\b(?!.*\\b${TRAILING_WORKFORCE_OR_PAYROLL_NOUN_SOURCE}\\b)`,
    'i'
  ),

  // 5. Explicit Compensation Survey fee/expense phrases (e.g. "Compensation Survey Fees - Salaries",
  //    "Executive Compensation Survey Expense") — never bare "Payroll Support Compensation".
  COMPENSATION_SURVEY_VENDOR_PATTERN,
];

export interface PayrollExpenseProtectionResult {
  protected: boolean;
  source?: 'COMPANY_SETTING' | 'POSTED_PAYROLL_HISTORY' | 'AUTO_DISCOVERY_CANDIDATE';
  reason?: string;
}

export interface PayrollExpenseProtectionContext {
  configuredPayrollExpenseLedgerId: string | null;
  configuredPayrollPayableLedgerId: string | null;
  postedPayrollExpenseLedgerIds: Set<string>;
}

/**
 * Returns true if the expense ledger name clearly describes a legitimate third-party
 * vendor, software, fee, or advisory operating expense rather than employee salary/wages cost.
 *
 * AUDIT-4 hardening:
 * - Evaluates the primary head clause (before top-level clause delimiters like ` - `, `:`, `/`, `(`)
 *   so compensation-headed names ("Salaries - Payroll Processing", "Staff Salaries (Payroll Support)",
 *   "Overtime - Payroll Processing", "Bonuses (Payroll Support)") always stay protected.
 * - Allows workforce/org-unit pre-modifiers ("Staff Payroll Processing Fees",
 *   "Employee Payroll Software Subscription", "Contractor Payroll Processing Fees",
 *   "Executive Salary Survey Expense") and cost-center suffixes ("Payroll Outsourcing Fees - Group",
 *   "Payroll Software Subscription - Engineering Department") ONLY when paired with an explicit
 *   commercial vendor fee/subscription/software/survey head term and never when a workforce or
 *   compensation noun is the head of the phrase ("Payroll Software Engineers",
 *   "Payroll Processing Clerks", "Payroll Compliance Bonuses", "Processing Services for Payroll Staff").
 */
export function isPayrollVendorServiceExpenseName(ledgerName: string | null | undefined): boolean {
  if (!ledgerName) return false;
  const normalized = ledgerName.trim();
  if (!normalized) return false;

  const delimiterMatch = CLAUSE_DELIMITER_REGEX.exec(normalized);
  const headClause = delimiterMatch ? normalized.slice(0, delimiterMatch.index).trim() : normalized;
  const tailClause = delimiterMatch
    ? normalized.slice(delimiterMatch.index + delimiterMatch[0].length).trim()
    : '';

  if (!headClause) return false;

  // Extra compensation nouns (overtime, bonuses, allowances, stipends, remuneration)
  // in the head clause always stay protected.
  if (DIRECT_EXTRA_COMPENSATION_REGEX.test(headClause)) {
    return false;
  }

  // "Compensation" is only permitted when part of an explicit Compensation Survey fee/expense head.
  if (
    COMPENSATION_WORD_REGEX.test(headClause) &&
    !COMPENSATION_SURVEY_VENDOR_PATTERN.test(headClause)
  ) {
    return false;
  }

  // Prefix protection: salary/wage head followed later by a payroll clause
  // (e.g. "Salaries - Payroll Processing", "Wages - Payroll Processing",
  // "Wages - Processing for Payroll", "Salaries-Payroll Processing") stays protected.
  if (SALARY_OR_WAGE_BEFORE_PAYROLL_REGEX.test(normalized)) {
    return false;
  }

  // A head clause mentioning salary/wages without an explicit vendor head term
  // (e.g. "Staff Salaries", "Department Salaries", "Salaries") always stays protected.
  if (
    DIRECT_SALARY_OR_WAGE_HEAD_REGEX.test(headClause) &&
    !VENDOR_SERVICE_HEAD_TERM_REGEX.test(headClause)
  ) {
    return false;
  }

  // Head clause MUST match an explicit third-party vendor/service/fee/survey pattern
  // (all of which enforce full-tail negative lookahead against trailing workforce/compensation/payroll nouns).
  const headMatchesVendorPattern = PAYROLL_VENDOR_SERVICE_EXCLUSION_PATTERNS.some((pattern) =>
    pattern.test(headClause)
  );
  if (!headMatchesVendorPattern) {
    return false;
  }

  const headHasExplicitCommercialTerm = EXPLICIT_COMMERCIAL_VENDOR_TERM_REGEX.test(headClause);

  // If a workforce/role/org-unit modifier appears before the vendor phrase in the head clause
  // (e.g. "Staff Payroll Processing Fees", "Employee Payroll Software Subscription",
  // "Contractor Payroll Processing Fees", "Executive Salary Survey Expense"), require an explicit
  // commercial vendor head term (fee/charge/subscription/software/survey/hosting/license/bureau)
  // so ambiguous names like "Staff Payroll Support" or "Engineering Payroll Compliance" stay protected.
  if (WORKFORCE_ROLE_OR_UNIT_NOUN_REGEX.test(headClause) && !headHasExplicitCommercialTerm) {
    return false;
  }

  // Validate any delimited tail clause (e.g. cost-center / vendor qualifier):
  if (tailClause) {
    if (DIRECT_WAGE_OR_EXTRA_COMP_TAIL_REGEX.test(tailClause)) {
      return false;
    }

    const tailHasWorkforceNoun = WORKFORCE_ROLE_OR_UNIT_NOUN_REGEX.test(tailClause);

    // "Salary/Salaries" in a tail clause (e.g. "Compensation Survey Fees - Salaries") is only
    // permitted when the head clause is explicitly a survey fee/expense AND the tail has no
    // workforce qualifier; phrases like "Payroll Processing Fees - Staff Salaries" and
    // "Compensation Survey Fees - Staff Salaries" stay protected (AUDIT-4A).
    if (DIRECT_SALARY_OR_WAGE_HEAD_REGEX.test(tailClause)) {
      const isSurveyFeeHead =
        SURVEY_EXPENSE_HEAD_REGEX.test(headClause) &&
        /\b(?:fees?|charges?|expenses?|costs?|subscriptions?)\b/i.test(headClause);
      if (!isSurveyFeeHead || tailHasWorkforceNoun) {
        return false;
      }
    }

    // Cost-center / org-unit tail qualifiers (e.g. "- Group", "- Engineering Department")
    // require an explicit commercial vendor term in the head clause so ambiguous names like
    // "Payroll Processing - Staff" stay protected.
    if (tailHasWorkforceNoun && !headHasExplicitCommercialTerm) {
      return false;
    }
  }

  return true;
}

/**
 * Shared auto-discovery matcher used identically by PayrollService.resolveAccountMappings(),
 * CoaService.assertPaymentClassificationGuardrails(), and PaymentVoucherService.
 *
 * Uses substring matching (no word-boundary blind spots for `StaffSalaries`, `PayrollExpenses`,
 * `MonthlyWages`, `DirectWages`, and singular `Daily Wage` / `Staff Wage` / `Direct Wage`)
 * while excluding legitimate vendor service/software expenses.
 */
export function matchesPayrollExpenseAutoDiscoveryName(
  ledgerName: string | null | undefined
): boolean {
  if (!ledgerName) return false;
  if (isPayrollVendorServiceExpenseName(ledgerName)) return false;
  return PAYROLL_CORE_SUBSTRING_REGEX.test(ledgerName);
}

/**
 * Shared auto-discovery lookup for `PayrollService.resolveAccountMappings()` when neither
 * per-run override nor `CompanySetting.PAYROLL_EXPENSE_LEDGER_ID` is set.
 *
 * Never auto-selects:
 * - Ledgers already classified for Payment Vouchers (e.g. `OPERATING_EXPENSE`)
 * - Legitimate vendor/software/service expense ledgers (e.g. `Payroll Software Subscription`)
 */
export async function findAutoDiscoveredPayrollExpenseLedger(
  companyId: string,
  txClient: any = prisma
): Promise<{
  id: string;
  name: string;
  companyId: string;
  isActive: boolean;
  paymentClassification?: PaymentLedgerClassification | null;
  group?: { rootType?: AccountRootType } | null;
} | null> {
  const baseWhere = {
    companyId,
    isActive: true,
    group: { rootType: 'EXPENSE' },
    OR: [
      { name: { contains: 'Salaries', mode: 'insensitive' } },
      { name: { contains: 'Salary', mode: 'insensitive' } },
      { name: { contains: 'Payroll', mode: 'insensitive' } },
      { name: { contains: 'Wages', mode: 'insensitive' } },
      { name: { contains: 'Wage', mode: 'insensitive' } },
    ],
  };

  if (typeof txClient.accountLedger?.findMany === 'function') {
    const candidates = await txClient.accountLedger.findMany({
      where: baseWhere,
      include: { group: { select: { rootType: true } } },
      orderBy: [{ code: 'asc' }, { name: 'asc' }],
    });
    if (Array.isArray(candidates) && candidates.length > 0) {
      const match = candidates.find(
        (c: any) =>
          !c.paymentClassification &&
          matchesPayrollExpenseAutoDiscoveryName(c.name)
      );
      if (match) return match;
      return null;
    }
  }

  // Fallback for legacy mocked test doubles that only stub `accountLedger.findFirst`
  if (typeof txClient.accountLedger?.findFirst === 'function') {
    const candidate = await txClient.accountLedger.findFirst({
      where: baseWhere,
      include: { group: { select: { rootType: true } } },
    });
    if (
      candidate &&
      !candidate.paymentClassification &&
      matchesPayrollExpenseAutoDiscoveryName(candidate.name)
    ) {
      return candidate;
    }
  }

  return null;
}

/**
 * Returns the set of all `AccountLedger.id` values previously debited (`debit > 0`) in any
 * posted or reversed Payroll journal entry (identified by `Payslip.journalEntryId` or
 * `JournalEntry.idempotencyKey` starting with `PAYROLL-`).
 *
 * This authoritatively protects custom-named ledgers used via per-run
 * `accountOverrides.payrollExpenseLedgerId` as well as historical payroll runs.
 */
export async function getPostedPayrollExpenseLedgerIds(
  companyId: string,
  txClient: any = prisma
): Promise<Set<string>> {
  const ledgerIds = new Set<string>();

  let payslipJournalIds: string[] = [];
  if (typeof txClient.payslip?.findMany === 'function') {
    const payslips = await txClient.payslip.findMany({
      where: {
        companyId,
        journalEntryId: { not: null },
      },
      select: { journalEntryId: true },
      distinct: ['journalEntryId'],
    });
    payslipJournalIds = (payslips || [])
      .map((p: any) => p?.journalEntryId)
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
  }

  if (typeof txClient.journalLine?.findMany === 'function') {
    const journalOr: any[] = [
      { idempotencyKey: { startsWith: 'PAYROLL-' } },
      { payslips: { some: { companyId } } },
    ];
    if (payslipJournalIds.length > 0) {
      journalOr.push({ id: { in: payslipJournalIds } });
    }

    const lines = await txClient.journalLine.findMany({
      where: {
        companyId,
        debit: { gt: 0 },
        journal: {
          companyId,
          status: { in: ['POSTED', 'REVERSED'] },
          OR: journalOr,
        },
      },
      select: { ledgerId: true },
      distinct: ['ledgerId'],
    });

    for (const line of lines || []) {
      if (typeof line?.ledgerId === 'string' && line.ledgerId.length > 0) {
        ledgerIds.add(line.ledgerId);
      }
    }
  }

  return ledgerIds;
}

/**
 * Single-ledger check for whether a specific ledger was previously debited by a posted
 * Payroll journal entry (via `Payslip.journalEntryId` or `PAYROLL-*` idempotencyKey).
 */
export async function isLedgerUsedInPostedPayroll(
  companyId: string,
  ledgerId: string,
  txClient: any = prisma
): Promise<boolean> {
  if (!ledgerId) return false;

  let payslipJournalIds: string[] = [];
  if (typeof txClient.payslip?.findMany === 'function') {
    const payslips = await txClient.payslip.findMany({
      where: {
        companyId,
        journalEntryId: { not: null },
      },
      select: { journalEntryId: true },
      distinct: ['journalEntryId'],
    });
    payslipJournalIds = (payslips || [])
      .map((p: any) => p?.journalEntryId)
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
  }

  const journalOr: any[] = [
    { idempotencyKey: { startsWith: 'PAYROLL-' } },
    { payslips: { some: { companyId } } },
  ];
  if (payslipJournalIds.length > 0) {
    journalOr.push({ id: { in: payslipJournalIds } });
  }

  const where = {
    companyId,
    ledgerId,
    debit: { gt: 0 },
    journal: {
      companyId,
      status: { in: ['POSTED', 'REVERSED'] },
      OR: journalOr,
    },
  };

  if (typeof txClient.journalLine?.findFirst === 'function') {
    const found = await txClient.journalLine.findFirst({
      where,
      select: { id: true, ledgerId: true },
    });
    return Boolean(found);
  }

  if (typeof txClient.journalLine?.findMany === 'function') {
    const lines = await txClient.journalLine.findMany({
      where,
      select: { ledgerId: true },
      take: 1,
    });
    return Array.isArray(lines) && lines.length > 0;
  }

  return false;
}

/**
 * Loads tenant-scoped authoritative payroll ledger protection context (settings + posted
 * payroll journal debit history) for batch evaluation in PaymentVoucherService.
 */
export async function loadPayrollExpenseProtectionContext(
  companyId: string,
  txClient: any = prisma
): Promise<PayrollExpenseProtectionContext> {
  const [settings, postedPayrollExpenseLedgerIds] = await Promise.all([
    typeof txClient.companySetting?.findMany === 'function'
      ? txClient.companySetting.findMany({
          where: {
            companyId,
            key: { in: ['PAYROLL_PAYABLE_LEDGER_ID', 'PAYROLL_EXPENSE_LEDGER_ID'] },
          },
          select: { key: true, value: true },
        })
      : Promise.resolve([]),
    getPostedPayrollExpenseLedgerIds(companyId, txClient),
  ]);

  let configuredPayrollPayableLedgerId: string | null = null;
  let configuredPayrollExpenseLedgerId: string | null = null;

  for (const s of settings || []) {
    if (s.key === 'PAYROLL_PAYABLE_LEDGER_ID' && s.value) {
      configuredPayrollPayableLedgerId = String(s.value).trim();
    } else if (s.key === 'PAYROLL_EXPENSE_LEDGER_ID' && s.value) {
      configuredPayrollExpenseLedgerId = String(s.value).trim();
    }
  }

  return {
    configuredPayrollExpenseLedgerId,
    configuredPayrollPayableLedgerId,
    postedPayrollExpenseLedgerIds,
  };
}

/**
 * Evaluates whether a ledger is a protected Payroll Expense ledger using a loaded context.
 * Used by PaymentVoucherService.evaluateLedgerEligibility().
 */
export function evaluatePayrollExpenseProtectionFromContext(params: {
  ledgerId: string;
  ledgerName: string;
  rootType: AccountRootType | undefined;
  context: PayrollExpenseProtectionContext;
}): PayrollExpenseProtectionResult {
  const { ledgerId, ledgerName, rootType, context } = params;

  if (
    context.configuredPayrollExpenseLedgerId &&
    ledgerId === context.configuredPayrollExpenseLedgerId
  ) {
    return {
      protected: true,
      source: 'COMPANY_SETTING',
      reason: `Ledger "${ledgerName}" is configured as the Payroll Salary Expense ledger (PAYROLL_EXPENSE_LEDGER_ID) and must never be debited directly in a Payment Voucher. Pay the Employee Payable liability ledger instead.`,
    };
  }

  if (context.postedPayrollExpenseLedgerIds.has(ledgerId)) {
    return {
      protected: true,
      source: 'POSTED_PAYROLL_HISTORY',
      reason: `Ledger "${ledgerName}" has been used to record posted Payroll expense journals and cannot be debited via a Payment Voucher. Settle employee salary liabilities through an Employee Payable ledger instead.`,
    };
  }

  if (rootType === 'EXPENSE' && matchesPayrollExpenseAutoDiscoveryName(ledgerName)) {
    return {
      protected: true,
      source: 'AUTO_DISCOVERY_CANDIDATE',
      reason: `Ledger "${ledgerName}" is a Payroll Salary/Wages Expense ledger eligible for Payroll Posting and must never be debited directly in a Payment Voucher. Pay the Employee Payable liability ledger instead.`,
    };
  }

  return { protected: false };
}

/**
 * Evaluates whether a ledger is protected as a Payroll Expense ledger directly against DB/tx.
 * Used by CoaService.assertPaymentClassificationGuardrails().
 */
export async function checkLedgerProtectedAsPayrollExpense(params: {
  companyId: string;
  ledgerId?: string;
  ledgerName: string;
  rootType: AccountRootType;
  txClient?: any;
}): Promise<PayrollExpenseProtectionResult> {
  const { companyId, ledgerId, ledgerName, rootType, txClient = prisma } = params;

  if (ledgerId) {
    if (typeof txClient.companySetting?.findUnique === 'function') {
      const setting = await txClient.companySetting.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: 'PAYROLL_EXPENSE_LEDGER_ID',
          },
        },
        select: { value: true },
      });
      if (setting?.value && String(setting.value).trim() === ledgerId) {
        return {
          protected: true,
          source: 'COMPANY_SETTING',
          reason: `Cannot assign a Payment Voucher classification to the configured Payroll Salary Expense ledger "${ledgerName}".`,
        };
      }
    }

    const usedInPostedPayroll = await isLedgerUsedInPostedPayroll(companyId, ledgerId, txClient);
    if (usedInPostedPayroll) {
      return {
        protected: true,
        source: 'POSTED_PAYROLL_HISTORY',
        reason: `Cannot assign a Payment Voucher classification to ledger "${ledgerName}" because it has been used as a Payroll Expense ledger in posted payroll journals.`,
      };
    }
  }

  if (rootType === 'EXPENSE' && matchesPayrollExpenseAutoDiscoveryName(ledgerName)) {
    return {
      protected: true,
      source: 'AUTO_DISCOVERY_CANDIDATE',
      reason: `Cannot assign a Payment Voucher classification to Payroll Salary/Wages Expense ledger "${ledgerName}". Salary expenses must only be booked via Payroll Posting.`,
    };
  }

  return { protected: false };
}
