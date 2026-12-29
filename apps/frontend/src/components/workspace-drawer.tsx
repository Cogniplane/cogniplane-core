"use client";

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type Ref, type RefObject } from "react";
import { XIcon } from "lucide-react";

import { keepTabInside, makeBackgroundInert, tabbableWithin } from "../lib/inert-background";
import { Button } from "./ui/button";

export const WORKSPACE_DRAWER_BACKDROP = "fixed inset-0 z-[var(--z-modal-backdrop)] bg-black/50 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200";
export const WORKSPACE_DRAWER_SURFACE = "bg-popover text-popover-foreground shadow-lg";

export function WorkspaceDrawerBackdrop({
  backdropRef,
  onClose
}: {
  backdropRef: Ref<HTMLButtonElement>;
  onClose: () => void;
}) {
  // A tap outside the drawer closes it. Close in the drawer is the named
  // control, so this one stays out of Tab and the accessibility tree.
  return (
    <button
      ref={backdropRef}
      type="button"
      aria-hidden="true"
      tabIndex={-1}
      className={WORKSPACE_DRAWER_BACKDROP}
      onClick={onClose}
    />
  );
}

export function WorkspaceDrawerHeader({ title, titleId, closeLabel, closeRef, onClose, modal = true }: {
  title: string;
  titleId: string;
  closeLabel: string;
  closeRef: Ref<HTMLButtonElement>;
  onClose: () => void;
  modal?: boolean;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-outline-variant py-2 pl-4 pr-2">
      <h2 id={titleId} className="min-w-0 flex-1 text-base font-semibold text-on-surface">{title}</h2>
      <Button ref={closeRef} type="button" variant="ghost" size={modal ? "icon-lg" : "icon-sm"}
        aria-label={closeLabel} title={closeLabel} onClick={onClose}>
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

/**
 * Shared modal/inline drawer behavior for workspace side drawers:
 * - marks the rest of the page inert while modal
 * - focuses the close control when entering modal mode
 * - traps Tab inside the drawer (ignoring bubbled React portal events)
 * - restores focus when transitioning modal -> inline or closing
 * - closes on Escape (either via window listener when `onWindowKeyDown` or
 *   `windowEscape` is set, or via the container's `onKeyDown`).
 */
export function useModalDrawer({
  modal,
  open,
  containerRef,
  backdropRef,
  closeRef,
  fallbackFocusRef,
  onClose,
  windowEscape = false,
  restoreOnBodyWhenInline = false,
  matchesExtraCloseKey
}: {
  modal: boolean;
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  backdropRef: RefObject<HTMLButtonElement | null>;
  closeRef: RefObject<HTMLButtonElement | null>;
  fallbackFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** Listen on `window` for Escape (and `matchesExtraCloseKey`) instead of only inside the container. */
  windowEscape?: boolean;
  /** Restore focus to `fallbackFocusRef` even when closing an unfocused inline drawer. */
  restoreOnBodyWhenInline?: boolean;
  matchesExtraCloseKey?: (event: KeyboardEvent, container: HTMLElement | null) => boolean;
}) {
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const extraKeyRef = useRef(matchesExtraCloseKey);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
    extraKeyRef.current = matchesExtraCloseKey;
  });

  useEffect(() => {
    if (!modal) return;
    const container = containerRef.current;
    const active = document.activeElement;
    openerRef.current =
      active instanceof HTMLElement && active !== document.body && !container?.contains(active)
        ? active
        : fallbackFocusRef.current;
    const undo = makeBackgroundInert([container, backdropRef.current]);
    if (!container?.contains(document.activeElement)) closeRef.current?.focus();

    if (!windowEscape) return undo;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const extra = extraKeyRef.current?.(event, containerRef.current) ?? false;
      if (event.key !== "Escape" && !extra) return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      undo();
    };
  }, [modal, windowEscape, containerRef, backdropRef, closeRef, fallbackFocusRef]);

  const wasModal = useRef(modal);
  useEffect(() => {
    if (wasModal.current && !modal && open && document.activeElement === document.body) {
      const control = containerRef.current ? tabbableWithin(containerRef.current)[0] : null;
      (control ?? fallbackFocusRef.current)?.focus();
    }
    wasModal.current = modal;
  }, [modal, open, containerRef, fallbackFocusRef]);

  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) {
      const opener = openerRef.current;
      openerRef.current = null;
      const active = document.activeElement;
      const bodyFocus = active === null || active === document.body;
      const focusLost =
        Boolean(containerRef.current?.contains(active)) ||
        (bodyFocus && (Boolean(opener) || restoreOnBodyWhenInline));
      if (focusLost) {
        const target = opener?.isConnected ? opener : fallbackFocusRef.current;
        target?.focus();
      }
    }
    wasOpen.current = open;
  }, [open, containerRef, fallbackFocusRef, restoreOnBodyWhenInline]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    // Keys from a portal of a nested menu or dialog bubble here through React.
    // Their target is outside the drawer, so leave them alone.
    if (!modal || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
    if (!windowEscape && event.key === "Escape") {
      event.preventDefault();
      onCloseRef.current();
    } else if (event.key === "Tab") {
      keepTabInside(event, event.currentTarget);
    }
  };

  return { onKeyDown };
}
