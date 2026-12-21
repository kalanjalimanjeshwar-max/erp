import { useEffect, useRef } from 'react';
import type React from 'react';

export interface UseVoucherKeyboardNavigationOptions {
  isOpen: boolean;
  containerRef: React.RefObject<HTMLElement | null>;
  formRef: React.RefObject<HTMLFormElement | null>;
  onClose: () => void;
  disableEscapeClose?: boolean;
  isSubmitting?: boolean;
  submitDisabled?: boolean;
  canSubmit?: boolean;
  onShortcutSubmit?: () => void;
}

const FOCUSABLE_SELECTOR = [
  'input:not([type="hidden"]):not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'button:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"]):not([disabled])',
].join(', ');

const FIELD_SELECTOR = [
  'input:not([type="hidden"]):not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
].join(', ');

function isElementVisible(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.tabIndex < 0) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return true;
}

function getVisibleElements(root: HTMLElement, selector: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(isElementVisible);
}

/**
 * Helper to move focus predictably to a specific voucher line-item grid cell
 * (e.g., after adding or deleting a row so focus is never lost).
 */
export function focusVoucherGridCell(
  container: HTMLElement | null,
  rowIndex: number,
  colIndex = 0
): void {
  if (!container) return;
  const run = () => {
    const exact = container.querySelector<HTMLElement>(
      `[data-grid-row="${rowIndex}"][data-grid-col="${colIndex}"]:not([disabled])`
    );
    if (exact) {
      exact.focus();
      return;
    }
    const rowFallback = container.querySelector<HTMLElement>(
      `[data-grid-row="${rowIndex}"]:not([disabled])`
    );
    if (rowFallback) {
      rowFallback.focus();
    }
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(run);
  } else {
    setTimeout(run, 0);
  }
}

/**
 * Shared Tally-grade keyboard navigation hook for TallyVoucherEntryModal:
 * - Initial focus management when modal opens + focus restoration on close
 * - Tab / Shift+Tab modal focus containment without external keyboard traps
 * - Enter field-to-field advance (preserving textarea newlines, buttons, and open comboboxes)
 * - ArrowUp / ArrowDown navigation between line-item grid rows (without interfering with comboboxes or textareas)
 * - Ctrl+Enter (or Cmd+Enter) safe submit respecting validity, permissions, and double-submit guard
 * - Layered Escape dismissal (closes topmost active dropdown or secondary modal before main modal)
 * - Explicitly does NOT hijack Ctrl+A (preserves standard Select All)
 */
