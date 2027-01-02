// 「快捷鍵」: the keys that work now. Opened from the account menu, and opened and closed with its own shortcut.
import { useId } from 'react';

import { Modal } from './modal.tsx';
import { holdKey, shortcuts, useShortcut } from './shortcuts.ts';

/** An open dialog or panel has the person's attention: the shortcut does not open the list over it. The same for a box
 * with the class `confirm`: that one is part of the page and does not always have a role. */
const windowOpen = () => document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"], .confirm') !== null;

const groups = (): { name: string; rows: { label: string; keys: string[] }[] }[] => [
  { name: '通用', rows: [
    { label: shortcuts.menu.label, keys: [holdKey(), shortcuts.menu.key.toUpperCase()] },
    { label: shortcuts.list.label, keys: [holdKey(), shortcuts.list.key] },
    { label: '關掉視窗或選單', keys: ['Esc'] },
  ] },
  { name: '寫訊息', rows: [
    { label: '送出', keys: ['Enter'] },
    { label: '換行', keys: ['Shift', 'Enter'] },
    { label: '提及成員或 Agent', keys: ['@'] },
  ] },
  { name: '有些選單裡', rows: [
    { label: '上下移動', keys: ['↑', '↓'] },
    { label: '選取', keys: ['Enter'] },
  ] },
];

export function ShortcutList({ open, onOpen }: { open: boolean; onOpen: (open: boolean) => void }) {
  const id = useId();
  useShortcut('list', () => { if (open || !windowOpen()) onOpen(!open); });
  if (!open) return null;
  return (
    <Modal label="快捷鍵" onClose={() => { onOpen(false); }}>
      <div className="shortcut-list">
        <header>
          {/* The focus starts here: an Enter still held down from the account menu must not press the button. */}
          <h2 tabIndex={-1} data-first>快捷鍵</h2>
          <button type="button" className="icon-button" aria-label="關閉" onClick={() => { onOpen(false); }}>×</button>
        </header>
        {groups().map(({ name, rows }, at) => (
          <section key={name} aria-labelledby={id + String(at)}>
            <h3 id={id + String(at)}>{name}</h3>
            <dl>
              {rows.map(({ label, keys }) => (
                <div key={label}><dt>{label}</dt><dd>{keys.map(key => <kbd key={key}>{key}</kbd>)}</dd></div>
              ))}
            </dl>
          </section>
        ))}
        <p className="muted">核准、拒絕和停止沒有快捷鍵，要用按的。</p>
      </div>
    </Modal>
  );
}

export { windowOpen };
