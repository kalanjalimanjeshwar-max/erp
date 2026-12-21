import React, { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { AuthUser, CompanyProfile, CustomerItem } from '../../../shared/types.ts';
import { InlineCustomerModal } from './InlineCustomerModal.tsx';
import {
  VoucherComboboxOption,
  VoucherLedgerCombobox,
} from '../vouchers/VoucherLedgerCombobox.tsx';

interface CustomerSelectorWithCreateProps {
  customers: CustomerItem[];
  selectedCustomerId: string;
  onSelectCustomer: (customer: CustomerItem | null) => void;
  onCustomerCreated: (customer: CustomerItem) => void;
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  label?: string;
  placeholder?: string;
  onInlineModalOpenChange?: (isOpen: boolean) => void;
  inputId?: string;
  autoFocusTarget?: boolean;
}

export const CustomerSelectorWithCreate: React.FC<CustomerSelectorWithCreateProps> = ({
  customers,
  selectedCustomerId,
  onSelectCustomer,
  onCustomerCreated,
  currentUser,
  companyProfile,
  label = 'Select Customer',
  placeholder = 'Search customer by name, code, GSTIN, email...',
  onInlineModalOpenChange,
  inputId,
  autoFocusTarget = false,
}) => {
  const [isNewModalOpen, setIsNewModalOpen] = useState(false);
  const [pendingCreateQuery, setPendingCreateQuery] = useState('');

  useEffect(() => {
    onInlineModalOpenChange?.(isNewModalOpen);
  }, [isNewModalOpen, onInlineModalOpenChange]);

  const customerOptions = useMemo<VoucherComboboxOption[]>(
    () =>
      customers.map((c) => ({
        id: c.id,
        label: c.name,
        code: c.code,
        group: c.taxId ? `Tax ID: ${c.taxId}` : 'Customer',
        sublabel: [c.email, c.phone].filter(Boolean).join(' · ') || null,
        keywords: [c.name, c.code, c.email, c.phone, c.taxId].filter(Boolean).join(' '),
      })),
    [customers]
  );

  const handleCreated = (created: CustomerItem) => {
    onCustomerCreated(created);
    onSelectCustomer(created);
    setPendingCreateQuery('');
  };

  return (
    <div className="relative">
      <label
        htmlFor={inputId}
        className="block text-xs font-medium text-slate-300 mb-1"
      >
        {label}
      </label>
      <div className="flex items-stretch gap-2">
        <div className="flex-1 min-w-0">
          <VoucherLedgerCombobox
            id={inputId}
            value={selectedCustomerId}
            options={customerOptions}
            onChange={(nextId) => {
              if (!nextId) {
                onSelectCustomer(null);
                return;
              }
              const found = customers.find((c) => c.id === nextId) || null;
              onSelectCustomer(found);
            }}
            placeholder={placeholder}
            ariaLabel={label}
            allowClear
            autoFocusTarget={autoFocusTarget}
            accentColor="indigo"
            noResultsText="No matching customers found."
            emptyAction={(query, closeDropdown) => (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setPendingCreateQuery(query.trim());
                  closeDropdown();
                  setIsNewModalOpen(true);
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                Create &quot;{query.trim() || 'New'}&quot;
              </button>
            )}
          />
        </div>

        <button
          type="button"
          onClick={() => {
            setPendingCreateQuery('');
            setIsNewModalOpen(true);
          }}
          className="inline-flex items-center gap-1.5 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>New Customer</span>
        </button>
      </div>

      <InlineCustomerModal
        isOpen={isNewModalOpen}
        onClose={() => setIsNewModalOpen(false)}
        onCreated={handleCreated}
        onSelectExisting={(existing) => onSelectCustomer(existing)}
        currentUser={currentUser}
        companyProfile={companyProfile}
        existingCustomers={customers}
        initialSearchName={pendingCreateQuery}
      />
    </div>
  );
};
