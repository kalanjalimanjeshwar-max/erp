import React, { useState } from 'react';
import {
  Building2,
  UserCheck,
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
  ArrowRight,
  RefreshCw,
  Eye,
  EyeOff,
  LogIn,
  Image as ImageIcon,
  DatabaseBackup,
  Upload,
  Copy,
  Check,
} from 'lucide-react';
import { api, ApiError, BrandingUploadPayload } from '../services/api.ts';
import {
  BrandingAssetType,
  CompanyBrandingAssetItem,
  SetupStatusResponse,
  DatabaseReadiness,
  BackupUploadVerificationResponseDto,
  RestoreExecutionResponseDto,
} from '../../shared/types.ts';
import { SUPPORTED_CURRENCIES, COMMON_TIMEZONES } from '../../shared/constants.ts';
import { BrandingAssetCard } from '../components/company/BrandingAssetCard.tsx';

interface SetupWizardProps {
  setupStatus: SetupStatusResponse | null;
  readiness: DatabaseReadiness | null;
  onSetupSuccess: () => void;
  onRecoverySuccess?: () => void;
  onNavigateToLogin?: () => void;
  onNavigateToDbStatus?: () => void;
}

function formatRecoveryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export const SetupWizardPage: React.FC<SetupWizardProps> = ({
  setupStatus,
  readiness,
  onSetupSuccess,
  onRecoverySuccess,
  onNavigateToLogin,
  onNavigateToDbStatus,
}) => {
  const isDbConnected = readiness?.status === 'connected';
  const isAlreadySetup = setupStatus?.isSetupRequired === false;
  const canOfferFreshRecovery =
    !isAlreadySetup &&
    Boolean(setupStatus?.databaseConnected) &&
    setupStatus?.hasCompany === false &&
    setupStatus?.hasSuperAdmin === false;

  const [wizardMode, setWizardMode] = useState<'SETUP' | 'RECOVERY'>('SETUP');

  // Fresh-install recovery state
  const [recoveryFile, setRecoveryFile] = useState<File | null>(null);
  const [recoveryPassphrase, setRecoveryPassphrase] = useState('');
  const [recoveryShowPassphrase, setRecoveryShowPassphrase] = useState(false);
  const [recoveryVerification, setRecoveryVerification] =
    useState<BackupUploadVerificationResponseDto | null>(null);
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const [isVerifyingRecovery, setIsVerifyingRecovery] = useState(false);
  const [isRestoringRecovery, setIsRestoringRecovery] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryResult, setRecoveryResult] = useState<RestoreExecutionResponseDto | null>(null);
  const [copiedRecoverySha, setCopiedRecoverySha] = useState(false);

  const [companyName, setCompanyName] = useState('');
  const [companyCode, setCompanyCode] = useState('');
  const [legalName, setLegalName] = useState('');
  const [taxId, setTaxId] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [timezone, setTimezone] = useState('UTC');
  const [logoUrl, setLogoUrl] = useState('');
  const [stagedLogo, setStagedLogo] = useState<CompanyBrandingAssetItem | null>(null);
  const [stagedSeal, setStagedSeal] = useState<CompanyBrandingAssetItem | null>(null);
  const [stagedSignature, setStagedSignature] = useState<CompanyBrandingAssetItem | null>(null);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [successInfo, setSuccessInfo] = useState<{ companyName: string; adminEmail: string } | null>(null);

  const handleStageAsset = async (
    assetType: BrandingAssetType,
    payload: BrandingUploadPayload
  ) => {
    const previous =
      assetType === 'LOGO'
        ? stagedLogo
        : assetType === 'SEAL'
        ? stagedSeal
        : stagedSignature;

    const uploaded = await api.stageSetupBrandingAsset({
      assetType,
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      dataBase64: payload.dataBase64,
      fallbackPngBase64: payload.fallbackPngBase64,
    });

    if (previous?.id) {
      api.deleteStagedSetupBrandingAsset(previous.id).catch(() => undefined);
    }

    if (assetType === 'LOGO') {
      setStagedLogo(uploaded);
      setLogoUrl(uploaded.url);
    } else if (assetType === 'SEAL') {
      setStagedSeal(uploaded);
    } else {
      setStagedSignature(uploaded);
    }
  };

  const handleRemoveStagedAsset = async (assetType: BrandingAssetType) => {
    const target =
      assetType === 'LOGO'
        ? stagedLogo
        : assetType === 'SEAL'
        ? stagedSeal
        : stagedSignature;

    if (target?.id) {
      await api.deleteStagedSetupBrandingAsset(target.id);
    }
    if (assetType === 'LOGO') {
      setStagedLogo(null);
      if (logoUrl.startsWith('/api/setup/branding/')) {
        setLogoUrl('');
      }
    } else if (assetType === 'SEAL') {
      setStagedSeal(null);
    } else {
      setStagedSignature(null);
    }
  };

  if (isAlreadySetup) {
    return (
      <div className="max-w-2xl mx-auto bg-slate-900 border border-slate-800 rounded-xl p-8 text-center space-y-4">
        <div className="w-14 h-14 bg-emerald-950/80 border border-emerald-800/60 rounded-2xl flex items-center justify-center text-emerald-400 mx-auto">
          <CheckCircle2 className="w-8 h-8" />
        </div>
        <h2 className="text-xl font-bold text-slate-100">Initial Setup Already Completed</h2>
        <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
          The primary company ({setupStatus?.companyInfo?.name}) and Super Admin have already been initialized in the database.
          To maintain security and prevent unauthorized takeover, the bootstrap wizard is locked.
        </p>
        <div className="p-4 bg-slate-950 rounded-lg border border-slate-800 text-xs font-mono text-slate-300 max-w-md mx-auto text-left space-y-1">
          <div><span className="text-slate-400">Company Name:</span> {setupStatus?.companyInfo?.name}</div>
          <div><span className="text-slate-400">Company Code:</span> {setupStatus?.companyInfo?.code}</div>
          <div><span className="text-slate-400">Currency:</span> {setupStatus?.companyInfo?.currency}</div>
          <div><span className="text-slate-400">Timezone:</span> {setupStatus?.companyInfo?.timezone}</div>
        </div>
        {onNavigateToLogin && (
          <div className="pt-2">
            <button
              type="button"
              onClick={onNavigateToLogin}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-md transition cursor-pointer inline-flex items-center gap-2"
            >
              <LogIn className="w-4 h-4" />
              <span>Proceed to Sign In</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setFieldErrors({});

    // Client-side quick checks
    if (!companyName.trim()) {
      setErrorMessage('Company Name is required.');
      return;
    }
    if (!companyCode.trim()) {
      setErrorMessage('Company Code is required.');
      return;
    }
    if (!email.trim() || !fullName.trim()) {
      setErrorMessage('Super Admin Full Name and Email are required.');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMessage('Passwords do not match.');
      return;
    }
    if (password.length < 10) {
      setErrorMessage('Password must be at least 10 characters long.');
      return;
    }

    if (!isDbConnected) {
      setErrorMessage('Cannot initialize company: PostgreSQL database is currently unreachable. Start PostgreSQL first.');
      return;
    }

    setIsSubmitting(true);
    try {
      const response = await api.bootstrapSetup({
        company: {
          name: companyName.trim(),
          code: companyCode.trim().toUpperCase(),
          legalName: legalName.trim() || undefined,
          taxId: taxId.trim() || undefined,
          currency,
          timezone,
          logoUrl: stagedLogo ? undefined : logoUrl.trim() || undefined,
          brandingAssetIds:
            stagedLogo || stagedSeal || stagedSignature
              ? {
                  logoAssetId: stagedLogo?.id,
                  sealAssetId: stagedSeal?.id,
                  signatureAssetId: stagedSignature?.id,
                }
              : undefined,
        },
        superAdmin: {
          fullName: fullName.trim(),
          email: email.trim(),
          password,
          confirmPassword,
        },
      });

      setSuccessInfo({
        companyName: response.company.name,
        adminEmail: response.superAdmin.email,
      });
      onSetupSuccess();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
        if (Array.isArray(err.details)) {
          const map: Record<string, string> = {};
          err.details.forEach((item: { field?: string; message?: string }) => {
            if (item.field && item.message) map[item.field] = item.message;
          });
          setFieldErrors(map);
        }
      } else {
        setErrorMessage('Failed to submit initial setup. Please check connection and try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  if (successInfo) {
    return (
      <div className="max-w-2xl mx-auto bg-slate-900 border border-emerald-800/60 rounded-xl p-8 text-center space-y-4">
        <div className="w-14 h-14 bg-emerald-950/80 border border-emerald-800/60 rounded-2xl flex items-center justify-center text-emerald-400 mx-auto">
          <CheckCircle2 className="w-8 h-8" />
        </div>
        <h2 className="text-xl font-bold text-slate-100">Setup Successfully Initialized!</h2>
        <p className="text-xs text-slate-300 max-w-md mx-auto leading-relaxed">
          Company <strong className="text-emerald-400">{successInfo.companyName}</strong> and Super Admin{' '}
          <strong className="text-indigo-400">{successInfo.adminEmail}</strong> have been transactionally created in PostgreSQL.
        </p>
        <button
          onClick={onSetupSuccess}
          className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-md transition cursor-pointer"
        >
          Proceed to Dashboard
        </button>
      </div>
    );
  }

  const handleRecoveryFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setRecoveryVerification(null);
    setRecoveryConfirmed(false);
    setRecoveryError(null);
    if (!file) {
      setRecoveryFile(null);
      return;
    }
    if (!file.name.toLowerCase().endsWith('.coreerp-backup')) {
      setRecoveryFile(null);
      setRecoveryError('Please select a valid encrypted CoreERP backup archive (.coreerp-backup).');
      return;
    }
    setRecoveryFile(file);
  };

  const handleVerifyRecoveryBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    setRecoveryError(null);
    if (!recoveryFile) {
      setRecoveryError('Select a local .coreerp-backup file first.');
      return;
    }
    if (!recoveryPassphrase) {
      setRecoveryError('Enter the backup passphrase to verify the archive.');
      return;
    }
    setIsVerifyingRecovery(true);
    try {
      const res = await api.verifyFreshInstallBackup(recoveryFile, recoveryPassphrase);
      setRecoveryVerification(res);
    } catch (err) {
      setRecoveryVerification(null);
      setRecoveryError(err instanceof ApiError ? err.message : 'Failed to verify backup archive.');
    } finally {
      setIsVerifyingRecovery(false);
    }
  };

  const handleExecuteRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recoveryFile || !recoveryVerification || !recoveryConfirmed) return;
    setRecoveryError(null);
    setIsRestoringRecovery(true);
    try {
      const res = await api.restoreFreshInstallBackup(recoveryFile, recoveryPassphrase, true);
      setRecoveryPassphrase('');
      setRecoveryFile(null);
      setRecoveryVerification(null);
      setRecoveryResult(res);
    } catch (err) {
      setRecoveryError(err instanceof ApiError ? err.message : 'Fresh-installation recovery failed.');
    } finally {
      setIsRestoringRecovery(false);
    }
  };

  if (recoveryResult) {
    return (
      <div className="max-w-2xl mx-auto bg-slate-900 border border-emerald-800/60 rounded-xl p-8 text-center space-y-4">
        <div className="w-14 h-14 bg-emerald-950/80 border border-emerald-800/60 rounded-2xl flex items-center justify-center text-emerald-400 mx-auto">
          <CheckCircle2 className="w-8 h-8" />
        </div>
        <h2 className="text-xl font-bold text-slate-100">Company Recovery Completed!</h2>
        <p className="text-xs text-slate-300 max-w-md mx-auto leading-relaxed">
          <strong className="text-emerald-400">{recoveryResult.companyName}</strong> (
          <code className="text-indigo-300">{recoveryResult.companyCode}</code>) has been restored
          onto this fresh CoreERP installation. Sign in using your existing Super Admin credentials.
        </p>
        <div className="p-4 bg-slate-950 rounded-lg border border-slate-800 text-xs font-mono text-slate-300 max-w-md mx-auto text-left space-y-1">
          <div>Rows Restored: {recoveryResult.restoredRowCount.toLocaleString()}</div>
          <div>
            Files Restored: {recoveryResult.filesRestoredCount.toLocaleString()} (
            {formatRecoveryBytes(recoveryResult.filesRestoredBytes)})
          </div>
          <div>Accounting Verification: {recoveryResult.accountingVerified ? 'Verified' : 'Failed'}</div>
        </div>
        <button
          type="button"
          onClick={() => {
            if (onRecoverySuccess) {
              onRecoverySuccess();
            } else if (onNavigateToLogin) {
              onNavigateToLogin();
            }
          }}
          className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-md transition cursor-pointer inline-flex items-center gap-2"
        >
          <LogIn className="w-4 h-4" />
          <span>Proceed to Sign In</span>
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <Building2 className="w-6 h-6 text-indigo-400" />
            Enterprise Initial Setup Wizard
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Configure your primary corporate entity and root Super Administrator. No hardcoded default credentials are used.
          </p>
        </div>
        {onNavigateToLogin && (
          <button
            type="button"
            onClick={onNavigateToLogin}
            className="self-start sm:self-auto px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer"
          >
            <LogIn className="w-4 h-4 text-indigo-400" />
            <span>Already Setup? Sign In</span>
          </button>
        )}
      </div>

      {!isDbConnected && (
        <div className="bg-amber-950/60 border border-amber-800/60 rounded-xl p-4 text-xs text-amber-200 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <strong className="font-semibold text-amber-100">PostgreSQL is not reachable:</strong>
            <p className="mt-0.5">
              Setup cannot be saved until PostgreSQL is running. Run <code className="bg-slate-950 px-1.5 py-0.5 rounded text-amber-300">docker compose up -d postgres</code> to start the database container.
            </p>
            {onNavigateToDbStatus && (
              <button
                type="button"
                onClick={onNavigateToDbStatus}
                className="mt-1 inline-flex items-center gap-1.5 text-xs font-semibold text-amber-300 hover:text-amber-100 underline cursor-pointer"
              >
                <span>View Full Database Startup Instructions</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {errorMessage && (
        <div className="bg-red-950/60 border border-red-800/60 rounded-xl p-4 text-xs text-red-200 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
          <div>
            <strong className="font-semibold text-red-100">Setup Validation Error:</strong>
            <p className="mt-0.5">{errorMessage}</p>
          </div>
        </div>
      )}

      {canOfferFreshRecovery && (
        <div className="inline-flex items-center gap-1 bg-slate-900 border border-slate-800 rounded-xl p-1">
          <button
            type="button"
            onClick={() => setWizardMode('SETUP')}
            className={`px-4 py-2 rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition cursor-pointer ${
              wizardMode === 'SETUP'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Building2 className="w-3.5 h-3.5" />
            <span>New Installation Setup</span>
          </button>
          <button
            type="button"
            onClick={() => setWizardMode('RECOVERY')}
            className={`px-4 py-2 rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition cursor-pointer ${
              wizardMode === 'RECOVERY'
                ? 'bg-violet-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <DatabaseBackup className="w-3.5 h-3.5" />
            <span>Recover from Backup</span>
          </button>
        </div>
      )}

      {wizardMode === 'RECOVERY' && canOfferFreshRecovery ? (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-5">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800 text-sm font-semibold text-slate-200">
            <Upload className="w-4 h-4 text-violet-400" />
            Restore Company from Local Backup
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            Upload a previously downloaded encrypted{' '}
            <code className="text-indigo-300">.coreerp-backup</code> archive to restore your company,
            accounting history, payroll records, documents, and encrypted bank details onto this fresh
            installation.
          </p>

          {recoveryError && (
            <div
              role="alert"
              className="bg-red-950/60 border border-red-800/60 rounded-xl p-4 text-xs text-red-200 flex items-start gap-3"
            >
              <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
              <span>{recoveryError}</span>
            </div>
          )}

          <form onSubmit={handleVerifyRecoveryBackup} className="space-y-4">
            <div>
              <label
                htmlFor="fresh-recovery-file"
                className="block text-xs font-medium text-slate-300 mb-1.5"
              >
                Backup Archive (.coreerp-backup)
              </label>
              <input
                id="fresh-recovery-file"
                type="file"
                accept=".coreerp-backup,application/octet-stream"
                onChange={handleRecoveryFileSelect}
                className="block w-full text-xs text-slate-300 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-slate-800 file:text-slate-100 hover:file:bg-slate-700 cursor-pointer"
              />
              {recoveryFile && (
                <div className="mt-1.5 text-[11px] text-slate-400">
                  Selected: <span className="text-slate-200 font-medium">{recoveryFile.name}</span> (
                  {formatRecoveryBytes(recoveryFile.size)})
                </div>
              )}
            </div>

            <div>
              <label
                htmlFor="fresh-recovery-passphrase"
                className="block text-xs font-medium text-slate-300 mb-1.5"
              >
                Backup Passphrase
              </label>
              <div className="relative">
                <input
                  id="fresh-recovery-passphrase"
                  type={recoveryShowPassphrase ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={recoveryPassphrase}
                  onChange={(e) => {
                    setRecoveryPassphrase(e.target.value);
                    setRecoveryVerification(null);
                  }}
                  required
                  className="w-full px-3 py-2 pr-10 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-500"
                />
                <button
                  type="button"
                  onClick={() => setRecoveryShowPassphrase((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                  aria-label="Toggle recovery passphrase visibility"
                >
                  {recoveryShowPassphrase ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={isVerifyingRecovery || !recoveryFile || !recoveryPassphrase}
              className="px-4 py-2.5 bg-violet-600 hover:bg-violet-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition cursor-pointer"
            >
              {isVerifyingRecovery ? (
                <RefreshCw className="w-4 h-4 animate-spin" />
              ) : (
                <ShieldCheck className="w-4 h-4" />
              )}
              <span>
                {isVerifyingRecovery ? 'Verifying Archive...' : 'Verify Backup & Preview Restore'}
              </span>
            </button>
          </form>

          {recoveryVerification && (
            <form
              onSubmit={handleExecuteRecovery}
              className="p-4 rounded-xl bg-slate-950 border border-emerald-800/50 space-y-4"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                <CheckCircle2 className="w-4 h-4" />
                <span>Backup Verified — Ready to Recover</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-300">
                <div>
                  <span className="text-slate-400">Company:</span>{' '}
                  <strong>{recoveryVerification.preview.companyName}</strong> (
                  {recoveryVerification.preview.companyCode})
                </div>
                <div>
                  <span className="text-slate-400">Backup Date:</span>{' '}
                  {new Date(recoveryVerification.preview.createdAt).toLocaleString()}
                </div>
                <div>
                  <span className="text-slate-400">Archive Size:</span>{' '}
                  {formatRecoveryBytes(recoveryVerification.archiveSizeBytes)}
                </div>
                <div>
                  <span className="text-slate-400">Records / Files:</span>{' '}
                  {recoveryVerification.preview.totalRows.toLocaleString()} rows •{' '}
                  {recoveryVerification.preview.fileCount} files
                </div>
                <div>
                  <span className="text-slate-400">Bank Secrets:</span>{' '}
                  {recoveryVerification.preview.bankSecretCount} encrypted
                </div>
                <div>
                  <span className="text-slate-400">Active SuperAdmins:</span>{' '}
                  {recoveryVerification.preview.activeSuperAdminCount}
                </div>
                <div className="sm:col-span-2 flex items-center justify-between gap-2 bg-slate-900 border border-slate-800 rounded-lg px-3 py-2">
                  <span className="font-mono text-[10px] text-slate-300 break-all">
                    SHA-256: {recoveryVerification.archiveSha256}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(recoveryVerification.archiveSha256);
                        setCopiedRecoverySha(true);
                        window.setTimeout(() => setCopiedRecoverySha(false), 2000);
                      } catch {
                        // ignore clipboard failure
                      }
                    }}
                    className="text-indigo-400 shrink-0 cursor-pointer"
                    aria-label="Copy SHA-256 checksum"
                  >
                    {copiedRecoverySha ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>

              {recoveryVerification.preview.warnings.length > 0 && (
                <div className="p-3 rounded-lg bg-amber-950/50 border border-amber-800/50 text-[11px] text-amber-200 space-y-1">
                  {recoveryVerification.preview.warnings.map((w, i) => (
                    <div key={i}>• {w}</div>
                  ))}
                </div>
              )}

              <label className="flex items-start gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={recoveryConfirmed}
                  onChange={(e) => setRecoveryConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-900 text-emerald-600 focus:ring-emerald-500"
                />
                <span>
                  I confirm I want to restore{' '}
                  <strong>{recoveryVerification.preview.companyName}</strong> onto this fresh CoreERP
                  installation.
                </span>
              </label>

              <button
                type="submit"
                disabled={isRestoringRecovery || !recoveryConfirmed}
                className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition cursor-pointer"
              >
                {isRestoringRecovery ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <DatabaseBackup className="w-4 h-4" />
                )}
                <span>{isRestoringRecovery ? 'Restoring Installation...' : 'Restore Company Now'}</span>
              </button>
            </form>
          )}
        </div>
      ) : (
      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Step 1: Corporate Entity Information */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800 text-sm font-semibold text-slate-200">
            <Building2 className="w-4 h-4 text-indigo-400" />
            1. Primary Company Profile
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Company Display Name <span className="text-red-400">*</span>
              </label>
              <input
                type="text"
                required
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                placeholder="e.g. Acme Manufacturing Corp"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              />
              {fieldErrors['company.name'] && (
                <p className="text-[11px] text-red-400 mt-1">{fieldErrors['company.name']}</p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Tenant Code (Uppercase Identifier) <span className="text-red-400">*</span>
              </label>
              <input
                type="text"
                required
                maxLength={16}
                value={companyCode}
                onChange={(e) => setCompanyCode(e.target.value.toUpperCase())}
                placeholder="e.g. ACME"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 uppercase font-mono focus:outline-none focus:border-indigo-500"
              />
              {fieldErrors['company.code'] && (
                <p className="text-[11px] text-red-400 mt-1">{fieldErrors['company.code']}</p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Legal Name (Optional)</label>
              <input
                type="text"
                value={legalName}
                onChange={(e) => setLegalName(e.target.value)}
                placeholder="e.g. Acme Industrial Solutions Ltd."
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Tax Registration / VAT ID</label>
              <input
                type="text"
                value={taxId}
                onChange={(e) => setTaxId(e.target.value)}
                placeholder="e.g. US-TAX-98765432"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Base Operating Currency</label>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              >
                {SUPPORTED_CURRENCIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Operational Timezone</label>
              <select
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              >
                {COMMON_TIMEZONES.map((tz) => (
                  <option key={tz} value={tz}>{tz}</option>
                ))}
              </select>
            </div>

            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                External Logo URL (Optional — or upload files directly below)
              </label>
              <input
                type="text"
                value={stagedLogo ? '' : logoUrl}
                disabled={Boolean(stagedLogo)}
                onChange={(e) => setLogoUrl(e.target.value)}
                placeholder={
                  stagedLogo
                    ? `Uploaded file selected: ${stagedLogo.fileName}`
                    : 'https://example.com/logo.png'
                }
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500 disabled:opacity-60"
              />
            </div>
          </div>

          {/* Direct File Branding Upload */}
          <div className="pt-3 border-t border-slate-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                <ImageIcon className="w-4 h-4 text-indigo-400" />
                <span>Company Branding Assets (Logo, Official Seal &amp; Authorized Signature)</span>
              </div>
              <span className="text-[10px] text-slate-400 font-mono">
                Stored securely on server · Promoted on provisioning
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <BrandingAssetCard
                assetType="LOGO"
                title="Company Logo"
                description="Displayed in app chrome and quotation/invoice/receipt headers."
                recommendedHint="Transparent PNG or crisp SVG-raster export"
                asset={stagedLogo}
                onUpload={handleStageAsset}
                onRemove={handleRemoveStagedAsset}
              />
              <BrandingAssetCard
                assetType="SEAL"
                title="Official Seal / Stamp"
                description="Placed alongside authorized signature on issued documents."
                recommendedHint="Square PNG with transparent background"
                asset={stagedSeal}
                onUpload={handleStageAsset}
                onRemove={handleRemoveStagedAsset}
              />
              <BrandingAssetCard
                assetType="SIGNATURE"
                title="Authorized Signature"
                description="Embedded directly above the signatory block on exports."
                recommendedHint="Wide horizontal PNG stroke"
                asset={stagedSignature}
                onUpload={handleStageAsset}
                onRemove={handleRemoveStagedAsset}
              />
            </div>
          </div>
        </div>

        {/* Step 2: Super Admin Credentials */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800 text-sm font-semibold text-slate-200">
            <UserCheck className="w-4 h-4 text-indigo-400" />
            2. Root Super Administrator
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Full Name <span className="text-red-400">*</span>
              </label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="e.g. Sarah Jenkins"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              />
              {fieldErrors['superAdmin.fullName'] && (
                <p className="text-[11px] text-red-400 mt-1">{fieldErrors['superAdmin.fullName']}</p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Admin Work Email <span className="text-red-400">*</span>
              </label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@yourcompany.com"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              />
              {fieldErrors['superAdmin.email'] && (
                <p className="text-[11px] text-red-400 mt-1">{fieldErrors['superAdmin.email']}</p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Password <span className="text-red-400">*</span>
              </label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Min 10 chars, uppercase, lowercase, number, symbol"
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-3 pr-10 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  title={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-200 transition cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {fieldErrors['superAdmin.password'] && (
                <p className="text-[11px] text-red-400 mt-1">{fieldErrors['superAdmin.password']}</p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Confirm Password <span className="text-red-400">*</span>
              </label>
              <div className="relative">
                <input
                  type={showConfirmPassword ? 'text' : 'password'}
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-3 pr-10 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                  aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}
                  title={showConfirmPassword ? 'Hide password' : 'Show password'}
                  className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-200 transition cursor-pointer"
                >
                  {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {fieldErrors['superAdmin.confirmPassword'] && (
                <p className="text-[11px] text-red-400 mt-1">{fieldErrors['superAdmin.confirmPassword']}</p>
              )}
            </div>
          </div>
        </div>

        {/* Security & Action Footer */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-2">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <span>Credentials are hashed with Bcrypt (cost factor 12) inside PostgreSQL.</span>
          </div>

          <div className="flex items-center gap-3 w-full sm:w-auto">
            {onNavigateToLogin && (
              <button
                type="button"
                onClick={onNavigateToLogin}
                className="w-full sm:w-auto px-4 py-2.5 text-xs font-medium text-slate-300 hover:text-white bg-slate-800/80 hover:bg-slate-800 border border-slate-700 rounded-lg transition cursor-pointer text-center"
              >
                Go to Sign In
              </button>
            )}

            <button
              type="submit"
              disabled={isSubmitting}
              className={`w-full sm:w-auto px-6 py-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-2 transition shadow-md cursor-pointer ${
                isSubmitting
                  ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                  : 'bg-indigo-600 hover:bg-indigo-500 text-white'
              }`}
            >
              {isSubmitting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Bootstrapping Database...</span>
                </>
              ) : (
                <>
                  <span>Provision Company & Admin</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </div>
        </div>
      </form>
      )}
    </div>
  );
};
