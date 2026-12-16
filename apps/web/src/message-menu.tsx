import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

export interface MessageAction { label: string; danger?: boolean; onPick: () => void }

export function MessageMenu({ author, actions }: { author: string; actions: readonly MessageAction[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLSpanElement>(null);
  const items = () => [...list.current?.querySelectorAll('button') ?? []];
  useEffect(() => { if (open) items()[0]?.focus(); }, [open]);
  if (actions.length === 0) return null;
  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const all = items();
      const at = all.findIndex(item => item === document.activeElement);
      all[(at + (event.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
    }
  };
  return (
    <span className="more-menu" onKeyDown={onKeyDown}>
      <button ref={button} type="button" className="link" aria-haspopup="menu" aria-expanded={open}
        aria-label={'更多：' + author + ' 的訊息'} onClick={() => { setOpen(value => !value); }}>更多</button>
      {open && (
        <span ref={list} role="menu" aria-label={'更多：' + author + ' 的訊息'} className="more-menu-list">
          {actions.map(action => (
            <button key={action.label} type="button" role="menuitem" className={action.danger ? 'danger' : undefined}
              onClick={() => { setOpen(false); action.onPick(); }}>{action.label}</button>
          ))}
        </span>
      )}
    </span>
  );
}
