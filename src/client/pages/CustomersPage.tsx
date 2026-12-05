import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Users,
  Plus,
  Search,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  X,
  Building,
  Mail,
  Phone,
  DollarSign,
  Edit2,
  Trash2,
  Ban,
  RefreshCw,
  FileText,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import { previewStore } from '../services/previewStore.ts';
import {
  CustomerItem,
  CustomerType,
  AccountLedgerItem,
  AuthUser,
  CompanyProfile,
} from '../../shared/types.ts';
import { formatMoney } from '../../shared/currency.ts';
import {
  COMMON_CUSTOMER_COUNTRIES,
  findDuplicateCustomers,
  getCountryTaxLabel,
  normalizeCountryKey,
  validateInlineCustomerInput,
} from '../../shared/customer-validation.ts';

interface CustomersPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  onNavigateToInvoice?: (customerId: string) => void;
}

/**
 * Evaluates whether the current user is authorized to delete a customer using
 * existing CUSTOMER CREATE or CUSTOMER EDIT permissions (no new permission introduced).
 */
export function canUserDeleteCustomer(currentUser: AuthUser | null | undefined): boolean {
  if (!currentUser || currentUser.isActive === false) return false;
  if (currentUser.role === 'SUPER_ADMIN') return true;
  if (currentUser.effectivePermissions) {
    const customerPerms = currentUser.effectivePermissions.CUSTOMER;
    return Boolean(customerPerms?.CREATE) || Boolean(customerPerms?.EDIT);
  }
  return false;
}

/**
 * Evaluates whether the current user holds CUSTOMER EDIT permission (needed for deactivation via PATCH /api/customers/:id).
 */
export function canUserEditCustomer(currentUser: AuthUser | null | undefined): boolean {
  if (!currentUser || currentUser.isActive === false) return false;
  if (currentUser.role === 'SUPER_ADMIN') return true;
  if (currentUser.effectivePermissions) {
    return Boolean(currentUser.effectivePermissions.CUSTOMER?.EDIT);
  }
  return false;
}

