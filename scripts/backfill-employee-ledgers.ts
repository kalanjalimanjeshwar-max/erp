#!/usr/bin/env tsx
/**
 * Legacy Employee Main Ledger Backfill & Inventory Maintenance CLI (Batch 2)
 *
 * Operational Usage:
 *   Read-only inventory (zero DB writes):
 *     npx tsx scripts/backfill-employee-ledgers.ts --inventory --company-id <UUID>
 *
 *   Dry-run simulation (default mode; zero DB writes):
 *     npx tsx scripts/backfill-employee-ledgers.ts --dry-run --company-id <UUID>
 *
 *   Confirmed live execution (writes ONLY when --confirm AND --company-id are provided):
 *     npx tsx scripts/backfill-employee-ledgers.ts --confirm --company-id <UUID> [--batch-size 50]
 *
 * Safety Invariants:
 * 1. Default mode is read-only (--dry-run).
 * 2. Requires explicit --company-id <UUID> (no accidental all-company writes).
 * 3. Live database mutations strictly require explicit --confirm flag.
 * 4. Idempotent and non-destructive; never modifies historical JournalEntry or JournalLine rows.
 * 5. Disconnects Prisma Client in finally block before exiting.
 * 6. Exits non-zero on invalid arguments or unrecoverable errors.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { prisma } from '../src/server/db/client.js';
import { EmployeeLedgerBackfillService } from '../src/server/accounting/employee-ledger-backfill.service.js';

export interface EmployeeLedgerBackfillCliArgs {
  isInventory: boolean;
  isDryRun: boolean;
  isConfirmed: boolean;
  companyId: string | null;
  batchSize: number;
  error: string | null;
}

export function parseEmployeeLedgerBackfillCliArgs(args: string[]): EmployeeLedgerBackfillCliArgs {
  const isInventory = args.includes('--inventory');
  const isConfirmed = args.includes('--confirm');
  const explicitDryRun = args.includes('--dry-run');

  if (isConfirmed && (isInventory || explicitDryRun)) {
    return {
      isInventory,
      isDryRun: true,
      isConfirmed: false,
      companyId: null,
      batchSize: 50,
      error: 'Cannot combine --confirm with --dry-run or --inventory.',
    };
  }

  const isDryRun = isInventory || explicitDryRun || !isConfirmed;

  let companyId: string | null = null;
  const companyIdx = args.indexOf('--company-id');
  if (companyIdx !== -1 && args[companyIdx + 1] && !args[companyIdx + 1].startsWith('--')) {
    companyId = args[companyIdx + 1].trim() || null;
  }

  if (!companyId) {
    return {
      isInventory,
      isDryRun,
      isConfirmed,
      companyId: null,
      batchSize: 50,
      error: 'Missing required argument: --company-id <UUID>. All-company writes are disabled for safety.',
    };
  }

  let batchSize = 50;
  const batchIdx = args.indexOf('--batch-size');
  if (batchIdx !== -1) {
    const rawBatch = args[batchIdx + 1];
    const parsed = rawBatch ? Number.parseInt(rawBatch, 10) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      return {
        isInventory,
        isDryRun,
        isConfirmed,
        companyId,
        batchSize: 50,
        error: 'Invalid --batch-size value. Must be an integer between 1 and 200.',
      };
    }
    batchSize = parsed;
  }

  return {
    isInventory,
    isDryRun,
    isConfirmed,
    companyId,
    batchSize,
    error: null,
  };
}

function printUsage(): void {
  console.error('\nUsage:');
  console.error('  Inventory (read-only): npx tsx scripts/backfill-employee-ledgers.ts --inventory --company-id <UUID>');
  console.error('  Dry-run (read-only):   npx tsx scripts/backfill-employee-ledgers.ts --dry-run --company-id <UUID>');
  console.error('  Live execution:        npx tsx scripts/backfill-employee-ledgers.ts --confirm --company-id <UUID>');
  console.error('Optional:');
  console.error('  --batch-size <1-200>   Number of employee records per batch (default: 50)\n');
}

/**
 * Cross-platform direct CLI execution check (POSIX + Windows).
 * Resolves relative paths and compares case-insensitively on Windows drive letters/paths,
 * while ensuring normal module imports never trigger main().
 */
