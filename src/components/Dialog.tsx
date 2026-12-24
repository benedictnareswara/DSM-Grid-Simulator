"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * A modal on the browser's own <dialog>, which keeps focus inside, closes on Escape and gives focus
 * back to whatever opened it. Render it only while it is open.
 */
export function Dialog({
  label,
  variant = "modal",
  onClose,
  children,
}: {
  label: string;
  /** "panel" slides in from the right edge, for a form too big for a box. */
  variant?: "modal" | "panel";
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  // A layout effect, so close() runs while the element is still in the page and can return focus.
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const block = variant === "panel" ? "ds-sheet-panel" : "ds-modal";
  return (
    <dialog
      ref={ref}
      className={block}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // The scrim only, and on mousedown: a drag that ends outside a field is not a dismissal.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={variant === "panel" ? "ds-sheet-panel__body" : "ds-modal__panel"}>{children}</div>
    </dialog>
  );
}
