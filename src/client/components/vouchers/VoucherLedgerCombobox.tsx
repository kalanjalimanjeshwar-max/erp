import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, ChevronDown, Loader2, Search, X } from 'lucide-react';

export interface VoucherComboboxOption {
  id: string;
  label: string;
  code?: string | null;
  group?: string | null;
  sublabel?: string | null;
  badge?: string | null;
  badgeTone?: 'default' | 'positive' | 'warning' | 'danger' | 'info';
  keywords?: string;
  disabled?: boolean;
}

export interface VoucherLedgerComboboxProps {
  id?: string;
  name?: string;
  value: string;
  onChange: (value: string, option: VoucherComboboxOption | null) => void;
  options: VoucherComboboxOption[];
  placeholder?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  required?: boolean;
  disabled?: boolean;
  isLoading?: boolean;
  loadingText?: string;
  error?: string | null;
  noResultsText?: string;
  allowClear?: boolean;
  selectedFallbackLabel?: string;
  selectedFallbackCode?: string | null;
  selectedFallbackGroup?: string | null;
  onAsyncSearch?: (query: string) => Promise<VoucherComboboxOption[]>;
  emptyAction?: (query: string, closeDropdown: () => void) => React.ReactNode;
  onOpenChange?: (isOpen: boolean) => void;
  onSelectionConfirm?: (option: VoucherComboboxOption) => void;
  inputTestId?: string;
  gridRow?: number;
  gridCol?: number;
  autoFocusTarget?: boolean;
  className?: string;
  inputClassName?: string;
  accentColor?: 'indigo' | 'emerald' | 'rose' | 'teal' | 'violet';
  inputRef?: React.Ref<HTMLInputElement>;
}

function formatOptionDisplay(
  label: string,
  code?: string | null
): string {
  const trimmedCode = code?.trim();
  return trimmedCode ? `[${trimmedCode}] ${label}` : label;
}

function matchesSearchQuery(option: VoucherComboboxOption, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const haystack = [
    option.label,
    option.code || '',
    option.group || '',
    option.sublabel || '',
    option.badge || '',
    option.keywords || '',
  ]
    .join(' ')
    .toLowerCase();

  const tokens = query.split(/\s+/).filter(Boolean);
  return tokens.every((token) => haystack.includes(token));
}

const ACCENT_RING: Record<NonNullable<VoucherLedgerComboboxProps['accentColor']>, string> = {
  indigo: 'focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/30',
  emerald: 'focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30',
  rose: 'focus:border-rose-500 focus:ring-2 focus:ring-rose-500/30',
  teal: 'focus:border-teal-500 focus:ring-2 focus:ring-teal-500/30',
  violet: 'focus:border-violet-500 focus:ring-2 focus:ring-violet-500/30',
};

const ACCENT_HIGHLIGHT: Record<NonNullable<VoucherLedgerComboboxProps['accentColor']>, string> = {
  indigo: 'bg-indigo-600/30 text-white border-l-2 border-indigo-400',
  emerald: 'bg-emerald-600/30 text-white border-l-2 border-emerald-400',
  rose: 'bg-rose-600/30 text-white border-l-2 border-rose-400',
  teal: 'bg-teal-600/30 text-white border-l-2 border-teal-400',
  violet: 'bg-violet-600/30 text-white border-l-2 border-violet-400',
};

const BADGE_TONES: Record<NonNullable<VoucherComboboxOption['badgeTone']>, string> = {
  default: 'bg-slate-800 text-slate-300 border-slate-700',
  positive: 'bg-emerald-950/70 text-emerald-300 border-emerald-800/60',
  warning: 'bg-amber-950/70 text-amber-300 border-amber-800/60',
  danger: 'bg-rose-950/70 text-rose-300 border-rose-800/60',
  info: 'bg-sky-950/70 text-sky-300 border-sky-800/60',
};

