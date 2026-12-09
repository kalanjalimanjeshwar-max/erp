import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Edit3,
  Landmark,
  Link2,
  Plus,
  Power,
  RefreshCw,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { api, ApiError } from '../../services/api.ts';
import { previewStore } from '../../services/previewStore.ts';
import {
  AccountLedgerItem,
  AuthUser,
  CompanyBankAccountItem,
  CreateCompanyBankAccountRequest,
  UpdateCompanyBankAccountRequest,
} from '../../../shared/types.ts';
import { SUPPORTED_CURRENCIES } from '../../../shared/constants.ts';

interface CompanyBankAccountsSectionProps {
  currentUser?: AuthUser | null;
  canEdit: boolean;
  defaultCurrency?: string;
}

const isReceivableLedger = (ledger: AccountLedgerItem): boolean =>
  /\b(receivable|debtor)\b/i.test(ledger.name) ||
  /\b(receivable|debtor)\b/i.test(ledger.groupName || '');

export const CompanyBankAccountsSection: React.FC<CompanyBankAccountsSectionProps> = ({
  currentUser,
  canEdit,
  defaultCurrency = 'USD',
}) => {
  const [accounts, setAccounts] = useState<CompanyBankAccountItem[]>([]);
  const [assetLedgers, setAssetLedgers] = useState<AccountLedgerItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Create / Edit Modal state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<CompanyBankAccountItem | null>(null);
  const [bankName, setBankName] = useState('');
  const [accountHolderName, setAccountHolderName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency || 'USD');
  const [accountType, setAccountType] = useState('CURRENT');
  const [branchName, setBranchName] = useState('');
  const [routingCode, setRoutingCode] = useState('');
  const [swiftBic, setSwiftBic] = useState('');
  const [iban, setIban] = useState('');
  const [upiId, setUpiId] = useState('');
  const [ledgerId, setLedgerId] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [showOnInvoices, setShowOnInvoices] = useState(true);
  const [showOnQuotations, setShowOnQuotations] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const loadData = async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      if (currentUser?.isPreview) {
        const previewAccounts = previewStore.getCompanyBankAccounts();
        const previewLedgers = previewStore
          .getAccountLedgers()
          .filter((l) => l.rootType === 'ASSET' && l.isActive && !isReceivableLedger(l));
        setAccounts(previewAccounts);
        setAssetLedgers(previewLedgers);
        return;
      }

      const [accountList, ledgerList] = await Promise.all([
        api.getCompanyBankAccounts(),
        api.getLedgers({ rootType: 'ASSET', isActive: true }).catch(() => []),
      ]);
      setAccounts(accountList);
      setAssetLedgers(ledgerList.filter((l) => l.rootType === 'ASSET' && l.isActive && !isReceivableLedger(l)));
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Failed to load company bank accounts.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [currentUser?.isPreview]);

  const openCreateModal = () => {
    setEditingAccount(null);
    setBankName('');
    setAccountHolderName('');
    setAccountNumber('');
    setCurrency(defaultCurrency || 'USD');
    setAccountType('CURRENT');
    setBranchName('');
    setRoutingCode('');
    setSwiftBic('');
    setIban('');
    setUpiId('');
    setLedgerId('');
    setIsDefault(accounts.length === 0);
    setShowOnInvoices(true);
    setShowOnQuotations(false);
    setModalError(null);
    setIsModalOpen(true);
  };

  const openEditModal = (account: CompanyBankAccountItem) => {
    setEditingAccount(account);
    setBankName(account.bankName || '');
    setAccountHolderName(account.accountHolderName || '');
    setAccountNumber('');
    setCurrency(account.currency || defaultCurrency || 'USD');
    setAccountType(account.accountType || '');
    setBranchName(account.branchName || '');
    setRoutingCode('');
    setSwiftBic(account.swiftBic || '');
    setIban('');
    setUpiId('');
    setLedgerId(account.ledgerId || '');
    setIsDefault(account.isDefault);
    setShowOnInvoices(account.showOnInvoices);
    setShowOnQuotations(account.showOnQuotations);
    setModalError(null);
    setIsModalOpen(true);
  };

  const closeModal = () => {
    if (submittingRef.current) return;
    setIsModalOpen(false);
    setEditingAccount(null);
    setModalError(null);
  };

  const handleSaveAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;

    setModalError(null);
    setErrorMessage(null);
    setSuccessMessage(null);

    if (!bankName.trim()) {
      setModalError('Bank Name is required.');
      return;
    }
    if (!accountHolderName.trim()) {
      setModalError('Account Holder Name is required.');
      return;
    }
    if (!editingAccount && !accountNumber.trim()) {
      setModalError('Account Number is required when adding a bank account.');
      return;
    }
    const normalizedCurrency = currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(normalizedCurrency)) {
      setModalError('Currency must be a valid 3-letter ISO code (e.g. USD, INR, EUR).');
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      if (editingAccount) {
        const payload: UpdateCompanyBankAccountRequest = {
          bankName: bankName.trim(),
          accountHolderName: accountHolderName.trim(),
          ...(accountNumber.trim() ? { accountNumber: accountNumber.trim() } : {}),
          ...(routingCode.trim() ? { routingCode: routingCode.trim() } : {}),
          branchName: branchName.trim() || null,
          swiftBic: swiftBic.trim() ? swiftBic.trim().toUpperCase() : null,
          ...(iban.trim() ? { iban: iban.trim().toUpperCase() } : {}),
          ...(upiId.trim() ? { upiId: upiId.trim() } : {}),
          accountType: accountType.trim() || null,
          currency: normalizedCurrency,
          ...(isDefault && !editingAccount.isDefault ? { isDefault: true } : {}),
          showOnInvoices,
          showOnQuotations,
          ledgerId: ledgerId ? ledgerId : null,
        };

        if (currentUser?.isPreview) {
          previewStore.updateCompanyBankAccount(editingAccount.id, payload);
        } else {
          await api.updateCompanyBankAccount(editingAccount.id, payload);
        }
        setSuccessMessage(`Bank account "${bankName.trim()}" updated successfully.`);
      } else {
        const payload: CreateCompanyBankAccountRequest = {
          bankName: bankName.trim(),
          accountHolderName: accountHolderName.trim(),
          accountNumber: accountNumber.trim(),
          routingCode: routingCode.trim() || null,
          branchName: branchName.trim() || null,
          swiftBic: swiftBic.trim() ? swiftBic.trim().toUpperCase() : null,
          iban: iban.trim() ? iban.trim().toUpperCase() : null,
          upiId: upiId.trim() || null,
          accountType: accountType.trim() || null,
          currency: normalizedCurrency,
          isDefault,
          showOnInvoices,
          showOnQuotations,
          ledgerId: ledgerId ? ledgerId : null,
        };

        if (currentUser?.isPreview) {
          previewStore.createCompanyBankAccount(payload);
        } else {
          await api.createCompanyBankAccount(payload);
        }
        setSuccessMessage(`Bank account "${bankName.trim()}" added successfully.`);
      }

      setIsModalOpen(false);
      setEditingAccount(null);
      await loadData();
    } catch (err: unknown) {
      setModalError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Failed to save bank account.'
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSetDefault = async (account: CompanyBankAccountItem) => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setBusyAccountId(account.id);
    try {
      if (currentUser?.isPreview) {
        previewStore.setDefaultCompanyBankAccount(account.id);
      } else {
        await api.setDefaultCompanyBankAccount(account.id);
      }
      setSuccessMessage(`"${account.bankName}" is now the default corporate bank account.`);
      await loadData();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Failed to update default bank account.'
      );
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleToggleStatus = async (account: CompanyBankAccountItem) => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setBusyAccountId(account.id);
    try {
      const nextStatus = !account.isActive;
      if (currentUser?.isPreview) {
        previewStore.updateCompanyBankAccountStatus(account.id, nextStatus);
      } else {
        await api.updateCompanyBankAccountStatus(account.id, nextStatus);
      }
      setSuccessMessage(
        `"${account.bankName}" ${nextStatus ? 'activated' : 'deactivated'} successfully.`
      );
      await loadData();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Failed to update bank account status.'
      );
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleDeleteAccount = async (account: CompanyBankAccountItem) => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setBusyAccountId(account.id);
    try {
      if (currentUser?.isPreview) {
        previewStore.deleteCompanyBankAccount(account.id);
      } else {
        await api.deleteCompanyBankAccount(account.id);
      }
      setConfirmDeleteId(null);
      setSuccessMessage(`Bank account "${account.bankName}" deleted.`);
      await loadData();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Failed to delete bank account.'
      );
    } finally {
      setBusyAccountId(null);
    }
  };

  const mappedCount = accounts.filter((a) => Boolean(a.ledgerId)).length;
  const unmappedActiveCount = accounts.filter((a) => a.isActive && !a.ledgerId).length;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800">
        <div className="flex items-start gap-2.5">
          <Landmark className="w-4 h-4 text-indigo-400 mt-0.5 shrink-0" />
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              Corporate Bank Accounts &amp; General Ledger Mapping
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Manage corporate bank accounts used for disbursements and map each account to an active Cash/Bank ASSET General Ledger account. Multiple bank accounts may map to the same GL ledger.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1">
            <Link2 className="w-3.5 h-3.5 text-indigo-400" />
            <span>
              {mappedCount}/{accounts.length} Mapped
            </span>
          </span>
          {canEdit && (
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Bank Account</span>
            </button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div className="bg-red-950/60 border border-red-800/60 rounded-lg px-3.5 py-2.5 text-xs text-red-200 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {successMessage && (
        <div className="bg-emerald-950/60 border border-emerald-800/60 rounded-lg px-3.5 py-2.5 text-xs text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      {unmappedActiveCount > 0 && (
        <div className="bg-amber-950/40 border border-amber-700/50 rounded-lg px-3.5 py-2.5 text-xs text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            {unmappedActiveCount} active bank {unmappedActiveCount === 1 ? 'account is' : 'accounts are'} not mapped to a General Ledger account. Expense reimbursement payments using an unmapped bank account will be rejected until mapped.
          </span>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center py-8 text-xs text-slate-400 gap-2">
          <RefreshCw className="w-4 h-4 animate-spin text-indigo-400" />
          <span>Loading corporate bank accounts...</span>
        </div>
      ) : accounts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-800 bg-slate-950/50 p-6 text-center space-y-2">
          <p className="text-xs text-slate-300 font-medium">No corporate bank accounts configured yet.</p>
          <p className="text-[11px] text-slate-400">
            Add a corporate bank account and link it to an active Cash/Bank ASSET ledger to enable structured bank payouts.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
                <th className="py-2.5 pr-4 font-semibold">Bank &amp; Account</th>
                <th className="py-2.5 px-3 font-semibold">Masked Number</th>
                <th className="py-2.5 px-3 font-semibold">GL Ledger Mapping</th>
                <th className="py-2.5 px-3 font-semibold">Status</th>
                {canEdit && <th className="py-2.5 pl-3 text-right font-semibold">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs">
              {accounts.map((acc) => {
                const isBusy = busyAccountId === acc.id;
                const isMapped = Boolean(acc.ledgerId);
                return (
                  <tr key={acc.id} className="hover:bg-slate-950/50 transition">
                    <td className="py-3 pr-4">
                      <div className="font-semibold text-slate-100 flex items-center gap-1.5">
                        <span>{acc.bankName}</span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                          {acc.currency}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        {acc.accountHolderName}
                        {acc.branchName ? ` · ${acc.branchName}` : ''}
                        {acc.accountType ? ` · ${acc.accountType}` : ''}
                      </div>
                    </td>

                    <td className="py-3 px-3 font-mono text-[11px] text-slate-300">
                      <div>{acc.accountNumber}</div>
                      {acc.routingCode && (
                        <div className="text-[10px] text-slate-400">Routing: {acc.routingCode}</div>
                      )}
                    </td>

                    <td className="py-3 px-3">
                      {isMapped ? (
                        <div className="space-y-0.5">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-950/70 border border-emerald-700/50 text-emerald-300">
                            <CheckCircle2 className="w-3 h-3" />
                            <span>Mapped</span>
                          </span>
                          <div className="text-[11px] text-slate-200 font-medium">
                            {acc.ledgerCode ? `${acc.ledgerCode} — ` : ''}
                            {acc.ledgerName || 'Linked Asset Ledger'}
                          </div>
                        </div>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-950/70 border border-amber-700/60 text-amber-300">
                          <AlertTriangle className="w-3 h-3" />
                          <span>Unmapped</span>
                        </span>
                      )}
                    </td>

                    <td className="py-3 px-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {acc.isDefault && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-indigo-950/70 border border-indigo-700/60 text-indigo-300">
                            <Star className="w-3 h-3" />
                            <span>Default</span>
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold border ${
                            acc.isActive
                              ? 'bg-emerald-950/50 border-emerald-800/60 text-emerald-300'
                              : 'bg-slate-950 border-slate-700 text-slate-400'
                          }`}
                        >
                          {acc.isActive ? 'Active' : 'Inactive'}
                        </span>
                      </div>
                    </td>

                    {canEdit && (
                      <td className="py-3 pl-3 text-right">
                        {confirmDeleteId === acc.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="text-[11px] text-red-300">Delete?</span>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDeleteAccount(acc)}
                              className="px-2 py-1 rounded bg-red-600 hover:bg-red-500 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => openEditModal(acc)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                            >
                              <Edit3 className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            {!acc.isDefault && acc.isActive && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleSetDefault(acc)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-950/70 hover:bg-indigo-900/70 border border-indigo-800/60 text-indigo-200 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                              >
                                <Star className="w-3 h-3" />
                                <span>Set Default</span>
                              </button>
                            )}
                            {!(acc.isDefault && acc.isActive) && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleToggleStatus(acc)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                              >
                                <Power className="w-3 h-3" />
                                <span>{acc.isActive ? 'Deactivate' : 'Activate'}</span>
                              </button>
                            )}
                            {!acc.isDefault && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteId(acc.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-red-950/60 hover:bg-red-900/70 border border-red-800/60 text-red-200 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                                aria-label={`Delete ${acc.bankName}`}
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {isModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label={editingAccount ? 'Edit Corporate Bank Account' : 'Add Corporate Bank Account'}
        >
          <div className="w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <Landmark className="w-4 h-4 text-indigo-400" />
                <h4 className="text-sm font-semibold text-slate-100">
                  {editingAccount ? 'Edit Corporate Bank Account' : 'Add Corporate Bank Account'}
                </h4>
              </div>
              <button
                type="button"
                onClick={closeModal}
                disabled={isSubmitting}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
                aria-label="Close bank account modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveAccount} className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
              {modalError && (
                <div className="bg-red-950/60 border border-red-800/60 rounded-lg px-3 py-2 text-xs text-red-200 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                  <span>{modalError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Bank Name <span className="text-red-400">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    placeholder="e.g. HDFC Bank"
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Account Holder Name <span className="text-red-400">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={accountHolderName}
                    onChange={(e) => setAccountHolderName(e.target.value)}
                    placeholder="e.g. CoreCorp Pvt Ltd"
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Account Number {!editingAccount && <span className="text-red-400">*</span>}
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    required={!editingAccount}
                    value={accountNumber}
                    onChange={(e) => setAccountNumber(e.target.value)}
                    placeholder={
                      editingAccount
                        ? `Saved (${editingAccount.accountNumber}) — leave blank to keep`
                        : 'Enter bank account number'
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Currency <span className="text-red-400">*</span>
                  </label>
                  <select
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  >
                    {SUPPORTED_CURRENCIES.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-2">
                  <label
                    htmlFor="bank-account-gl-ledger"
                    className="block text-xs font-medium text-slate-300 mb-1"
                  >
                    Mapped General Ledger Account (Active Asset)
                  </label>
                  <select
                    id="bank-account-gl-ledger"
                    value={ledgerId}
                    onChange={(e) => setLedgerId(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">-- Unmapped (Cannot disburse payments until mapped) --</option>
                    {assetLedgers.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.code ? `${l.code} — ` : ''}
                        {l.name} ({l.groupName})
                      </option>
                    ))}
                  </select>
                  <p className="text-[10px] text-slate-400 mt-1">
                    Select an active Cash/Bank ASSET General Ledger account. Multiple bank accounts may map to the same GL ledger.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Branch Name
                  </label>
                  <input
                    type="text"
                    value={branchName}
                    onChange={(e) => setBranchName(e.target.value)}
                    placeholder="e.g. Main Commercial Branch"
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Account Type
                  </label>
                  <select
                    value={accountType}
                    onChange={(e) => setAccountType(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">Unspecified</option>
                    <option value="CURRENT">CURRENT</option>
                    <option value="SAVINGS">SAVINGS</option>
                    <option value="CHECKING">CHECKING</option>
                    <option value="TREASURY">TREASURY</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Routing / IFSC / Sort Code
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    value={routingCode}
                    onChange={(e) => setRoutingCode(e.target.value)}
                    placeholder={
                      editingAccount?.routingCode
                        ? `Saved (${editingAccount.routingCode}) — leave blank to keep`
                        : 'e.g. HDFC0001234 or 121000358'
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    SWIFT / BIC
                  </label>
                  <input
                    type="text"
                    value={swiftBic}
                    onChange={(e) => setSwiftBic(e.target.value.toUpperCase())}
                    placeholder="e.g. HDFCINBB"
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono uppercase text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    IBAN (Optional)
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    value={iban}
                    onChange={(e) => setIban(e.target.value.toUpperCase())}
                    placeholder={
                      editingAccount?.iban
                        ? `Saved (${editingAccount.iban}) — leave blank to keep`
                        : 'e.g. GB82BARC20201555555555'
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono uppercase text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    UPI ID (Optional)
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    value={upiId}
                    onChange={(e) => setUpiId(e.target.value)}
                    placeholder={
                      editingAccount?.upiId
                        ? `Saved (${editingAccount.upiId}) — leave blank to keep`
                        : 'e.g. treasury@hdfcbank'
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-5 pt-2 border-t border-slate-800 text-xs text-slate-300">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isDefault}
                    disabled={Boolean(editingAccount?.isDefault)}
                    onChange={(e) => setIsDefault(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-950 text-indigo-600"
                  />
                  <span>Default Account</span>
                </label>

                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showOnInvoices}
                    onChange={(e) => setShowOnInvoices(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-950 text-indigo-600"
                  />
                  <span>Show on Invoices</span>
                </label>

                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showOnQuotations}
                    onChange={(e) => setShowOnQuotations(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-950 text-indigo-600"
                  />
                  <span>Show on Quotations</span>
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>{editingAccount ? 'Save Changes' : 'Create Bank Account'}</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