export const CustomersPage: React.FC<CustomersPageProps> = ({
  currentUser,
  companyProfile,
  onNavigateToInvoice,
}) => {
  const canDeleteCustomer = canUserDeleteCustomer(currentUser);
  const canEditCustomer = canUserEditCustomer(currentUser);
  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [ledgers, setLedgers] = useState<AccountLedgerItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [filterActive, setFilterActive] = useState<boolean | undefined>(undefined);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<CustomerItem | null>(null);
  const [code, setCode] = useState('');
  const [customerType, setCustomerType] = useState<CustomerType>('BUSINESS');
  const [name, setName] = useState('');
  const [contactPerson, setContactPerson] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [country, setCountry] = useState(
    (companyProfile?.currency || 'INR').toUpperCase() === 'INR' ? 'India' : 'United States'
  );
  const [stateName, setStateName] = useState('');
  const [city, setCity] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [address, setAddress] = useState('');
  const [shippingAddress, setShippingAddress] = useState('');
  const [taxId, setTaxId] = useState('');
  const [notes, setNotes] = useState('');
  const [paymentTermsDays, setPaymentTermsDays] = useState(30);
  const [receivableLedgerId, setReceivableLedgerId] = useState('');
  const [modalError, setModalError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Delete Confirmation Modal State
  const [deleteTarget, setDeleteTarget] = useState<CustomerItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isDeactivating, setIsDeactivating] = useState(false);
  const [deleteModalError, setDeleteModalError] = useState<string | null>(null);
  const [deleteBlockedByDependencies, setDeleteBlockedByDependencies] = useState(false);
  const deleteSubmittingRef = useRef(false);
  const deactivateSubmittingRef = useRef(false);

  const fetchCustomers = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);

    if (currentUser?.isPreview) {
      const cData = previewStore.getCustomers({
        search: search.trim() || undefined,
        isActive: filterActive,
      });
      const lData = previewStore.getAccountLedgers({ rootType: 'ASSET', isActive: true });
      setCustomers(cData);
      setLedgers(lData);
      setIsLoading(false);
      return;
    }

    try {
      const [cData, lData] = await Promise.all([
        api.getCustomers({
          search: search.trim() || undefined,
          isActive: filterActive,
        }),
        api.getAccountLedgers({ rootType: 'ASSET', isActive: true }),
      ]);
      setCustomers(cData);
      setLedgers(lData);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to load customers.');
      }
    } finally {
      setIsLoading(false);
    }
  }, [currentUser?.isPreview, search, filterActive]);

  useEffect(() => {
    fetchCustomers();
  }, [fetchCustomers]);

  const defaultCountry =
    (companyProfile?.currency || 'INR').toUpperCase() === 'INR' ? 'India' : 'United States';

  const handleOpenCreateModal = () => {
    setEditingCustomer(null);
    const nextSeq = (customers.length + 1).toString().padStart(4, '0');
    setCode(`CUST-${nextSeq}`);
    setCustomerType('BUSINESS');
    setName('');
    setContactPerson('');
    setEmail('');
    setPhone('');
    setCountry(defaultCountry);
    setStateName('');
    setCity('');
    setPostalCode('');
    setAddress('');
    setShippingAddress('');
    setTaxId('');
    setNotes('');
    setPaymentTermsDays(30);
    setReceivableLedgerId('');
    setModalError(null);
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (c: CustomerItem) => {
    setEditingCustomer(c);
    setCode(c.code);
    setCustomerType(c.customerType || 'BUSINESS');
    setName(c.name);
    setContactPerson(c.contactPerson || '');
    setEmail(c.email || '');
    setPhone(c.phone || '');
    setCountry(c.country || defaultCountry);
    setStateName(c.state || '');
    setCity(c.city || '');
    setPostalCode(c.postalCode || '');
    setAddress(c.address || '');
    setShippingAddress(c.shippingAddress || '');
    setTaxId(c.taxId || '');
    setNotes(c.notes || '');
    setPaymentTermsDays(c.paymentTermsDays);
    setReceivableLedgerId(c.receivableLedgerId || '');
    setModalError(null);
    setIsModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    setErrorMessage(null);
    setSuccessMessage(null);

    const validation = validateInlineCustomerInput({
      name,
      customerType,
      email,
      phone,
      country,
      postalCode,
      taxId,
    });
    if (!validation.valid) {
      setModalError(Object.values(validation.errors)[0] || 'Please fix highlighted customer errors.');
      return;
    }

    const localDups = findDuplicateCustomers(
      { name, email, phone, taxId },
      customers,
      editingCustomer?.id
    );
    if (localDups.length > 0) {
      const first = localDups[0];
      setModalError(
        `Possible duplicate customer detected: "${first.name}" (${first.code}) matches on ${first.matchedOn.join(', ')}.`
      );
      return;
    }

    setIsSubmitting(true);

    try {
      const commonFields = {
        code: code.trim() ? code.trim().toUpperCase() : undefined,
        name: name.trim(),
        customerType,
        contactPerson: contactPerson.trim() || null,
        email: email.trim() || null,
        phone: phone.trim() || null,
        address: address.trim() || null,
        shippingAddress: shippingAddress.trim() || null,
        country: country.trim() || null,
        state: stateName.trim() || null,
        city: city.trim() || null,
        postalCode: postalCode.trim() || null,
        taxId: taxId.trim() || null,
        notes: notes.trim() || null,
        currency: (companyProfile?.currency || 'INR').toUpperCase(),
        paymentTermsDays,
        receivableLedgerId: receivableLedgerId || null,
      };

      if (currentUser?.isPreview) {
        if (editingCustomer) {
          previewStore.updateCustomer(editingCustomer.id, commonFields);
          setSuccessMessage(`[Preview Demo] Customer "${name}" updated in-memory. Not saved to database.`);
        } else {
          previewStore.createCustomer(commonFields);
          setSuccessMessage(`[Preview Demo] Customer "${name}" created in-memory. Not saved to database.`);
        }
        setIsModalOpen(false);
        fetchCustomers();
        return;
      }

      if (editingCustomer) {
        await api.updateCustomer(editingCustomer.id, commonFields);
        setSuccessMessage(`Customer "${name}" updated successfully.`);
      } else {
        await api.createCustomer(commonFields);
        setSuccessMessage(`Customer "${name}" created successfully.`);
      }
      setIsModalOpen(false);
      fetchCustomers();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setModalError(err.message);
      } else {
        setModalError(err instanceof Error ? err.message : 'Failed to save customer.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenDeleteDialog = (customer: CustomerItem) => {
    if (!canDeleteCustomer) return;
    setErrorMessage(null);
    setSuccessMessage(null);
    setDeleteModalError(null);
    setDeleteBlockedByDependencies(false);
    setDeleteTarget(customer);
  };

  const handleCloseDeleteDialog = useCallback(() => {
    if (deleteSubmittingRef.current || deactivateSubmittingRef.current || isDeleting || isDeactivating) {
      return;
    }
    setDeleteTarget(null);
    setDeleteModalError(null);
    setDeleteBlockedByDependencies(false);
  }, [isDeleting, isDeactivating]);

  useEffect(() => {
    if (!deleteTarget) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        handleCloseDeleteDialog();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [deleteTarget, handleCloseDeleteDialog]);

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !canDeleteCustomer) return;
    if (deleteSubmittingRef.current || deactivateSubmittingRef.current || isDeleting || isDeactivating) {
      return;
    }

    deleteSubmittingRef.current = true;
    setIsDeleting(true);
    setDeleteModalError(null);
    setDeleteBlockedByDependencies(false);
    setErrorMessage(null);
    setSuccessMessage(null);

    const target = deleteTarget;

    try {
      if (currentUser?.isPreview) {
        previewStore.deleteCustomer(target.id);
        setCustomers((prev) => prev.filter((c) => c.id !== target.id));
        setDeleteTarget(null);
        setSuccessMessage(
          `[Preview Demo] Customer "${target.name}" (${target.code}) deleted in-memory. Not persisted to database.`
        );
        await fetchCustomers();
        return;
      }

      const res = await api.deleteCustomer(target.id);
      setCustomers((prev) => prev.filter((c) => c.id !== target.id));
      setDeleteTarget(null);
      setSuccessMessage(
        res.message || `Customer "${target.name}" (${target.code}) was permanently deleted.`
      );
      await fetchCustomers();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        const isDependencyBlock = err.code === 'CUSTOMER_DELETE_BLOCKED';
        const isConcurrentConflict = err.code === 'CUSTOMER_CONCURRENT_CONFLICT';
        setDeleteBlockedByDependencies(isDependencyBlock);
        setDeleteModalError(
          err.message ||
            (isConcurrentConflict
              ? 'This customer was modified by another concurrent request. Please try again.'
              : 'Unable to delete customer. Please try again.')
        );
      } else {
        const typedErr = err as { code?: string; statusCode?: number; message?: string };
        const isDependencyBlock = typedErr?.code === 'CUSTOMER_DELETE_BLOCKED';
        const isConcurrentConflict = typedErr?.code === 'CUSTOMER_CONCURRENT_CONFLICT';
        setDeleteBlockedByDependencies(isDependencyBlock);
        setDeleteModalError(
          typedErr?.message ||
            (isConcurrentConflict
              ? 'This customer was modified by another concurrent request. Please try again.'
              : 'Unable to delete customer. Please try again.')
        );
      }
    } finally {
      deleteSubmittingRef.current = false;
      setIsDeleting(false);
    }
  };

  const handleDeactivateInstead = async () => {
    if (!deleteTarget || !canEditCustomer || !deleteTarget.isActive) return;
    if (deleteSubmittingRef.current || deactivateSubmittingRef.current || isDeleting || isDeactivating) {
      return;
    }

    deactivateSubmittingRef.current = true;
    setIsDeactivating(true);
    setDeleteModalError(null);
    setErrorMessage(null);
    setSuccessMessage(null);

    const target = deleteTarget;

    try {
      if (currentUser?.isPreview) {
        previewStore.updateCustomer(target.id, { isActive: false });
        setDeleteTarget(null);
        setDeleteBlockedByDependencies(false);
        setSuccessMessage(
          `[Preview Demo] Customer "${target.name}" (${target.code}) was deactivated instead to preserve historical records.`
        );
        await fetchCustomers();
        return;
      }

      await api.updateCustomer(target.id, { isActive: false });
      setDeleteTarget(null);
      setDeleteBlockedByDependencies(false);
      setSuccessMessage(
        `Customer "${target.name}" (${target.code}) was deactivated. Historical records remain preserved.`
      );
      await fetchCustomers();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setDeleteModalError(err.message);
      } else {
        setDeleteModalError(
          err instanceof Error ? err.message : 'Unable to deactivate customer.'
        );
      }
    } finally {
      deactivateSubmittingRef.current = false;
      setIsDeactivating(false);
    }
  };

  // Summary Metrics
  const totalOutstanding = customers.reduce((sum, c) => {
    return sum + (parseFloat(c.balanceDue || '0') || 0);
  }, 0);

  const totalInvoiced = customers.reduce((sum, c) => {
    return sum + (parseFloat(c.totalInvoiced || '0') || 0);
  }, 0);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <Users className="w-6 h-6 text-indigo-400" />
            Customer Management
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Accounts receivable counterparties, credit terms, and historical billing statements
          </p>
        </div>

        <button
          onClick={handleOpenCreateModal}
          className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold shadow-md transition cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>New Customer</span>
        </button>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Active Customers</div>
          <div className="text-xl font-bold font-mono text-slate-100 mt-1">
            {customers.filter((c) => c.isActive).length}
          </div>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Total Sales Invoiced</div>
          <div className="text-xl font-bold font-mono text-indigo-400 mt-1 tabular-nums">
            {formatMoney(totalInvoiced, companyProfile?.currency, {
              decimals: companyProfile?.roundingPrecision,
            })}
          </div>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Outstanding Receivables</div>
          <div className={`text-xl font-bold font-mono mt-1 tabular-nums ${totalOutstanding > 0 ? 'text-amber-400' : 'text-emerald-400'}`}>
            {formatMoney(totalOutstanding, companyProfile?.currency, {
              decimals: companyProfile?.roundingPrecision,
            })}
          </div>
        </div>
      </div>

      {currentUser?.isPreview && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
            <span>
              <strong>Preview Mode Active:</strong> Customer directory management is simulated in-memory and will not be persisted to the PostgreSQL database.
            </span>
          </div>
        </div>
      )}

      {/* Messages */}
      {errorMessage && (
        <div className="bg-red-950/60 border border-red-800/60 rounded-xl p-3.5 text-xs text-red-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button onClick={() => setErrorMessage(null)} className="text-red-400 hover:text-red-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMessage && (
        <div className="bg-emerald-950/60 border border-emerald-800/60 rounded-xl p-3.5 text-xs text-emerald-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button onClick={() => setSuccessMessage(null)} className="text-emerald-400 hover:text-emerald-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            type="text"
            placeholder="Search code, name, email..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 pr-3 py-1.5 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 placeholder-slate-400 focus:outline-none focus:border-indigo-500 w-64"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setFilterActive(undefined)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              filterActive === undefined ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-400 hover:bg-slate-700'
            }`}
          >
            All Status
          </button>
          <button
            onClick={() => setFilterActive(true)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              filterActive === true ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-400 hover:bg-slate-700'
            }`}
          >
            Active
          </button>
          <button
            onClick={() => setFilterActive(false)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              filterActive === false ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-400 hover:bg-slate-700'
            }`}
          >
            Inactive
          </button>
        </div>
      </div>

      {/* Customer Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="bg-slate-950 text-slate-400 text-[11px] uppercase tracking-wider border-b border-slate-800">
              <tr>
                <th className="py-3 px-4">Customer Code</th>
                <th className="py-3 px-4">Name</th>
                <th className="py-3 px-4">Contact Info</th>
                <th className="py-3 px-4">Payment Terms</th>
                <th className="py-3 px-4 text-right">Total Invoiced</th>
                <th className="py-3 px-4 text-right">Balance Due</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-sans">
              {isLoading ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">Loading customers...</td>
                </tr>
              ) : customers.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">No customers found matching filter.</td>
                </tr>
              ) : (
                customers.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-800/40 transition">
                    <td className="py-3 px-4 font-mono font-medium text-slate-100">{c.code}</td>
                    <td className="py-3 px-4 font-medium text-slate-100">
                      <div>{c.name}</div>
                      {c.taxId && <div className="text-[10px] text-slate-400 font-mono">Tax ID: {c.taxId}</div>}
                    </td>
                    <td className="py-3 px-4 text-slate-400">
                      {c.email && <div className="flex items-center gap-1.5"><Mail className="w-3 h-3" /> {c.email}</div>}
                      {c.phone && <div className="flex items-center gap-1.5 mt-0.5"><Phone className="w-3 h-3" /> {c.phone}</div>}
                      {!c.email && !c.phone && '—'}
                    </td>
                    <td className="py-3 px-4 text-slate-300">Net {c.paymentTermsDays} days</td>
                    <td className="py-3 px-4 text-right font-mono text-slate-200 tabular-nums">
                      {formatMoney(c.totalInvoiced || '0', c.currency || companyProfile?.currency, {
                        decimals: companyProfile?.roundingPrecision,
                      })}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-medium tabular-nums">
                      <span className={parseFloat(c.balanceDue || '0') > 0 ? 'text-amber-400' : 'text-emerald-400'}>
                        {formatMoney(c.balanceDue || '0', c.currency || companyProfile?.currency, {
                          decimals: companyProfile?.roundingPrecision,
                        })}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                          c.isActive
                            ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/60'
                            : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        {c.isActive ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenEditModal(c)}
                          className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] font-medium transition cursor-pointer"
                        >
                          <Edit2 className="w-3 h-3 inline mr-1" /> Edit
                        </button>
                        {canDeleteCustomer && (
                          <button
                            type="button"
                            onClick={() => handleOpenDeleteDialog(c)}
                            aria-label={`Delete customer ${c.name} (${c.code})`}
                            className="px-2.5 py-1 bg-rose-950/60 hover:bg-rose-900/70 border border-rose-800/50 text-rose-300 rounded text-[11px] font-medium transition cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3 inline mr-1" /> Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Customer Create/Edit Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-2xl shadow-2xl p-6 space-y-4 my-6">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
                <Building className="w-5 h-5 text-indigo-400" />
                {editingCustomer ? 'Edit Customer' : 'Add New Customer'}
              </h3>
              <button onClick={() => setIsModalOpen(false)} className="text-slate-400 hover:text-slate-200 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            {modalError && (
              <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-800 text-xs text-rose-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{modalError}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4 max-h-[78vh] overflow-y-auto pr-1">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Customer Type
                  </label>
                  <select
                    value={customerType}
                    onChange={(e) => setCustomerType(e.target.value as CustomerType)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="BUSINESS">Business</option>
                    <option value="INDIVIDUAL">Individual</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Customer Code
                  </label>
                  <input
                    type="text"
                    value={code}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                    placeholder="Auto (CUST-XXXX)"
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 uppercase font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Payment Terms (Days)
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={paymentTermsDays}
                    onChange={(e) => setPaymentTermsDays(parseInt(e.target.value, 10) || 30)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Customer / Business Name <span className="text-red-400">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Namma Media Partners"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Contact Person
                  </label>
                  <input
                    type="text"
                    placeholder="Primary contact name"
                    value={contactPerson}
                    onChange={(e) => setContactPerson(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Email Address</label>
                  <input
                    type="email"
                    placeholder="billing@customer.in"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Phone Number</label>
                  <input
                    type="text"
                    placeholder="+91 98450 00000"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Country</label>
                  <select
                    value={
                      COMMON_CUSTOMER_COUNTRIES.some((c) => c.name === country) ? country : 'Other Country'
                    }
                    onChange={(e) => setCountry(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    {COMMON_CUSTOMER_COUNTRIES.map((c) => (
                      <option key={c.code} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">State</label>
                  <input
                    type="text"
                    placeholder="Karnataka"
                    value={stateName}
                    onChange={(e) => setStateName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">City</label>
                  <input
                    type="text"
                    placeholder="Bengaluru"
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    {normalizeCountryKey(country) === 'IN' ? 'PIN Code' : 'Postal Code'}
                  </label>
                  <input
                    type="text"
                    placeholder={normalizeCountryKey(country) === 'IN' ? '560001' : 'Postal Code'}
                    value={postalCode}
                    onChange={(e) => setPostalCode(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    {getCountryTaxLabel(country)} (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder={normalizeCountryKey(country) === 'IN' ? '29ABCDE1234F1Z5' : 'Tax ID'}
                    value={taxId}
                    onChange={(e) => setTaxId(e.target.value.toUpperCase())}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 font-mono uppercase focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Receivable Ledger</label>
                  <select
                    value={receivableLedgerId}
                    onChange={(e) => setReceivableLedgerId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">Default Company Receivables</option>
                    {ledgers.map((l) => (
                      <option key={l.id} value={l.id}>{l.name}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Billing Address</label>
                  <textarea
                    rows={2}
                    placeholder="Street, Area, Landmark"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Shipping Address (Optional)</label>
                  <textarea
                    rows={2}
                    placeholder="If different from billing address"
                    value={shippingAddress}
                    onChange={(e) => setShippingAddress(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Customer Notes</label>
                <textarea
                  rows={2}
                  placeholder="Account preferences or internal notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold shadow-md cursor-pointer"
                >
                  {isSubmitting ? 'Saving...' : editingCustomer ? 'Update Customer' : 'Create Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Permanent Customer Delete Confirmation Dialog */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-customer-dialog-title"
          aria-describedby="delete-customer-dialog-description"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              handleCloseDeleteDialog();
            }
          }}
        >
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3
                id="delete-customer-dialog-title"
                className="text-sm font-bold text-rose-400 flex items-center gap-2"
              >
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Delete Customer Permanently</span>
              </h3>
              <button
                type="button"
                onClick={handleCloseDeleteDialog}
                disabled={isDeleting || isDeactivating}
                aria-label="Close delete confirmation dialog"
                className="text-slate-400 hover:text-slate-200 disabled:opacity-50 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div id="delete-customer-dialog-description" className="space-y-3 text-xs text-slate-300 leading-relaxed">
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                  Selected Customer
                </div>
                <div className="text-sm font-semibold text-slate-100 mt-1">
                  {deleteTarget.name}
                </div>
                <div className="text-xs font-mono text-indigo-300 mt-0.5">
                  Code: {deleteTarget.code}
                </div>
              </div>

              <p>
                This action will <strong className="text-rose-300">permanently remove</strong> this customer record from the directory and cannot be undone.
              </p>
              <p className="text-slate-400">
                Permanent deletion is only allowed when the customer has no linked sales invoices, customer receipts, quotations, or accounting journal history. Protected financial records are never deleted.
              </p>
            </div>

            {deleteModalError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-rose-950/60 border border-rose-800 text-xs text-rose-200 flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{deleteModalError}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
              <button
                type="button"
                onClick={handleCloseDeleteDialog}
                disabled={isDeleting || isDeactivating}
                className="px-3.5 py-2 text-xs font-medium text-slate-300 bg-slate-800 hover:bg-slate-700 rounded-xl transition disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>

              {deleteBlockedByDependencies && canEditCustomer && deleteTarget.isActive && (
                <button
                  type="button"
                  onClick={() => void handleDeactivateInstead()}
                  disabled={isDeleting || isDeactivating}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-amber-600 hover:bg-amber-500 text-white rounded-xl transition disabled:opacity-50 cursor-pointer"
                >
                  <Ban className="w-3.5 h-3.5" />
                  <span>{isDeactivating ? 'Deactivating...' : 'Deactivate Customer Instead'}</span>
                </button>
              )}

              {!deleteBlockedByDependencies && (
                <button
                  type="button"
                  onClick={() => void handleConfirmDelete()}
                  disabled={isDeleting || isDeactivating}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white rounded-xl shadow-md transition disabled:opacity-50 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{isDeleting ? 'Deleting...' : 'Delete Permanently'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