export function useVoucherKeyboardNavigation({
  isOpen,
  containerRef,
  formRef,
  onClose,
  disableEscapeClose = false,
  isSubmitting = false,
  submitDisabled = false,
  canSubmit = true,
  onShortcutSubmit,
}: UseVoucherKeyboardNavigationOptions): void {
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const submitLockRef = useRef(false);

  // Sync submit lock with React submitting state
  useEffect(() => {
    if (!isSubmitting) {
      submitLockRef.current = false;
    }
  }, [isSubmitting]);

  // Move focus into the modal on open, and restore focus on close
  useEffect(() => {
    if (!isOpen) {
      const prev = previouslyFocusedRef.current;
      previouslyFocusedRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        prev.focus();
      }
      return;
    }

    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;

    const focusFirstField = () => {
      const formEl = formRef.current;
      const rootEl = formEl || containerRef.current;
      if (!rootEl) return;

      // Avoid stealing focus if focus is already inside the modal
      if (document.activeElement && rootEl.contains(document.activeElement)) {
        return;
      }

      const explicitTarget = rootEl.querySelector<HTMLElement>(
        '[data-voucher-autofocus="true"]:not([disabled])'
      );
      if (explicitTarget && isElementVisible(explicitTarget)) {
        explicitTarget.focus();
        return;
      }

      const fields = getVisibleElements(rootEl, FIELD_SELECTOR);
      if (fields.length > 0) {
        fields[0].focus();
        return;
      }

      const fallbackFocusables = getVisibleElements(rootEl, FOCUSABLE_SELECTOR);
      if (fallbackFocusables.length > 0) {
        fallbackFocusables[0].focus();
      }
    };

    let rafId: number | null = null;
    if (typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(focusFirstField);
    } else {
      focusFirstField();
    }

    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [isOpen, containerRef, formRef]);

  // Unified keydown handler (window-level Escape + container-level shortcuts/navigation)
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const container = containerRef.current;
      const form = formRef.current;
      if (!container) return;

      const target = event.target as HTMLElement | null;
      const isEventInsideModal = Boolean(target && container.contains(target));

      // 1. Escape: respect topmost open dropdown or secondary modal before closing main modal
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        if (disableEscapeClose || isSubmitting) return;
        const hasOpenCombobox = Boolean(
          container.querySelector('[data-combobox-open="true"]')
        );
        if (hasOpenCombobox) return;
        event.preventDefault();
        onClose();
        return;
      }

      // Remaining shortcuts only apply when focus/event is inside this modal (and not in a secondary modal)
      if (!isEventInsideModal || disableEscapeClose) return;

      // 2. Ctrl+Enter / Cmd+Enter: safe form submission when valid & permitted
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();

        if (isSubmitting || submitDisabled || !canSubmit || submitLockRef.current) {
          return;
        }

        if (onShortcutSubmit) {
          submitLockRef.current = true;
          onShortcutSubmit();
          return;
        }

        if (form) {
          const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
          if (submitBtn && submitBtn.disabled) {
            return;
          }
          submitLockRef.current = true;
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit(submitBtn || undefined);
          } else if (submitBtn) {
            submitBtn.click();
          } else {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          }
          // Release synchronous lock on next tick if validation blocked submission without setting isSubmitting
          setTimeout(() => {
            submitLockRef.current = false;
          }, 0);
        }
        return;
      }

      // 3. Tab / Shift+Tab: keep focus cycling cleanly inside modal dialog
      if (event.key === 'Tab') {
        const focusables = getVisibleElements(container, FOCUSABLE_SELECTOR);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (event.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !container.contains(active)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }

      // 4. ArrowUp / ArrowDown: navigate across voucher line-item grid rows (same column)
      if (
        (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        target
      ) {
        if (event.defaultPrevented) return;
        // Never interfere with multiline textareas, comboboxes, or native selects
        const tag = target.tagName;
        if (tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (target.getAttribute('data-voucher-combobox') === 'true') return;

        const rowAttr = target.getAttribute('data-grid-row');
        const colAttr = target.getAttribute('data-grid-col');
        if (rowAttr !== null && colAttr !== null && form) {
          const currentRow = Number.parseInt(rowAttr, 10);
          const currentCol = Number.parseInt(colAttr, 10);
          if (!Number.isNaN(currentRow) && !Number.isNaN(currentCol)) {
            const nextRow = event.key === 'ArrowDown' ? currentRow + 1 : currentRow - 1;
            const nextCell = form.querySelector<HTMLElement>(
              `[data-grid-row="${nextRow}"][data-grid-col="${currentCol}"]:not([disabled])`
            );
            if (nextCell && isElementVisible(nextCell)) {
              event.preventDefault();
              nextCell.focus();
            }
          }
        }
        return;
      }

      // 5. Enter: advance to next logical field (preserving textarea, buttons, and open comboboxes)
      if (
        event.key === 'Enter' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        target &&
        form
      ) {
        if (event.defaultPrevented) return;
        const tag = target.tagName;

        // Preserve multiline entry in textareas and normal click on buttons/links
        if (tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A') return;

        // Open combobox consumes Enter to confirm its selection
        if (target.getAttribute('data-combobox-open') === 'true') return;

        if (tag === 'INPUT' || tag === 'SELECT') {
          event.preventDefault();
          const fields = getVisibleElements(form, FIELD_SELECTOR);
          const currentIdx = fields.indexOf(target);
          if (currentIdx >= 0 && currentIdx < fields.length - 1) {
            fields[currentIdx + 1].focus();
          } else {
            // At the final field, move focus to the primary submit button if enabled (do NOT auto-submit)
            const submitBtn = form.querySelector<HTMLButtonElement>(
              'button[type="submit"]:not([disabled])'
            );
            if (submitBtn && isElementVisible(submitBtn)) {
              submitBtn.focus();
            }
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isOpen,
    containerRef,
    formRef,
    onClose,
    disableEscapeClose,
    isSubmitting,
    submitDisabled,
    canSubmit,
    onShortcutSubmit,
  ]);
}
