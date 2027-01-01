// The jump menu: type part of a name, pick a row with the arrows or the mouse, and the page opens.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { searchLimits } from '@brain-ripple/contracts/search';

import { imeComposing } from '../mentions.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../ui/input-group.tsx';
import { Item } from '../ui/item.tsx';
import { Skeleton } from '../ui/skeleton.tsx';
import { menuList } from './menu-list.ts';
import type { MenuEntry, MenuSource, MenuTarget } from './menu-list.ts';

const missingText = {
  chat: '頻道和私訊讀不到，其他項目照常可以用。',
  agents: 'Agent 清單讀不到，其他項目照常可以用。',
} as const;

export interface CommandPanelProps {
  source: MenuSource;
  onPick: (to: MenuTarget) => void;
  onRetry: (what: keyof typeof missingText) => void;
  onCancel: () => void;
}

/** What is inside the window. The focus stays in the box: the arrows move the marked row, Enter opens it. */
export function CommandPanel({ source, onPick, onRetry, onCancel }: CommandPanelProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [typed, setTyped] = useState('');
  // Kept by its key: a row stays marked when a message or a list comes in and moves it.
  const [marked, setMarked] = useState('');
  const { groups, search, missing, nothing } = menuList(source, typed);
  const rows = [...groups.flatMap(({ entries }) => entries), ...search ? [search] : []];
  const at = Math.max(0, rows.findIndex(({ key }) => key === marked));
  const current = rows[at];
  const currentKey = current?.key;
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [currentKey]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (imeComposing(event)) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setMarked(rows[(at + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.key ?? '');
    } else if (event.key === 'Enter') {
      event.preventDefault();
      // Held down since the button that opened the menu, it is not meant for a row.
      if (!event.repeat && current) onPick(current.to);
    }
  };
  const rowId = (key: string) => id + key;
  const row = (entry: MenuEntry) => (
    <Item key={entry.key} id={rowId(entry.key)} role="option" aria-selected={entry.key === currentKey} size="xs"
      className="min-h-9 cursor-pointer flex-nowrap aria-selected:bg-muted max-[741px]:min-h-11"
      onMouseDown={event => { event.preventDefault(); }}
      onMouseMove={() => { setMarked(entry.key); }}
      onClick={() => { onPick(entry.to); }}>
      <span className="min-w-0 flex-1 truncate" title={entry.label}>{entry.label}</span>
      {entry.hint && <span className="max-w-[40%] shrink-0 truncate text-muted-foreground">{entry.hint}</span>}
    </Item>
  );
  return <>
    <div className="flex items-center gap-2">
      <InputGroup className="max-[741px]:h-11">
        <InputGroupAddon>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" />
          </svg>
        </InputGroupAddon>
        <InputGroupInput ref={input} role="combobox" aria-expanded aria-controls={id + 'list'} aria-autocomplete="list"
          aria-activedescendant={currentKey === undefined ? undefined : rowId(currentKey)} aria-label="跳到頁面、Agent、頻道或私訊"
          placeholder="跳到頁面、Agent、頻道或私訊" autoComplete="off" spellCheck={false} maxLength={searchLimits.query} value={typed}
          onChange={event => { setTyped(event.currentTarget.value); setMarked(''); }} onKeyDown={onKeyDown} />
      </InputGroup>
      <Button variant="ghost" className="h-11 min-[741px]:hidden" onClick={onCancel}>取消</Button>
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
      {missing.map(what => (
        <p key={what} role="alert" className="flex flex-wrap items-center gap-2 px-2.5 text-destructive">
          {missingText[what]}
          {/* The button goes away with the message, so the box takes the focus. */}
          <Button variant="outline" size="sm" onClick={() => { input.current?.focus(); onRetry(what); }}>重試</Button>
        </p>
      ))}
      <p role="status" className="px-2.5 text-muted-foreground empty:hidden">{nothing ? `找不到「${typed.trim()}」` : ''}</p>
      <div ref={list} id={id + 'list'} role="listbox" aria-label="可以跳到的地方" className="flex flex-col gap-2">
        {groups.map(({ name, entries, more, loading }) => (
          <div key={name} role="group" aria-label={name}>
            <div aria-hidden="true" className="px-2.5 py-1 text-xs text-muted-foreground">{name}</div>
            {entries.map(row)}
            {loading && (
              <div className="flex flex-col gap-2 px-2.5 py-2 text-muted-foreground">
                讀取中…<Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-1/3" />
              </div>
            )}
            {more > 0 && <div className="px-2.5 py-1 text-xs text-muted-foreground">還有 {more} 個，多打幾個字</div>}
          </div>
        ))}
        {search && row(search)}
      </div>
    </div>
    <p aria-hidden="true" className="flex gap-4 text-xs text-muted-foreground max-[741px]:hidden">
      <span>↑↓ 移動</span><span>Enter 開啟</span><span>Esc 關閉</span>
    </p>
  </>;
}

/** The window around it, the whole screen on a phone. Closed without a pick, the focus goes back to where it was. */
export function CommandMenu({ open, onOpen, onPick, ...panel }: Omit<CommandPanelProps, 'onCancel'> & {
  open: boolean; onOpen: (open: boolean) => void;
}) {
  // The window is made at the first opening, and stays from then on so that closing can give the focus back.
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const before = useRef<Element>(null);
  const picked = useRef(false);
  // Runs before the window takes the focus.
  useLayoutEffect(() => {
    if (!open) return;
    before.current = document.activeElement;
    picked.current = false;
  }, [open]);
  if (!opened) return null;
  const pick = (to: MenuTarget) => {
    // A picked page does not give the focus back: an Enter held a moment too long would press the button that had it.
    picked.current = true;
    // The list of shortcuts opens over the same page, and gives the focus back to what has it now.
    if (to === 'shortcuts' && before.current instanceof HTMLElement) before.current.focus();
    onOpen(false);
    onPick(to);
  };
  return (
    <Dialog open={open} onOpenChange={next => { onOpen(next); }}>
      <DialogContent showCloseButton={false} finalFocus={() => !picked.current} className={'top-[12svh] max-h-[76svh] translate-y-0 gap-3 p-3 '
        + 'max-[741px]:top-0 max-[741px]:left-0 max-[741px]:h-dvh max-[741px]:max-h-none max-[741px]:w-full max-[741px]:max-w-none '
        + 'max-[741px]:translate-x-0 max-[741px]:rounded-none max-[741px]:border-0'}>
        <DialogTitle className="sr-only">跳到頁面或對話</DialogTitle>
        <CommandPanel {...panel} onCancel={() => { onOpen(false); }} onPick={pick} />
      </DialogContent>
    </Dialog>
  );
}