export function isDirectCliExecution(
  importMetaUrl: string,
  argv1: string | undefined = process.argv[1],
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!argv1 || typeof argv1 !== 'string' || !argv1.trim()) {
    return false;
  }
  try {
    const pathMod = platform === 'win32' ? path.win32 : path.posix;
    const rawModulePath = fileURLToPath(importMetaUrl, {
      windows: platform === 'win32',
    });
    const modulePath = pathMod.resolve(rawModulePath);
    const entryPath = pathMod.resolve(argv1);
    if (platform === 'win32') {
      return modulePath.toLowerCase() === entryPath.toLowerCase();
    }
    return modulePath === entryPath;
  } catch {
    return false;
  }
}

export async function runEmployeeLedgerBackfillCli(
  argv: string[] = process.argv.slice(2)
): Promise<number> {
  let exitCode = 0;

  try {
    const options = parseEmployeeLedgerBackfillCliArgs(argv);

    console.log('================================================================');
    console.log('  CoreERP — Legacy Employee Main Ledger Backfill Utility');
    console.log('================================================================');

    if (options.error || !options.companyId) {
      console.error(`[ARGUMENT ERROR] ${options.error || 'Missing --company-id <UUID>.'}`);
      printUsage();
      exitCode = 1;
      return exitCode;
    }

    const modeLabel = options.isInventory
      ? 'READ-ONLY INVENTORY (No DB Writes)'
      : options.isDryRun
      ? 'DRY-RUN SIMULATION (No DB Writes)'
      : 'CONFIRMED LIVE EXECUTION';

    console.log(`Company ID:      ${options.companyId}`);
    console.log(`Execution Mode:  ${modeLabel}`);
    console.log(`Batch Size:      ${options.batchSize}`);
    console.log('----------------------------------------------------------------');

    const summary = options.isInventory
      ? await EmployeeLedgerBackfillService.inspectCompanyEmployees({
          companyId: options.companyId,
          batchSize: options.batchSize,
        })
      : await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
          companyId: options.companyId,
          dryRun: options.isDryRun,
          batchSize: options.batchSize,
        });

    console.log('\n================================================================');
    console.log('  Employee Main Ledger Backfill Summary');
    console.log('================================================================');
    console.log(
      `Default Liability Group: ${
        summary.defaultGroupName
          ? `${summary.defaultGroupCode ? `${summary.defaultGroupCode} — ` : ''}${summary.defaultGroupName} (${summary.defaultGroupSource})`
          : `UNRESOLVED (${summary.configurationError || 'None'})`
      }`
    );
    console.log(`Total Employees Scanned:        ${summary.totalScanned}`);
    console.log(`Skipped (Already Linked):       ${summary.skippedAlreadyLinkedCount}`);
    if (summary.dryRun) {
      console.log(`Would Create Main Ledgers:      ${summary.wouldCreateCount}`);
      console.log(`Would Repair One-Sided Links:   ${summary.wouldRepairLinkCount}`);
    } else {
      console.log(`Main Ledgers Created:           ${summary.createdCount}`);
      console.log(`One-Sided Links Repaired:       ${summary.repairedLinkCount}`);
    }
    console.log(`Anomalies Skipped (Review):     ${summary.anomalyCount}`);
    console.log(`Errors Encountered:             ${summary.errorCount}`);
    console.log('================================================================');

    const flagged = summary.items.filter(
      (item) => item.action === 'SKIPPED_ANOMALY' || item.action === 'ERROR'
    );
    if (flagged.length > 0) {
      console.error('\nFlagged Records Requiring Review:');
      for (const item of flagged) {
        console.error(
          `  - [${item.action}] ${item.employeeCode} (${item.fullName}) [${item.anomalyCode || 'UNKNOWN'}]: ${item.reason}`
        );
      }
    }

    if (summary.errorCount > 0) {
      exitCode = 2;
      return exitCode;
    }

    console.log('\n[SUCCESS] Operation completed.');
    return exitCode;
  } catch (error: any) {
    console.error(`\n[FATAL ERROR] ${error?.message || error}`);
    exitCode = 1;
    return exitCode;
  } finally {
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  const code = await runEmployeeLedgerBackfillCli(process.argv.slice(2));
  if (code !== 0) {
    process.exitCode = code;
  }
}

if (isDirectCliExecution(import.meta.url, process.argv[1])) {
  main().catch((err) => {
    console.error('Unhandled fatal error in employee ledger backfill CLI:', err);
    process.exitCode = 1;
  });
}
