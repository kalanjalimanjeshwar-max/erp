// @vitest-environment happy-dom
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { BackupManagementPage } from '../../src/client/pages/BackupManagementPage.tsx';
import { SetupWizardPage } from '../../src/client/pages/SetupWizardPage.tsx';
import { api } from '../../src/client/services/api.ts';
import type { AuthUser, BackupHistoryItemDto, BackupUploadVerificationResponseDto } from '../../src/shared/types.ts';

const SUPER_ADMIN: AuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: '33333333-3333-4333-8333-333333333333',
  companyId: '11111111-1111-4111-8111-111111111111',
  email: 'super@acme.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const SAMPLE_BACKUP: BackupHistoryItemDto = {
  backupId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  companyId: SUPER_ADMIN.companyId,
  companyCode: 'ACME',
  fileName: 'coreerp_ACME_20261223T020000Z_aaaaaaaa.coreerp-backup',
  archiveSizeBytes: 20480,
  archiveSha256: 'a'.repeat(64),
  createdAt: '2026-12-23T02:00:00.000Z',
  createdByUserId: SUPER_ADMIN.userId,
  triggerType: 'MANUAL',
  status: 'COMPLETED',
  encryptionMode: 'PASSPHRASE',
  schemaVersion: '1.0',
  migrationCount: 27,
  totalRows: 42,
  fileCount: 3,
  totalFileBytes: 4096,
  pinned: false,
  lastVerifiedAt: '2026-12-23T02:05:00.000Z',
  existsOnDisk: true,
};

const SAMPLE_VERIFICATION: BackupUploadVerificationResponseDto = {
  valid: true,
  fileName: 'coreerp_ACME_offsite.coreerp-backup',
  archiveSizeBytes: 20480,
  archiveSha256: 'b'.repeat(64),
  preview: {
    valid: true,
    backupId: SAMPLE_BACKUP.backupId,
    companyId: SUPER_ADMIN.companyId,
    companyCode: 'ACME',
    companyName: 'Acme Corp',
    createdAt: '2026-12-23T02:00:00.000Z',
    archiveSha256: 'b'.repeat(64),
    schemaVersion: '1.0',
    migrationCount: 27,
    modelCount: 45,
    totalRows: 42,
    tableCounts: { Company: 1, User: 1 },
    fileCount: 3,
    totalFileBytes: 4096,
    bankSecretCount: 2,
    activeSuperAdminCount: 1,
    warnings: [],
  },
};

