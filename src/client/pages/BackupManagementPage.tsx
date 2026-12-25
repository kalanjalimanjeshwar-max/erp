import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  DatabaseBackup,
  Download,
  Upload,
  ShieldCheck,
  Trash2,
  RefreshCw,
  Copy,
  Check,
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  RotateCcw,
  Pin,
  FileArchive,
  SlidersHorizontal,
  LogIn,
  X,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import type {
  AuthUser,
  BackupHistoryItemDto,
  BackupUploadVerificationResponseDto,
  CompanyProfile,
  RestoreExecutionResponseDto,
  RestorePreviewSummaryDto,
} from '../../shared/types.ts';

interface BackupManagementPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  onRestoreSessionReset?: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function truncateSha(sha: string | null): string {
  if (!sha) return '—';
  if (sha.length <= 20) return sha;
  return `${sha.slice(0, 12)}…${sha.slice(-8)}`;
}

export const BackupManagementPage: React.FC<BackupManagementPageProps> = ({
  currentUser,
  companyProfile,
  onRestoreSessionReset,
}) => {
  const [backups, setBackups] = useState<BackupHistoryItemDto[]>([]);
  const [maxUploadBytes, setMaxUploadBytes] = useState<number>(512 * 1024 * 1024);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [copiedShaId, setCopiedShaId] = useState<string | null>(null);

  // Create backup state
  const [createPassphrase, setCreatePassphrase] = useState('');
  const [createConfirmPassphrase, setCreateConfirmPassphrase] = useState('');
  const [createShowPassphrase, setCreateShowPassphrase] = useState(false);
  const [createNotes, setCreateNotes] = useState('');
  const [createPinned, setCreatePinned] = useState(false);
  const [isCreating, setIsCreating] = useState(false);

  // Download tracking (never claims local save completed before browser confirms action)
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [manualDownloadFallback, setManualDownloadFallback] = useState<{
    backupId: string;
    url: string;
    fileName: string;
    sha256: string | null;
    sizeBytes: number | null;
  } | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      downloadAbortRef.current?.abort();
    };
  }, []);

  // Server backup verify modal
  const [verifyTarget, setVerifyTarget] = useState<BackupHistoryItemDto | null>(null);
  const [verifyPassphrase, setVerifyPassphrase] = useState('');
  const [isVerifyingServer, setIsVerifyingServer] = useState(false);

  // Server backup restore modal
  const [serverRestoreTarget, setServerRestoreTarget] = useState<BackupHistoryItemDto | null>(null);
  const [serverRestorePassphrase, setServerRestorePassphrase] = useState('');
  const [serverSafetyPassphrase, setServerSafetyPassphrase] = useState('');
  const [serverRestorePreview, setServerRestorePreview] = useState<RestorePreviewSummaryDto | null>(
    null
  );
  const [serverConfirmCompanyCode, setServerConfirmCompanyCode] = useState('');
  const [serverConfirmChecked, setServerConfirmChecked] = useState(false);
  const [isPreviewingServerRestore, setIsPreviewingServerRestore] = useState(false);
  const [isRestoringServer, setIsRestoringServer] = useState(false);

  // Local upload verification & restore state
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPassphrase, setUploadPassphrase] = useState('');
  const [uploadShowPassphrase, setUploadShowPassphrase] = useState(false);
  const [uploadSafetyPassphrase, setUploadSafetyPassphrase] = useState('');
  const [uploadVerification, setUploadVerification] =
    useState<BackupUploadVerificationResponseDto | null>(null);
  const [uploadConfirmCompanyCode, setUploadConfirmCompanyCode] = useState('');
  const [uploadConfirmChecked, setUploadConfirmChecked] = useState(false);
  const [isVerifyingUpload, setIsVerifyingUpload] = useState(false);
  const [isRestoringUpload, setIsRestoringUpload] = useState(false);
  const [isRestoreExpanded, setIsRestoreExpanded] = useState(false);

  // Delete modal
  const [deleteTarget, setDeleteTarget] = useState<BackupHistoryItemDto | null>(null);
  const [deleteAllowPinned, setDeleteAllowPinned] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Retention prune modal
  const [showPruneModal, setShowPruneModal] = useState(false);
  const [pruneMaxCount, setPruneMaxCount] = useState(14);
  const [pruneMaxAgeDays, setPruneMaxAgeDays] = useState(30);
  const [pruneMinKeepCount, setPruneMinKeepCount] = useState(1);
  const [isPruning, setIsPruning] = useState(false);

  // Post-restore success state
  const [restoreResult, setRestoreResult] = useState<RestoreExecutionResponseDto | null>(null);

  const loadBackups = useCallback(async () => {
    setIsLoading(true);
    setErrorBanner(null);
    try {
      const res = await api.listBackups();
      setBackups(res.backups);
      if (res.maxUploadBytes > 0) {
        setMaxUploadBytes(res.maxUploadBytes);
      }
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Failed to load company backups.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBackups();
  }, [loadBackups]);

  const handleCopySha = async (id: string, sha: string | null) => {
    if (!sha) return;
    try {
      await navigator.clipboard.writeText(sha);
      setCopiedShaId(id);
      window.setTimeout(() => setCopiedShaId((curr) => (curr === id ? null : curr)), 2000);
    } catch {
      setErrorBanner('Clipboard access was denied. You can select and copy the checksum manually.');
    }
  };

  const handleCreateBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    setStatusBanner(null);

    if (createPassphrase.length < 12) {
      setErrorBanner('Backup passphrase must be at least 12 characters long.');
      return;
    }
    if (createPassphrase !== createConfirmPassphrase) {
      setErrorBanner('Backup passphrases do not match.');
      return;
    }

    setIsCreating(true);
    try {
      const res = await api.createBackup({
        passphrase: createPassphrase,
        notes: createNotes.trim() || null,
        pinned: createPinned,
      });
      setCreatePassphrase('');
      setCreateConfirmPassphrase('');
      setCreateNotes('');
      setCreatePinned(false);
      setStatusBanner(
        `Encrypted backup created (${res.backup.fileName || res.backup.backupId}). Store your passphrase securely outside this server.`
      );
      await loadBackups();
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Failed to create encrypted backup.');
    } finally {
      setIsCreating(false);
    }
  };

  const handleCancelDownload = () => {
    if (downloadAbortRef.current) {
      downloadAbortRef.current.abort();
      downloadAbortRef.current = null;
    }
  };

  const handleDownload = async (item: BackupHistoryItemDto) => {
    setErrorBanner(null);
    setStatusBanner(null);
    setManualDownloadFallback(null);
    downloadAbortRef.current?.abort();
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadingId(item.backupId);
    try {
      const initiated = await api.initiateBackupDownload(item.backupId, {
        signal: controller.signal,
      });
      const sizeLabel =
        initiated.sizeBytes !== null ? ` (${formatBytes(initiated.sizeBytes)})` : '';
      const checksumNote = initiated.sha256 ? ` SHA-256: ${initiated.sha256}` : '';
      if (initiated.dispatched) {
        setStatusBanner(
          `Download requested in your browser for "${initiated.fileName}"${sizeLabel}. Confirm in your browser downloads bar that the file is saved locally — your browser streams this file directly to disk without buffering it in page memory, and the server copy remains intact.${checksumNote}`
        );
      } else {
        setManualDownloadFallback({
          backupId: item.backupId,
          url: initiated.fallbackUrl,
          fileName: initiated.fileName,
          sha256: initiated.sha256,
          sizeBytes: initiated.sizeBytes,
        });
        setStatusBanner(
          `Automatic download was blocked by this browser. Use the direct download link below to save "${initiated.fileName}"${sizeLabel} securely.${checksumNote}`
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'DOWNLOAD_CANCELLED') {
        setStatusBanner('Backup download request was cancelled before starting.');
      } else {
        setErrorBanner(err instanceof ApiError ? err.message : 'Failed to download backup archive.');
      }
    } finally {
      if (downloadAbortRef.current === controller) {
        downloadAbortRef.current = null;
      }
      setDownloadingId((curr) => (curr === item.backupId ? null : curr));
    }
  };

  const handleVerifyServerBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyTarget) return;
    setErrorBanner(null);
    setStatusBanner(null);
    setIsVerifyingServer(true);
    try {
      const res = await api.verifyBackup(verifyTarget.backupId, verifyPassphrase);
      setVerifyPassphrase('');
      setVerifyTarget(null);
      setStatusBanner(
        `Backup verified (${res.entryCount} entries, SHA-256 ${truncateSha(res.archiveSha256)}).`
      );
      await loadBackups();
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Backup verification failed.');
    } finally {
      setIsVerifyingServer(false);
    }
  };

  const openServerRestoreModal = (item: BackupHistoryItemDto) => {
    setServerRestoreTarget(item);
    setServerRestorePassphrase('');
    setServerSafetyPassphrase('');
    setServerRestorePreview(null);
    setServerConfirmCompanyCode('');
    setServerConfirmChecked(false);
    setErrorBanner(null);
  };

  const handlePreviewServerRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!serverRestoreTarget) return;
    setErrorBanner(null);
    setIsPreviewingServerRestore(true);
    try {
      const res = await api.previewServerBackupRestore(
        serverRestoreTarget.backupId,
        serverRestorePassphrase
      );
      setServerRestorePreview(res.preview);
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Failed to preview backup restore.');
    } finally {
      setIsPreviewingServerRestore(false);
    }
  };

  const handleExecuteServerRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!serverRestoreTarget || !serverRestorePreview || !serverConfirmChecked) return;
    setErrorBanner(null);
    setIsRestoringServer(true);
    try {
      const res = await api.restoreServerBackup(serverRestoreTarget.backupId, {
        passphrase: serverRestorePassphrase,
        safetyBackupPassphrase: serverSafetyPassphrase.trim() || undefined,
        confirmReplaceExisting: true,
        confirmCompanyCode: serverConfirmCompanyCode.trim().toUpperCase(),
      });
      setServerRestorePassphrase('');
      setServerSafetyPassphrase('');
      setServerRestoreTarget(null);
      setRestoreResult(res);
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Company restore failed.');
    } finally {
      setIsRestoringServer(false);
    }
  };

  const handleSelectUploadFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0] ?? null;
    setUploadVerification(null);
    setUploadConfirmChecked(false);
    setUploadConfirmCompanyCode('');
    setIsRestoreExpanded(false);
    setErrorBanner(null);
    if (!selected) {
      setUploadFile(null);
      return;
    }
    if (!selected.name.toLowerCase().endsWith('.coreerp-backup')) {
      setUploadFile(null);
      setErrorBanner('Please select a valid encrypted CoreERP backup file (.coreerp-backup).');
      return;
    }
    if (selected.size > maxUploadBytes) {
      setUploadFile(null);
      setErrorBanner(
        `Selected file (${formatBytes(selected.size)}) exceeds the maximum upload limit (${formatBytes(maxUploadBytes)}).`
      );
      return;
    }
    setUploadFile(selected);
  };

  const handleVerifyUploadedBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    setStatusBanner(null);
    if (!uploadFile) {
      setErrorBanner('Choose a local .coreerp-backup file first.');
      return;
    }
    if (!uploadPassphrase) {
      setErrorBanner('Enter the backup passphrase to verify the archive.');
      return;
    }
    setIsVerifyingUpload(true);
    try {
      const res = await api.verifyUploadedBackup(uploadFile, uploadPassphrase);
      setUploadVerification(res);
      setIsRestoreExpanded(false);
      setStatusBanner(
        `Uploaded archive "${res.fileName}" passed integrity verification. Review the restore preview below before confirming.`
      );
    } catch (err) {
      setUploadVerification(null);
      setIsRestoreExpanded(false);
      setErrorBanner(err instanceof ApiError ? err.message : 'Uploaded backup verification failed.');
    } finally {
      setIsVerifyingUpload(false);
    }
  };

  const handleRestoreUploadedBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadFile || !uploadVerification || !uploadConfirmChecked) return;
    setErrorBanner(null);
    setIsRestoringUpload(true);
    try {
      const res = await api.restoreUploadedBackup(uploadFile, {
        passphrase: uploadPassphrase,
        safetyBackupPassphrase: uploadSafetyPassphrase.trim() || undefined,
        confirmReplaceExisting: true,
        confirmCompanyCode: uploadConfirmCompanyCode.trim().toUpperCase(),
      });
      setUploadPassphrase('');
      setUploadSafetyPassphrase('');
      setUploadFile(null);
      setUploadVerification(null);
      setRestoreResult(res);
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Restore from uploaded backup failed.');
    } finally {
      setIsRestoringUpload(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setErrorBanner(null);
    setStatusBanner(null);
    setIsDeleting(true);
    try {
      await api.deleteBackup(deleteTarget.backupId, deleteAllowPinned);
      setDeleteTarget(null);
      setDeleteAllowPinned(false);
      setStatusBanner('Backup archive removed from server storage.');
      await loadBackups();
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Failed to delete backup.');
    } finally {
      setIsDeleting(false);
    }
  };

  const handlePruneRetention = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    setStatusBanner(null);
    setIsPruning(true);
    try {
      const res = await api.pruneBackups({
        maxCount: pruneMaxCount,
        maxAgeDays: pruneMaxAgeDays,
        minKeepCount: Math.max(1, pruneMinKeepCount),
      });
      setShowPruneModal(false);
      setStatusBanner(
        `Retention cleanup completed: removed ${res.deletedBackupIds.length} archive(s), freed ${formatBytes(res.freedBytes)}, retained ${res.retainedCount}.`
      );
      await loadBackups();
    } catch (err) {
      setErrorBanner(err instanceof ApiError ? err.message : 'Retention cleanup failed.');
    } finally {
      setIsPruning(false);
    }
  };

  if (restoreResult) {
    return (
      <div className="max-w-2xl mx-auto bg-slate-900 border border-emerald-800/60 rounded-xl p-8 text-center space-y-5">
        <div className="w-14 h-14 bg-emerald-950/80 border border-emerald-800/60 rounded-2xl flex items-center justify-center text-emerald-400 mx-auto">
          <CheckCircle2 className="w-8 h-8" />
        </div>
        <h2 className="text-xl font-bold text-slate-100">Company Restore Completed</h2>
        <p className="text-xs text-slate-300 max-w-md mx-auto leading-relaxed">
          <strong className="text-emerald-400">{restoreResult.companyName}</strong> (
          <code className="text-indigo-300">{restoreResult.companyCode}</code>) has been restored
          atomically. All existing user sessions were invalidated for security.
        </p>
        <div className="bg-slate-950 border border-slate-800 rounded-lg p-4 text-left text-xs text-slate-300 space-y-1.5 font-mono max-w-md mx-auto">
          <div>Rows Restored: {restoreResult.restoredRowCount.toLocaleString()}</div>
          <div>Files Restored: {restoreResult.filesRestoredCount.toLocaleString()} ({formatBytes(restoreResult.filesRestoredBytes)})</div>
          <div>Accounting Check: {restoreResult.accountingVerified ? 'Verified' : 'Failed'}</div>
          {restoreResult.safetyBackupId && (
            <div>Safety Backup ID: {restoreResult.safetyBackupId.slice(0, 8)}…</div>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            if (onRestoreSessionReset) onRestoreSessionReset();
          }}
          className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition cursor-pointer"
        >
          <LogIn className="w-4 h-4" />
          <span>Sign In Again</span>
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <DatabaseBackup className="w-6 h-6 text-indigo-400" />
            Backup &amp; Disaster Recovery
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Create encrypted <code className="text-indigo-300">.coreerp-backup</code> archives,
            download local copies for off-site storage, verify integrity, or restore{' '}
            <strong className="text-slate-200">{companyProfile?.name || 'your company'}</strong>.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowPruneModal(true)}
            className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-400" />
            <span>Retention Policy</span>
          </button>
          <button
            type="button"
            onClick={() => void loadBackups()}
            disabled={isLoading}
            className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorBanner && (
        <div
          role="alert"
          className="bg-red-950/60 border border-red-800/60 rounded-xl p-4 text-xs text-red-200 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span>{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="text-red-300 hover:text-white cursor-pointer"
            aria-label="Dismiss error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {statusBanner && (
        <div
          role="status"
          className="bg-emerald-950/50 border border-emerald-800/60 rounded-xl p-4 text-xs text-emerald-200 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <div className="space-y-2 min-w-0">
              <span className="break-all block">{statusBanner}</span>
              {manualDownloadFallback && (
                <a
                  href={manualDownloadFallback.url}
                  download={manualDownloadFallback.fileName}
                  rel="noopener"
                  onClick={() => {
                    const checksumNote = manualDownloadFallback.sha256
                      ? ` SHA-256: ${manualDownloadFallback.sha256}`
                      : '';
                    setStatusBanner(
                      `Download requested in your browser for "${manualDownloadFallback.fileName}". Confirm in your browser downloads bar that the file is saved locally — the server copy remains intact.${checksumNote}`
                    );
                    setManualDownloadFallback(null);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-[11px] font-semibold transition"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Save {manualDownloadFallback.fileName}</span>
                </a>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setStatusBanner(null);
              setManualDownloadFallback(null);
            }}
            className="text-emerald-300 hover:text-white cursor-pointer"
            aria-label="Dismiss status message"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {downloadingId && (
        <div className="bg-indigo-950/50 border border-indigo-800/60 rounded-xl px-4 py-3 text-xs text-indigo-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-400" />
            <span>Verifying session and preparing direct browser download stream…</span>
          </div>
          <button
            type="button"
            onClick={handleCancelDownload}
            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-md text-[11px] font-semibold cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Top grid: Create Backup + Upload Local Backup */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Create Encrypted Backup */}
        <form
          onSubmit={handleCreateBackup}
          className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4"
        >
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800 text-sm font-semibold text-slate-200">
            <FileArchive className="w-4 h-4 text-indigo-400" />
            Create Encrypted Backup
          </div>
          <p className="text-[11px] text-slate-400 leading-relaxed">
            Exports all company records, uploaded receipts, branding assets, and portable encrypted
            bank details into a single AES-256-GCM archive. Your passphrase is never stored on the server.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="backup-create-passphrase"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Backup Passphrase (min 12 chars)
              </label>
              <div className="relative">
                <input
                  id="backup-create-passphrase"
                  type={createShowPassphrase ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={createPassphrase}
                  onChange={(e) => setCreatePassphrase(e.target.value)}
                  required
                  className="w-full px-3 py-2 pr-9 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setCreateShowPassphrase((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                  aria-label="Toggle passphrase visibility"
                >
                  {createShowPassphrase ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <label
                htmlFor="backup-create-confirm-passphrase"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Confirm Passphrase
              </label>
              <input
                id="backup-create-confirm-passphrase"
                type={createShowPassphrase ? 'text' : 'password'}
                autoComplete="new-password"
                value={createConfirmPassphrase}
                onChange={(e) => setCreateConfirmPassphrase(e.target.value)}
                required
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
          </div>

          <div>
            <label htmlFor="backup-create-notes" className="block text-xs font-medium text-slate-300 mb-1">
              Notes (Optional)
            </label>
            <input
              id="backup-create-notes"
              type="text"
              maxLength={500}
              placeholder="e.g., Month-end close backup"
              value={createNotes}
              onChange={(e) => setCreateNotes(e.target.value)}
              className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={createPinned}
                onChange={(e) => setCreatePinned(e.target.checked)}
                className="h-4 w-4 rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-500"
              />
              <span className="inline-flex items-center gap-1">
                <Pin className="w-3.5 h-3.5 text-amber-400" />
                Pin backup (protect from retention cleanup)
              </span>
            </label>

            <button
              type="submit"
              disabled={isCreating}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition cursor-pointer"
            >
              {isCreating ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <DatabaseBackup className="w-3.5 h-3.5" />}
              <span>{isCreating ? 'Creating Backup...' : 'Create Backup'}</span>
            </button>
          </div>
        </form>

        {/* Upload & Verify Local Backup */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800 text-sm font-semibold text-slate-200">
            <Upload className="w-4 h-4 text-violet-400" />
            Upload &amp; Restore Local Backup
          </div>
          <p className="text-[11px] text-slate-400 leading-relaxed">
            Select an encrypted <code className="text-indigo-300">.coreerp-backup</code> file saved
            on your computer or mobile device (max {formatBytes(maxUploadBytes)}). Files are verified
            in isolated staging before any database change is allowed.
          </p>

          <form onSubmit={handleVerifyUploadedBackup} className="space-y-3">
            <div>
              <label
                htmlFor="backup-upload-file"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Backup Archive File (.coreerp-backup)
              </label>
              <input
                id="backup-upload-file"
                type="file"
                accept=".coreerp-backup,application/octet-stream"
                onChange={handleSelectUploadFile}
                className="block w-full text-xs text-slate-300 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-slate-800 file:text-slate-100 hover:file:bg-slate-700 cursor-pointer"
              />
              {uploadFile && (
                <div className="mt-1.5 text-[11px] text-slate-400">
                  Selected: <span className="text-slate-200 font-medium">{uploadFile.name}</span> ({formatBytes(uploadFile.size)})
                </div>
              )}
            </div>

            <div>
              <label
                htmlFor="backup-upload-passphrase"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Archive Passphrase
              </label>
              <div className="relative">
                <input
                  id="backup-upload-passphrase"
                  type={uploadShowPassphrase ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={uploadPassphrase}
                  onChange={(e) => {
                    setUploadPassphrase(e.target.value);
                    setUploadVerification(null);
                  }}
                  className="w-full px-3 py-2 pr-9 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setUploadShowPassphrase((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                  aria-label="Toggle upload passphrase visibility"
                >
                  {uploadShowPassphrase ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={isVerifyingUpload || !uploadFile || !uploadPassphrase}
              className="w-full sm:w-auto px-4 py-2 bg-violet-600 hover:bg-violet-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-2 transition cursor-pointer"
            >
              {isVerifyingUpload ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
              <span>{isVerifyingUpload ? 'Verifying Archive...' : 'Verify & Preview Backup'}</span>
            </button>
          </form>

          {uploadVerification && (
            <div className="mt-4 p-4 rounded-xl bg-slate-950 border border-emerald-800/50 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                <CheckCircle2 className="w-4 h-4" />
                <span>Archive Verified — Restore Preview</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] text-slate-300">
                <div>
                  <span className="text-slate-400">Company:</span>{' '}
                  {uploadVerification.preview.companyName} ({uploadVerification.preview.companyCode})
                </div>
                <div>
                  <span className="text-slate-400">Backup Date:</span>{' '}
                  {formatDateTime(uploadVerification.preview.createdAt)}
                </div>
                <div>
                  <span className="text-slate-400">Rows / Models:</span>{' '}
                  {uploadVerification.preview.totalRows.toLocaleString()} across{' '}
                  {uploadVerification.preview.modelCount} models
                </div>
                <div>
                  <span className="text-slate-400">Files / Bank Secrets:</span>{' '}
                  {uploadVerification.preview.fileCount} files ({formatBytes(uploadVerification.preview.totalFileBytes)}) /{' '}
                  {uploadVerification.preview.bankSecretCount} encrypted bank secret(s)
                </div>
                <div className="sm:col-span-2 font-mono text-[10px] text-slate-400 break-all">
                  SHA-256: {uploadVerification.archiveSha256}
                </div>
              </div>

              {uploadVerification.preview.warnings.length > 0 && (
                <div className="p-2.5 rounded-lg bg-amber-950/50 border border-amber-800/50 text-[11px] text-amber-200 space-y-1">
                  {uploadVerification.preview.warnings.map((w, i) => (
                    <div key={i}>• {w}</div>
                  ))}
                </div>
              )}

              <div className="pt-2 border-t border-slate-800">
                {!isRestoreExpanded ? (
                  <button
                    type="button"
                    onClick={() => setIsRestoreExpanded(true)}
                    className="w-full sm:w-auto px-3 py-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-2 transition cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Continue to Restore...</span>
                  </button>
                ) : (
                  <form
                    onSubmit={handleRestoreUploadedBackup}
                    className="space-y-3 pt-2"
                  >
                    <div className="flex items-center justify-between pb-1">
                      <span className="text-xs font-semibold text-rose-300">Restore Confirmation Options</span>
                      <button
                        type="button"
                        onClick={() => setIsRestoreExpanded(false)}
                        className="text-[11px] text-slate-400 hover:text-slate-200 underline cursor-pointer"
                      >
                        Collapse
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                      <div>
                        <label
                          htmlFor="upload-confirm-company-code"
                          className="block text-[11px] font-medium text-slate-300 mb-1"
                        >
                          Type Company Code ({uploadVerification.preview.companyCode})
                        </label>
                        <input
                          id="upload-confirm-company-code"
                          type="text"
                          required
                          value={uploadConfirmCompanyCode}
                          onChange={(e) => setUploadConfirmCompanyCode(e.target.value.toUpperCase())}
                          className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-100 uppercase font-mono focus:outline-none focus:ring-2 focus:ring-rose-500"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="upload-safety-passphrase"
                          className="block text-[11px] font-medium text-slate-300 mb-1"
                        >
                          Safety Backup Passphrase (optional)
                        </label>
                        <input
                          id="upload-safety-passphrase"
                          type="password"
                          autoComplete="new-password"
                          placeholder="Defaults to archive passphrase"
                          value={uploadSafetyPassphrase}
                          onChange={(e) => setUploadSafetyPassphrase(e.target.value)}
                          className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                      </div>
                    </div>

                    <label className="flex items-start gap-2 text-[11px] text-rose-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={uploadConfirmChecked}
                        onChange={(e) => setUploadConfirmChecked(e.target.checked)}
                        className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-900 text-rose-600 focus:ring-rose-500"
                      />
                      <span>
                        I understand this replaces current company data after creating a verified
                        pre-restore safety backup and signs out all active users.
                      </span>
                    </label>

                    <button
                      type="submit"
                      disabled={
                        isRestoringUpload ||
                        !uploadConfirmChecked ||
                        uploadConfirmCompanyCode.trim().toUpperCase() !==
                          uploadVerification.preview.companyCode.toUpperCase()
                      }
                      className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition cursor-pointer"
                    >
                      {isRestoringUpload ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <RotateCcw className="w-3.5 h-3.5" />
                      )}
                      <span>{isRestoringUpload ? 'Restoring Company...' : 'Restore from Local Backup'}</span>
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Backup History */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-200">Backup History</h3>
            <p className="text-[11px] text-slate-400">
              {backups.length} backup record(s) stored for this company. Downloads preserve the
              original encrypted archive on the server.
            </p>
          </div>
        </div>

        {isLoading ? (
          <div className="p-8 text-center text-xs text-slate-400">Loading backup history...</div>
        ) : backups.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">
            No backups have been created yet. Create your first encrypted backup above.
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-950/60 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-3 px-4 font-semibold">Archive &amp; Trigger</th>
                    <th className="py-3 px-4 font-semibold">Created</th>
                    <th className="py-3 px-4 font-semibold">Size / Contents</th>
                    <th className="py-3 px-4 font-semibold">SHA-256 Checksum</th>
                    <th className="py-3 px-4 font-semibold">Verification</th>
                    <th className="py-3 px-4 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {backups.map((item) => {
                    const canDownload = item.status === 'COMPLETED' && item.existsOnDisk !== false;
                    return (
                      <tr key={item.backupId} className="hover:bg-slate-800/30 transition">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-200 flex items-center gap-1.5">
                            <span className="truncate max-w-[220px]" title={item.fileName || item.backupId}>
                              {item.fileName || item.backupId}
                            </span>
                            {item.pinned && (
                              <span title="Pinned">
                                <Pin className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {item.triggerType}
                            {item.notes ? ` • ${item.notes}` : ''}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-slate-300 whitespace-nowrap">
                          {formatDateTime(item.createdAt)}
                        </td>
                        <td className="py-3 px-4 text-slate-300 whitespace-nowrap">
                          <div>{formatBytes(item.archiveSizeBytes)}</div>
                          <div className="text-[11px] text-slate-400">
                            {item.totalRows.toLocaleString()} rows • {item.fileCount} files
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          {item.archiveSha256 ? (
                            <div className="inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-300">
                              <span title={item.archiveSha256}>{truncateSha(item.archiveSha256)}</span>
                              <button
                                type="button"
                                onClick={() => void handleCopySha(item.backupId, item.archiveSha256)}
                                className="p-1 text-slate-400 hover:text-indigo-300 rounded cursor-pointer"
                                aria-label={`Copy SHA-256 checksum for ${item.fileName || item.backupId}`}
                              >
                                {copiedShaId === item.backupId ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </div>
                          ) : (
                            <span className="text-slate-500">—</span>
                          )}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          {item.existsOnDisk === false ? (
                            <span className="text-amber-300 text-[11px]">Missing on disk</span>
                          ) : item.lastVerifiedAt ? (
                            <div className="text-emerald-300 text-[11px]">
                              <div>Verified</div>
                              <div className="text-[10px] text-slate-400">
                                {formatDateTime(item.lastVerifiedAt)}
                              </div>
                            </div>
                          ) : (
                            <span className="text-slate-400 text-[11px]">Not verified</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={!canDownload || downloadingId === item.backupId}
                              onClick={() => void handleDownload(item)}
                              className="px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-md text-[11px] font-semibold inline-flex items-center gap-1 transition cursor-pointer"
                              aria-label={`Download ${item.fileName || item.backupId}`}
                            >
                              {downloadingId === item.backupId ? (
                                <RefreshCw className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3" />
                              )}
                              <span>Download</span>
                            </button>
                            <button
                              type="button"
                              disabled={!canDownload}
                              onClick={() => {
                                setVerifyTarget(item);
                                setVerifyPassphrase('');
                              }}
                              className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 rounded-md text-[11px] font-medium inline-flex items-center gap-1 transition cursor-pointer"
                            >
                              <ShieldCheck className="w-3 h-3 text-emerald-400" />
                              <span>Verify</span>
                            </button>
                            <button
                              type="button"
                              disabled={!canDownload}
                              onClick={() => openServerRestoreModal(item)}
                              className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 rounded-md text-[11px] font-medium inline-flex items-center gap-1 transition cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3 text-violet-400" />
                              <span>Restore</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteTarget(item);
                                setDeleteAllowPinned(false);
                              }}
                              className="p-1.5 bg-slate-800 hover:bg-rose-900/60 text-slate-300 hover:text-rose-200 rounded-md transition cursor-pointer"
                              aria-label={`Delete ${item.fileName || item.backupId}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="md:hidden divide-y divide-slate-800">
              {backups.map((item) => {
                const canDownload = item.status === 'COMPLETED' && item.existsOnDisk !== false;
                return (
                  <div key={item.backupId} className="p-4 space-y-3 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-100 break-all">
                          {item.fileName || item.backupId}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          {formatDateTime(item.createdAt)} • {formatBytes(item.archiveSizeBytes)} •{' '}
                          {item.triggerType}
                        </div>
                      </div>
                      {item.pinned && <Pin className="w-4 h-4 text-amber-400 shrink-0" />}
                    </div>

                    {item.archiveSha256 && (
                      <div className="flex items-center justify-between gap-2 bg-slate-950 px-2.5 py-1.5 rounded-lg border border-slate-800">
                        <span className="font-mono text-[10px] text-slate-300 truncate">
                          {item.archiveSha256}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopySha(item.backupId, item.archiveSha256)}
                          className="text-indigo-400 shrink-0 cursor-pointer"
                          aria-label="Copy SHA-256 checksum"
                        >
                          {copiedShaId === item.backupId ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    )}

                    <div className="text-[11px] text-slate-400">
                      Status:{' '}
                      {item.existsOnDisk === false
                        ? 'Missing on disk'
                        : item.lastVerifiedAt
                          ? `Verified (${formatDateTime(item.lastVerifiedAt)})`
                          : 'Not yet verified'}
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={!canDownload || downloadingId === item.backupId}
                        onClick={() => void handleDownload(item)}
                        className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-[11px] font-semibold inline-flex items-center justify-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Download</span>
                      </button>
                      <button
                        type="button"
                        disabled={!canDownload}
                        onClick={() => {
                          setVerifyTarget(item);
                          setVerifyPassphrase('');
                        }}
                        className="px-3 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 rounded-lg text-[11px] font-medium inline-flex items-center justify-center gap-1.5"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Verify</span>
                      </button>
                      <button
                        type="button"
                        disabled={!canDownload}
                        onClick={() => openServerRestoreModal(item)}
                        className="px-3 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 rounded-lg text-[11px] font-medium inline-flex items-center justify-center gap-1.5"
                      >
                        <RotateCcw className="w-3.5 h-3.5 text-violet-400" />
                        <span>Restore</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteTarget(item);
                          setDeleteAllowPinned(false);
                        }}
                        className="px-3 py-2 bg-slate-800 hover:bg-rose-900/60 text-rose-200 rounded-lg text-[11px] font-medium inline-flex items-center justify-center gap-1.5"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Verify Server Backup Modal */}
      {verifyTarget && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form
            onSubmit={handleVerifyServerBackup}
            className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100">Verify Backup Integrity</h3>
              <button
                type="button"
                onClick={() => setVerifyTarget(null)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[11px] text-slate-400 break-all">
              {verifyTarget.fileName || verifyTarget.backupId}
            </p>
            <div>
              <label htmlFor="verify-modal-pass" className="block text-xs text-slate-300 mb-1">
                Backup Passphrase
              </label>
              <input
                id="verify-modal-pass"
                type="password"
                required
                autoFocus
                value={verifyPassphrase}
                onChange={(e) => setVerifyPassphrase(e.target.value)}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setVerifyTarget(null)}
                className="px-3.5 py-2 bg-slate-800 text-slate-200 rounded-lg text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isVerifyingServer}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                {isVerifyingServer ? 'Verifying...' : 'Verify Archive'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Server Restore Modal */}
      {serverRestoreTarget && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-slate-900 border border-slate-700 rounded-xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100">Restore Company from Backup</h3>
              <button
                type="button"
                onClick={() => {
                  setServerRestoreTarget(null);
                  setServerRestorePassphrase('');
                  setServerSafetyPassphrase('');
                }}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!serverRestorePreview ? (
              <form onSubmit={handlePreviewServerRestore} className="space-y-4">
                <p className="text-[11px] text-slate-400 break-all">
                  Enter the passphrase for{' '}
                  <strong className="text-slate-200">
                    {serverRestoreTarget.fileName || serverRestoreTarget.backupId}
                  </strong>{' '}
                  to validate integrity and load a restore preview.
                </p>
                <input
                  type="password"
                  required
                  autoFocus
                  placeholder="Backup passphrase"
                  value={serverRestorePassphrase}
                  onChange={(e) => setServerRestorePassphrase(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setServerRestoreTarget(null)}
                    className="px-3.5 py-2 bg-slate-800 text-slate-200 rounded-lg text-xs cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isPreviewingServerRestore}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold cursor-pointer"
                  >
                    {isPreviewingServerRestore ? 'Validating...' : 'Validate & Preview'}
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleExecuteServerRestore} className="space-y-4">
                <div className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-300 space-y-1">
                  <div>
                    <strong>Company:</strong> {serverRestorePreview.companyName} (
                    {serverRestorePreview.companyCode})
                  </div>
                  <div>
                    <strong>Backup Date:</strong> {formatDateTime(serverRestorePreview.createdAt)}
                  </div>
                  <div>
                    <strong>Data:</strong> {serverRestorePreview.totalRows.toLocaleString()} rows •{' '}
                    {serverRestorePreview.fileCount} files (
                    {formatBytes(serverRestorePreview.totalFileBytes)}) •{' '}
                    {serverRestorePreview.bankSecretCount} encrypted bank secret(s)
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-300 mb-1">
                    Type Company Code ({serverRestorePreview.companyCode}) to confirm
                  </label>
                  <input
                    type="text"
                    required
                    value={serverConfirmCompanyCode}
                    onChange={(e) => setServerConfirmCompanyCode(e.target.value.toUpperCase())}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100 font-mono uppercase"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-300 mb-1">
                    Safety Backup Passphrase (optional)
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder="Defaults to archive passphrase"
                    value={serverSafetyPassphrase}
                    onChange={(e) => setServerSafetyPassphrase(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100"
                  />
                </div>
                <label className="flex items-start gap-2 text-[11px] text-rose-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={serverConfirmChecked}
                    onChange={(e) => setServerConfirmChecked(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-950 text-rose-600"
                  />
                  <span>
                    I confirm replacing the existing company data after a verified pre-restore
                    safety backup is created. All users will be signed out.
                  </span>
                </label>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setServerRestoreTarget(null)}
                    className="px-3.5 py-2 bg-slate-800 text-slate-200 rounded-lg text-xs cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={
                      isRestoringServer ||
                      !serverConfirmChecked ||
                      serverConfirmCompanyCode.trim().toUpperCase() !==
                        serverRestorePreview.companyCode.toUpperCase()
                    }
                    className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-xs font-semibold cursor-pointer"
                  >
                    {isRestoringServer ? 'Restoring...' : 'Confirm & Restore Company'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Delete Backup Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-xl p-6 space-y-4">
            <h3 className="text-sm font-bold text-slate-100">Delete Server Backup</h3>
            <p className="text-xs text-slate-300 break-all">
              Delete <strong className="text-slate-100">{deleteTarget.fileName || deleteTarget.backupId}</strong> from server storage? Any copies you downloaded locally remain unaffected.
            </p>
            {deleteTarget.pinned && (
              <label className="flex items-center gap-2 text-xs text-amber-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deleteAllowPinned}
                  onChange={(e) => setDeleteAllowPinned(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-700 bg-slate-950 text-amber-500"
                />
                <span>Allow deleting this pinned backup</span>
              </label>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="px-3.5 py-2 bg-slate-800 text-slate-200 rounded-lg text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting || (deleteTarget.pinned && !deleteAllowPinned)}
                onClick={() => void handleConfirmDelete()}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                {isDeleting ? 'Deleting...' : 'Delete Backup'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Retention Cleanup Modal */}
      {showPruneModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form
            onSubmit={handlePruneRetention}
            className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100">Run Retention Cleanup</h3>
              <button
                type="button"
                onClick={() => setShowPruneModal(false)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[11px] text-slate-400">
              Pinned backups and at least 1 recent completed backup are always preserved.
            </p>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] text-slate-300 mb-1">Max Count</label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={pruneMaxCount}
                  onChange={(e) => setPruneMaxCount(Math.max(1, Number(e.target.value) || 1))}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-300 mb-1">Max Age (days)</label>
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={pruneMaxAgeDays}
                  onChange={(e) => setPruneMaxAgeDays(Math.max(1, Number(e.target.value) || 1))}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-300 mb-1">Min Keep</label>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={pruneMinKeepCount}
                  onChange={(e) => setPruneMinKeepCount(Math.max(1, Number(e.target.value) || 1))}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowPruneModal(false)}
                className="px-3.5 py-2 bg-slate-800 text-slate-200 rounded-lg text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isPruning}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                {isPruning ? 'Cleaning...' : 'Apply Retention'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