export const VoucherLedgerCombobox: React.FC<VoucherLedgerComboboxProps> = ({
  id,
  name,
  value,
  onChange,
  options,
  placeholder = 'Search by name, code, or group...',
  ariaLabel,
  ariaLabelledBy,
  required = false,
  disabled = false,
  isLoading = false,
  loadingText = 'Loading accounts...',
  error = null,
  noResultsText = 'No matching accounts found.',
  allowClear = false,
  selectedFallbackLabel,
  selectedFallbackCode,
  selectedFallbackGroup,
  onAsyncSearch,
  emptyAction,
  onOpenChange,
  onSelectionConfirm,
  inputTestId,
  gridRow,
  gridCol,
  autoFocusTarget = false,
  className = '',
  inputClassName,
  accentColor = 'indigo',
  inputRef,
}) => {
  const generatedId = useId();
  const inputId = id || `voucher-combobox-${generatedId}`;
  const listboxId = `${inputId}-listbox`;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);
  const asyncSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isUserTyping, setIsUserTyping] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [asyncOptions, setAsyncOptions] = useState<VoucherComboboxOption[] | null>(null);
  const [isAsyncLoading, setIsAsyncLoading] = useState(false);
  const [asyncError, setAsyncError] = useState<string | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      asyncSeqRef.current += 1;
    };
  }, []);

  const setCombinedInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      internalInputRef.current = node;
      if (typeof inputRef === 'function') {
        inputRef(node);
      } else if (inputRef && typeof inputRef === 'object') {
        (inputRef as React.MutableRefObject<HTMLInputElement | null>).current = node;
      }
    },
    [inputRef]
  );

  // Merge active option pool (async results if present, otherwise props.options)
  const effectiveSourceOptions = useMemo(() => {
    const base = onAsyncSearch && asyncOptions !== null ? asyncOptions : options;
    if (!value) return base;
    if (base.some((o) => o.id === value)) return base;
    // Preserve selected option from static options if async search narrowed it out
    const fromStatic = options.find((o) => o.id === value);
    if (fromStatic) return base;
    if (selectedFallbackLabel) {
      return [
        {
          id: value,
          label: selectedFallbackLabel,
          code: selectedFallbackCode ?? null,
          group: selectedFallbackGroup ?? null,
        },
        ...base,
      ];
    }
    return base;
  }, [
    onAsyncSearch,
    asyncOptions,
    options,
    value,
    selectedFallbackLabel,
    selectedFallbackCode,
    selectedFallbackGroup,
  ]);

  const selectedOption = useMemo<VoucherComboboxOption | null>(() => {
    if (!value) return null;
    const direct =
      options.find((o) => o.id === value) ||
      (asyncOptions ? asyncOptions.find((o) => o.id === value) : undefined);
    if (direct) return direct;
    if (selectedFallbackLabel) {
      return {
        id: value,
        label: selectedFallbackLabel,
        code: selectedFallbackCode ?? null,
        group: selectedFallbackGroup ?? null,
      };
    }
    return null;
  }, [value, options, asyncOptions, selectedFallbackLabel, selectedFallbackCode, selectedFallbackGroup]);

  const selectedDisplayText = useMemo(() => {
    if (!selectedOption) return '';
    return formatOptionDisplay(selectedOption.label, selectedOption.code);
  }, [selectedOption]);

  // Synchronize displayed input text with selected value whenever dropdown is closed or value changes externally
  useEffect(() => {
    if (!isUserTyping) {
      setSearchQuery(selectedDisplayText);
    }
  }, [selectedDisplayText, isUserTyping]);

  // Notify parent when dropdown open state changes
  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  const filteredOptions = useMemo(() => {
    if (onAsyncSearch && asyncOptions !== null) {
      return asyncOptions;
    }
    if (!isUserTyping) {
      return effectiveSourceOptions;
    }
    return effectiveSourceOptions.filter((opt) => matchesSearchQuery(opt, searchQuery));
  }, [onAsyncSearch, asyncOptions, isUserTyping, effectiveSourceOptions, searchQuery]);

  const findNextEnabledIndex = useCallback(
    (startIdx: number, direction: 1 | -1): number => {
      const len = filteredOptions.length;
      if (len === 0) return -1;
      for (let step = 0; step < len; step++) {
        const candidate = (startIdx + direction * (step + 1) + len * 2) % len;
        if (!filteredOptions[candidate]?.disabled) {
          return candidate;
        }
      }
      return -1;
    },
    [filteredOptions]
  );

  const findFirstEnabledIndex = useCallback((): number => {
    return filteredOptions.findIndex((o) => !o.disabled);
  }, [filteredOptions]);

  const findLastEnabledIndex = useCallback((): number => {
    for (let i = filteredOptions.length - 1; i >= 0; i--) {
      if (!filteredOptions[i].disabled) return i;
    }
    return -1;
  }, [filteredOptions]);

  // Keep activeIndex valid whenever filtered options change asynchronously or while typing
  useEffect(() => {
    if (!isOpen) return;
    if (filteredOptions.length === 0) {
      setActiveIndex(-1);
      return;
    }
    if (!isUserTyping && value) {
      const selectedIdx = filteredOptions.findIndex((o) => o.id === value && !o.disabled);
      if (selectedIdx >= 0) {
        setActiveIndex(selectedIdx);
        return;
      }
    }
    setActiveIndex((prev) => {
      if (prev >= 0 && prev < filteredOptions.length && !filteredOptions[prev]?.disabled) {
        return prev;
      }
      return filteredOptions.findIndex((o) => !o.disabled);
    });
  }, [isOpen, filteredOptions, isUserTyping, value]);

  // Scroll highlighted option into view
  useEffect(() => {
    if (!isOpen || activeIndex < 0) return;
    const activeEl = optionRefs.current[activeIndex];
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [isOpen, activeIndex]);

  // Close dropdown on outside pointer down
  useEffect(() => {
    if (!isOpen) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setIsUserTyping(false);
        setSearchQuery(selectedDisplayText);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isOpen, selectedDisplayText]);

  const triggerAsyncSearch = useCallback(
    async (query: string) => {
      if (!onAsyncSearch) return;
      const seq = ++asyncSeqRef.current;
      setIsAsyncLoading(true);
      setAsyncError(null);
      try {
        const results = await onAsyncSearch(query);
        if (!isMountedRef.current || asyncSeqRef.current !== seq) return;
        setAsyncOptions(results);
      } catch (err: unknown) {
        if (!isMountedRef.current || asyncSeqRef.current !== seq) return;
        setAsyncError(
          err instanceof Error ? err.message : 'Failed to search accounts.'
        );
      } finally {
        if (isMountedRef.current && asyncSeqRef.current === seq) {
          setIsAsyncLoading(false);
        }
      }
    },
    [onAsyncSearch]
  );

  const openDropdown = useCallback(() => {
    if (disabled) return;
    setIsOpen(true);
    if (onAsyncSearch && asyncOptions === null && !isAsyncLoading) {
      void triggerAsyncSearch('');
    }
  }, [disabled, onAsyncSearch, asyncOptions, isAsyncLoading, triggerAsyncSearch]);

  const closeDropdownAndRestore = useCallback(() => {
    setIsOpen(false);
    setIsUserTyping(false);
    setSearchQuery(selectedDisplayText);
    setActiveIndex(-1);
  }, [selectedDisplayText]);

  const selectOption = useCallback(
    (option: VoucherComboboxOption, viaKeyboard = false) => {
      if (option.disabled) return;
      const display = formatOptionDisplay(option.label, option.code);
      setIsUserTyping(false);
      setSearchQuery(display);
      setIsOpen(false);
      setActiveIndex(-1);
      onChange(option.id, option);
      if (viaKeyboard) {
        onSelectionConfirm?.(option);
      }
      // Keep focus predictably on the combobox input after selection
      internalInputRef.current?.focus();
    },
    [onChange, onSelectionConfirm]
  );

  const handleClear = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (disabled) return;
      setIsUserTyping(true);
      setSearchQuery('');
      setAsyncError(null);
      onChange('', null);
      setIsOpen(true);
      if (onAsyncSearch) {
        void triggerAsyncSearch('');
      }
      internalInputRef.current?.focus();
    },
    [disabled, onChange, onAsyncSearch, triggerAsyncSearch]
  );

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextVal = e.target.value;
    setIsUserTyping(true);
    setSearchQuery(nextVal);
    if (!isOpen) {
      setIsOpen(true);
    }
    if (onAsyncSearch) {
      void triggerAsyncSearch(nextVal);
    }
  };

  const handleInputFocus = () => {
    if (disabled) return;
    // Select existing text so user can immediately type to replace or press ArrowDown to browse
    if (internalInputRef.current && selectedDisplayText) {
      try {
        internalInputRef.current.select();
      } catch {
        // Ignore in non-supporting environments
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      if (!isOpen) {
        openDropdown();
        const selectedIdx = value
          ? filteredOptions.findIndex((o) => o.id === value && !o.disabled)
          : -1;
        setActiveIndex(selectedIdx >= 0 ? selectedIdx : findFirstEnabledIndex());
      } else {
        setActiveIndex((prev) => findNextEnabledIndex(prev < 0 ? -1 : prev, 1));
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (!isOpen) {
        openDropdown();
        const selectedIdx = value
          ? filteredOptions.findIndex((o) => o.id === value && !o.disabled)
          : -1;
        setActiveIndex(selectedIdx >= 0 ? selectedIdx : findLastEnabledIndex());
      } else {
        setActiveIndex((prev) =>
          findNextEnabledIndex(prev < 0 ? filteredOptions.length : prev, -1)
        );
      }
      return;
    }

    if (e.key === 'Home' && isOpen) {
      e.preventDefault();
      e.stopPropagation();
      setActiveIndex(findFirstEnabledIndex());
      return;
    }

    if (e.key === 'End' && isOpen) {
      e.preventDefault();
      e.stopPropagation();
      setActiveIndex(findLastEnabledIndex());
      return;
    }

    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        const candidate =
          activeIndex >= 0 && activeIndex < filteredOptions.length
            ? filteredOptions[activeIndex]
            : filteredOptions.find((o) => !o.disabled);
        if (candidate && !candidate.disabled) {
          selectOption(candidate, true);
        } else {
          closeDropdownAndRestore();
        }
      }
      // When closed, let Enter bubble to useVoucherKeyboardNavigation for next-field advance
      return;
    }

    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation?.();
        closeDropdownAndRestore();
        internalInputRef.current?.focus();
      }
      return;
    }

    if (e.key === 'Tab') {
      if (isOpen) {
        closeDropdownAndRestore();
      }
    }
  };

  const effectiveLoading = isLoading || isAsyncLoading;
  const effectiveError = error || asyncError;
  const activeOptionId =
    isOpen && activeIndex >= 0 && activeIndex < filteredOptions.length
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  const baseInputClasses =
    inputClassName ||
    `w-full pl-8 ${
      allowClear && value ? 'pr-14' : 'pr-8'
    } py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-200 placeholder-slate-500 focus:outline-none ${
      ACCENT_RING[accentColor]
    } disabled:opacity-50 disabled:cursor-not-allowed`;

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <div className="relative flex items-center">
        <Search
          className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
          aria-hidden="true"
        />
        <input
          ref={setCombinedInputRef}
          id={inputId}
          name={name}
          type="text"
          role="combobox"
          autoComplete="off"
          required={required}
          disabled={disabled}
          value={searchQuery}
          placeholder={effectiveLoading ? loadingText : placeholder}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-autocomplete="list"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-invalid={Boolean(effectiveError) || undefined}
          aria-busy={effectiveLoading || undefined}
          data-testid={inputTestId}
          data-voucher-combobox="true"
          data-combobox-open={isOpen ? 'true' : 'false'}
          data-selected-value={value}
          data-grid-row={gridRow !== undefined ? String(gridRow) : undefined}
          data-grid-col={gridCol !== undefined ? String(gridCol) : undefined}
          data-voucher-autofocus={autoFocusTarget ? 'true' : undefined}
          onFocus={handleInputFocus}
          onClick={() => {
            if (!isOpen) openDropdown();
          }}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          className={baseInputClasses}
        />

        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
          {effectiveLoading ? (
            <Loader2
              className="w-3.5 h-3.5 text-slate-400 animate-spin"
              aria-hidden="true"
            />
          ) : (
            <>
              {allowClear && value && !disabled && (
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleClear}
                  className="p-0.5 text-slate-400 hover:text-slate-200 cursor-pointer"
                  aria-label="Clear selection"
                  title="Clear selection"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                tabIndex={-1}
                disabled={disabled}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (isOpen) {
                    closeDropdownAndRestore();
                  } else {
                    openDropdown();
                    internalInputRef.current?.focus();
                  }
                }}
                className="p-0.5 text-slate-400 hover:text-slate-200 cursor-pointer disabled:opacity-40"
                aria-label="Toggle options list"
              >
                <ChevronDown
                  className={`w-3.5 h-3.5 transition-transform ${isOpen ? 'rotate-180' : ''}`}
                />
              </button>
            </>
          )}
        </div>
      </div>

      {isOpen && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel ? `${ariaLabel} options` : 'Account options'}
          className="absolute left-0 right-0 mt-1 z-[60] bg-slate-900 border border-slate-700 rounded-xl shadow-2xl max-h-60 overflow-y-auto divide-y divide-slate-800/70 py-1"
        >
          {effectiveError && (
            <li
              role="alert"
              className="px-3 py-2 text-xs text-rose-300 bg-rose-950/50 flex items-center gap-2"
            >
              <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" aria-hidden="true" />
              <span>{effectiveError}</span>
            </li>
          )}

          {effectiveLoading && filteredOptions.length === 0 ? (
            <li
              role="status"
              className="px-3 py-3 text-xs text-slate-400 flex items-center gap-2"
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" aria-hidden="true" />
              <span>{loadingText}</span>
            </li>
          ) : filteredOptions.length === 0 ? (
            <li className="px-3 py-2.5 text-xs text-slate-400 flex items-center justify-between gap-2">
              <span>{noResultsText}</span>
              {emptyAction && emptyAction(searchQuery, closeDropdownAndRestore)}
            </li>
          ) : (
            filteredOptions.map((option, idx) => {
              const isSelected = option.id === value;
              const isHighlighted = idx === activeIndex;
              return (
                <li
                  key={option.id}
                  id={`${listboxId}-opt-${idx}`}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  data-highlighted={isHighlighted ? 'true' : 'false'}
                  onMouseDown={(e) => {
                    // Prevent input blur before click registers
                    e.preventDefault();
                  }}
                  onMouseEnter={() => {
                    if (!option.disabled) setActiveIndex(idx);
                  }}
                  onClick={() => {
                    if (!option.disabled) selectOption(option, false);
                  }}
                  className={`px-3 py-2 text-xs transition select-none ${
                    option.disabled
                      ? 'opacity-50 cursor-not-allowed text-slate-500'
                      : isHighlighted
                      ? `${ACCENT_HIGHLIGHT[accentColor]} cursor-pointer`
                      : isSelected
                      ? 'bg-slate-800/80 text-white cursor-pointer'
                      : 'text-slate-200 hover:bg-slate-800/60 cursor-pointer'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {option.code && (
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 text-slate-300 shrink-0">
                          {option.code}
                        </span>
                      )}
                      <span className="font-semibold truncate">{option.label}</span>
                      {isSelected && (
                        <Check
                          className="w-3.5 h-3.5 text-emerald-400 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    {option.badge && (
                      <span
                        className={`text-[10px] font-mono px-1.5 py-0.5 rounded border shrink-0 ${
                          BADGE_TONES[option.badgeTone || 'default']
                        }`}
                      >
                        {option.badge}
                      </span>
                    )}
                  </div>
                  {(option.group || option.sublabel) && (
                    <div className="text-[10px] text-slate-400 mt-0.5 truncate">
                      {[option.group, option.sublabel].filter(Boolean).join(' · ')}
                    </div>
                  )}
                </li>
              );
            })
          )}
        </ul>
      )}
    </div>
  );
};
