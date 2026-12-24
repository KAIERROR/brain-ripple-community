// The shortcuts of the whole app: which key press is one, when it does nothing, and the list of them. FAKE data only.
import { act, useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { button, installFakeDom, press } from './agent-thread/fake-dom.ts';
import type { KeyPress } from './shortcuts.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { Rail } = await import('./nav/rail.tsx');
const { ShortcutList } = await import('./shortcut-list.tsx');
const { pressesShortcut } = await import('./shortcuts.ts');

const mac = () => { vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }); };
const windows = () => { vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }); };

let close = () => { /* set by show */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; vi.unstubAllGlobals(); });

function show(what: ReactNode) {
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  act(() => { root.render(what); });
  return box;
}

const key = (over: Partial<KeyPress>): KeyPress => ({
  key: '/', code: 'Slash', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, keyCode: 191, ...over,
});

describe('which key press is a shortcut', () => {
  test('⌘ and the key on a Mac, Ctrl and the key elsewhere, and no other key held', () => {
    const held = [{}, { metaKey: true }, { ctrlKey: true }, { metaKey: true, ctrlKey: true }];
    mac();
    expect(held.map(keys => pressesShortcut(key(keys), '/'))).toEqual([false, true, false, false]);
    expect(pressesShortcut(key({ metaKey: true, shiftKey: true }), '/')).toBe(false);
    expect(pressesShortcut(key({ metaKey: true, altKey: true }), '/')).toBe(false);
    windows();
    expect(held.map(keys => pressesShortcut(key(keys), '/'))).toEqual([false, false, true, false]);
  });

  test('a keyboard that writes another script there: the place of the key counts', () => {
    windows();
    expect(pressesShortcut(key({ ctrlKey: true, key: 'ㄥ' }), '/')).toBe(true);
    expect(pressesShortcut(key({ ctrlKey: true, key: 'ㄜ', code: 'KeyK' }), 'k')).toBe(true);
    expect(pressesShortcut(key({ ctrlKey: true, key: 'Л', code: 'KeyK' }), 'k')).toBe(true);
    expect(pressesShortcut(key({ ctrlKey: true, key: 'ㄥ', code: 'KeyK' }), '/')).toBe(false);
  });

  test('a keyboard that writes Latin letters: what the key writes counts, not its place', () => {
    windows();
    expect(pressesShortcut(key({ ctrlKey: true, key: 'k', code: 'KeyV' }), 'k')).toBe(true);
    expect(pressesShortcut(key({ ctrlKey: true, key: '-' }), '/')).toBe(false);
  });

  test('a key for the input method is none, by either sign of it', () => {
    windows();
    expect(pressesShortcut(key({ ctrlKey: true, isComposing: true }), '/')).toBe(false);
    expect(pressesShortcut(key({ ctrlKey: true, keyCode: 229 }), '/')).toBe(false);
  });

  test('a keydown that no key made is none', () => {
    windows();
    expect(pressesShortcut({ type: 'keydown' } as unknown as KeyPress, '/')).toBe(false);
  });
});

describe('the list of shortcuts', () => {
  function Page({ children }: { children?: ReactNode }) {
    const [open, setOpen] = useState(false);
    return <><input />{children}<ShortcutList open={open} onOpen={setOpen} /></>;
  }
  /** The / key where the focus is, with Ctrl unless told otherwise. False when the page kept it from the browser. */
  const slash = ({ ctrlKey = true, repeat = false } = {}) => {
    let left = true;
    act(() => { left = page.activeElement.send('keydown', { ...key({ ctrlKey }), repeat }); });
    return left;
  };
  const list = () => page.querySelector('dialog[open]');

  test('its shortcut opens it, also from a box that is being typed in, and closes it; a held key does it once', () => {
    windows();
    const box = show(<Page />);
    box.all(node => node.tagName === 'INPUT')[0]?.focus();
    expect(slash({ ctrlKey: false })).toBe(true);
    expect(list()).toBeNull();
    expect(slash()).toBe(false);
    expect(list()?.getAttribute('aria-label')).toBe('快捷鍵');
    slash({ repeat: true });
    expect(list()).not.toBeNull();
    slash();
    expect(list()).toBeNull();
  });

  test('its × closes it, and the focus starts on its title', () => {
    windows();
    const box = show(<Page />);
    slash();
    expect([page.activeElement.tagName, page.activeElement.textContent]).toEqual(['H2', '快捷鍵']);
    act(() => { press(button(box, '×')); });
    expect(list()).toBeNull();
  });

  test.each([
    ['a question', <div key="question" role="alertdialog" />],
    ['a panel', <div key="panel" role="dialog" />],
    ['another window', <dialog key="window" open aria-label="申請" />],
  ])('does not open over %s', (_what, shown) => {
    windows();
    const box = show(<Page>{shown}</Page>);
    slash();
    expect(box.textContent).not.toContain('快捷鍵');
  });

  test.each([['⌘', mac], ['Ctrl', windows]])('says every key that works, with %s on this computer', (hold, computer) => {
    computer();
    const box = show(<ShortcutList open onOpen={vi.fn()} />);
    expect(box.all(node => node.tagName === 'H3').map(node => node.textContent)).toEqual(['通用', '寫訊息', '選單裡']);
    const rows = box.all(node => node.tagName === 'DL').flatMap(group => group.all(node => node.tagName === 'DIV'))
      .map(row => row.all(node => ['DT', 'KBD'].includes(node.tagName)).map(node => node.textContent));
    expect(rows).toEqual([
      ['打開快捷鍵清單', hold, '/'], ['關掉視窗或選單', 'Esc'],
      ['送出', 'Enter'], ['換行', 'Shift', 'Enter'], ['提及成員或 Agent', '@'],
      ['上下移動', '↑', '↓'], ['選取', 'Enter'],
    ]);
    expect(box.textContent).toContain('核准、拒絕和停止沒有快捷鍵，要用按的。');
  });
});

test('the account menu has 「快捷鍵」 above 「登出」; it closes the menu and leaves the focus on the avatar', () => {
  const shortcuts = vi.fn();
  const signOut = vi.fn();
  const box = show(<Rail pins={['home', 'agents', 'chat']} section="home" moreOpen={false} counts={{}} running={0} quotaOut={false}
    userName="Alice" signingOut={false} stop={null} onCategory={vi.fn()} onHome={vi.fn()} onMore={vi.fn()} onSettings={vi.fn()}
    onRunStatus={vi.fn()} onShortcuts={shortcuts} onSignOut={signOut} />);
  act(() => { press(button(box, 'A')); });
  const menu = box.all(node => node.getAttribute('class') === 'account-menu')[0];
  expect(menu?.all(node => node.tagName === 'BUTTON').map(node => node.textContent)).toEqual(['快捷鍵', '登出']);
  act(() => { press(button(box, '快捷鍵')); });
  expect(shortcuts).toHaveBeenCalledTimes(1);
  expect(signOut).not.toHaveBeenCalled();
  expect(box.textContent).not.toContain('登出');
  expect(page.activeElement.getAttribute('aria-label')).toBe('帳號：Alice');
});
