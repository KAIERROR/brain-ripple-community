import { useEffect } from 'react';
import type { KeyboardEvent, RefObject } from 'react';

/** A small menu opened from a button: the first item takes the focus, the arrows move through the items, Escape closes. */
export function useMenuKeys(open: boolean, close: () => void, list: RefObject<HTMLElement | null>) {
  const items = () => [...list.current?.querySelectorAll<HTMLElement>('button, input') ?? []];
  useEffect(() => { if (open) items()[0]?.focus(); }, [open]);
  return (event: KeyboardEvent) => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !(event.target instanceof HTMLInputElement)) {
      event.preventDefault();
      const all = items();
      const at = all.findIndex(item => item === document.activeElement);
      all[(at + (event.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
    }
  };
}
