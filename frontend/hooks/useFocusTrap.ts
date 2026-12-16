"use client";

/**
 * useFocusTrap — minimal, dependency-free focus trap for modal dialogs
 * (M5 polish; shared by DocumentDetailModal and LLMSettingsModal).
 *
 * While mounted it confines Tab / Shift+Tab navigation to `containerRef`
 * (cycling between the first and last focusable element), and on unmount it
 * restores focus to the element that had focus when the trap was activated —
 * in practice the trigger that opened the modal (e.g. the gear button).
 *
 * The modal components are only mounted while open, so "mounted" means
 * "open": activation happens on mount, restoration on unmount. Moving focus
 * INTO the dialog on open stays the caller's responsibility (both modals
 * focus their close button). Escape handling also stays with the caller.
 */

import { useEffect, type RefObject } from "react";

/** Selector for elements reachable by Tab navigation. */
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/**
 * Focusable elements inside `container`, in DOM order. Disabled controls and
 * `tabindex="-1"` elements are excluded by the selector; elements hidden with
 * the `hidden` attribute are filtered out here (no layout-based checks: they
 * are unreliable in jsdom).
 */
function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((element) => !element.hidden);
}

export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    // Remember the opener (trigger button) so focus can be restored on close.
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") {
        return;
      }
      const container = containerRef.current;
      if (container === null) {
        return;
      }
      const focusable = focusableElements(container);
      if (focusable.length === 0) {
        // Nothing to tab through: keep focus inside the dialog.
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (!(active instanceof HTMLElement) || !container.contains(active)) {
        // Focus escaped the trap (or sits on <body>): pull it back in.
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      // Restore focus to the opener, if it is still in the DOM (the trigger
      // row may have been removed — e.g. the document was deleted).
      if (previouslyFocused !== null && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [containerRef]);
}