describe('Phase 11D — Browser Backup Management & Fresh-Install Recovery UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:http://localhost/test-backup'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists backups, triggers browser download with honest status message, copies SHA-256, and verifies local backup upload', async () => {
    vi.spyOn(api, 'listBackups').mockResolvedValue({
      backups: [SAMPLE_BACKUP],
      maxUploadBytes: 512 * 1024 * 1024,
    });
    vi.spyOn(api, 'downloadBackup').mockResolvedValue({
      blob: new Blob(['CERPBAK\0fake'], { type: 'application/octet-stream' }),
      fileName: SAMPLE_BACKUP.fileName!,
      sha256: SAMPLE_BACKUP.archiveSha256,
      sizeBytes: 12,
    });
    vi.spyOn(api, 'verifyUploadedBackup').mockResolvedValue(SAMPLE_VERIFICATION);

    render(<BackupManagementPage currentUser={SUPER_ADMIN} />);

    await waitFor(() => {
      expect(screen.getAllByText(SAMPLE_BACKUP.fileName!).length).toBeGreaterThan(0);
    });

    // Click Download -> dispatches browser download and avoids false "saved locally" claim
    const dlButtons = screen.getAllByRole('button', { name: /Download/i });
    fireEvent.click(dlButtons[0]);
    await waitFor(() => {
      expect(api.downloadBackup).toHaveBeenCalledWith(SAMPLE_BACKUP.backupId);
      expect(
        screen.getByText(/Confirm in your browser downloads bar that the file is saved locally/i)
      ).toBeTruthy();
    });

    // Copy SHA-256 button works
    const copyBtns = screen.getAllByRole('button', { name: /Copy SHA-256 checksum/i });
    fireEvent.click(copyBtns[0]);
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(SAMPLE_BACKUP.archiveSha256);
    });

    // Upload local backup & preview
    const fileInput = screen.getByLabelText(/Backup Archive File/i) as HTMLInputElement;
    const localFile = new File(['CERPBAK\0bytes'], 'coreerp_ACME_offsite.coreerp-backup', {
      type: 'application/octet-stream',
    });
    fireEvent.change(fileInput, { target: { files: [localFile] } });
    fireEvent.change(screen.getByLabelText(/Archive Passphrase/i), {
      target: { value: 'Strong-Pass-2026!' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify & Preview Backup/i }));

    await waitFor(() => {
      expect(api.verifyUploadedBackup).toHaveBeenCalledWith(localFile, 'Strong-Pass-2026!');
      expect(screen.getByText(/Archive Verified — Restore Preview/i)).toBeTruthy();
      expect(screen.getByText(/2 encrypted bank secret/i)).toBeTruthy();
    });
  });

  it('shows Recover from Backup only on fresh installation and completes verify -> confirm -> restore -> sign-in flow', async () => {
    vi.spyOn(api, 'verifyFreshInstallBackup').mockResolvedValue(SAMPLE_VERIFICATION);
    vi.spyOn(api, 'restoreFreshInstallBackup').mockResolvedValue({
      restoreId: '99999999-9999-4999-8999-999999999999',
      mode: 'FRESH_INSTALL',
      companyId: SUPER_ADMIN.companyId,
      companyCode: 'ACME',
      companyName: 'Acme Corp',
      sourceBackupId: SAMPLE_BACKUP.backupId,
      sourceArchiveSha256: 'b'.repeat(64),
      safetyBackupId: null,
      restoredModelCount: 45,
      restoredRowCount: 42,
      tableCounts: { Company: 1, User: 1 },
      filesRestoredCount: 3,
      filesRestoredBytes: 4096,
      invalidatedUserSessions: 1,
      accountingVerified: true,
      completedAt: '2026-12-23T02:10:00.000Z',
      requiresReauthentication: true,
    });

    const onRecoverySuccess = vi.fn();

    render(
      <SetupWizardPage
        setupStatus={{
          isSetupRequired: true,
          hasCompany: false,
          hasSuperAdmin: false,
          databaseConnected: true,
        }}
        readiness={{ status: 'connected', database: 'PostgreSQL' }}
        onSetupSuccess={vi.fn()}
        onRecoverySuccess={onRecoverySuccess}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Recover from Backup/i }));

    const fileInput = screen.getByLabelText(/Backup Archive/i) as HTMLInputElement;
    const localFile = new File(['CERPBAK\0bytes'], 'coreerp_ACME_offsite.coreerp-backup', {
      type: 'application/octet-stream',
    });
    fireEvent.change(fileInput, { target: { files: [localFile] } });
    fireEvent.change(screen.getByLabelText(/Backup Passphrase/i), {
      target: { value: 'Strong-Pass-2026!' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Verify Backup & Preview Restore/i }));

    await waitFor(() => {
      expect(screen.getByText(/Backup Verified — Ready to Recover/i)).toBeTruthy();
      expect(screen.getAllByText(/Acme Corp/i).length).toBeGreaterThan(0);
    });

    // Confirm checkbox required before restore button enables
    const restoreBtn = screen.getByRole('button', { name: /Restore Company Now/i }) as HTMLButtonElement;
    expect(restoreBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(restoreBtn.disabled).toBe(false);

    fireEvent.click(restoreBtn);
    await waitFor(() => {
      expect(screen.getByText(/Company Recovery Completed!/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Proceed to Sign In/i }));
    expect(onRecoverySuccess).toHaveBeenCalledTimes(1);
  });

  it('hides Recover from Backup when installation already has a company or SuperAdmin', () => {
    render(
      <SetupWizardPage
        setupStatus={{
          isSetupRequired: true,
          hasCompany: true,
          hasSuperAdmin: false,
          databaseConnected: true,
        }}
        readiness={{ status: 'connected', database: 'PostgreSQL' }}
        onSetupSuccess={vi.fn()}
      />
    );

    expect(screen.queryByRole('button', { name: /Recover from Backup/i })).toBeNull();
  });
});
