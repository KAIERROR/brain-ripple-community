// A modal dialog for the people and access pages.
import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';

/** A modal dialog while it is on the page: the browser keeps the focus inside, and gives it back afterwards. */
export function Modal({ label, locked = false, onClose, children }: {
  label: string; locked?: boolean; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>('input:checked, [data-first]')?.focus();
    return () => { dialog?.close(); };
  }, []);
  return (
    <dialog ref={ref} className="people-dialog" aria-label={label}
      onCancel={event => { event.preventDefault(); if (!locked) onClose(); }}
      onClose={event => { if (!event.currentTarget.open) onClose(); }}>
      {children}
    </dialog>
  );
}
