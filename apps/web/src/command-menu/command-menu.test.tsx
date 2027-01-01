// The jump menu under the keyboard and the mouse. The window around it needs a real browser. FAKE data only.
import { act } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import type { Channel } from '@brain-ripple/contracts/chat';

import { FakeElement, button, installFakeDom, press, typeIn } from '../agent-thread/fake-dom.ts';
import type { MenuSource } from './menu-list.ts';

// The real one asks the page for more than this one has. The keys go through it in e2e/command-menu.spec.ts.
// A browser takes a box without a type as text. This page does not, and React hears typing only in a box of a known type.
vi.mock('../ui/input.tsx', () => ({ Input: (props: ComponentProps<'input'>) => <input type="text" {...props} /> }));
const page = installFakeDom();
// The shared button asks whether what it drew is an element.
Object.assign(page.defaultView as object, { HTMLElement: FakeElement });
Object.assign(globalThis, { HTMLElement: FakeElement });
const { createRoot } = await import('react-dom/client');
const { CommandPanel } = await import('./command-menu.tsx');

const time = '2026-12-11T00:00:00.000Z';
const channel = (id: string, name: string): Channel => ({
  id, tenant_id: 'tnt_bell', name, description: '', visibility: 'private', data_level: 'internal', unit: null, archived: false,
  created_by: 'usr_alice', created_at: time, updated_at: time, my_role: 'member', member_count: 3,
});
const base: MenuSource = {
  me: 'usr_alice', channels: [channel('chn_a', '週會甲'), channel('chn_b', '週會乙')], dms: [], members: new Map(), unread: new Map(),
  chatReading: 'ready', agents: [], agentsReading: 'ready', units: { status: 'ready', items: [] },
  can: {
    claimWork: false, manageMembers: false, invite: false, createChannel: false, browsePublic: false, createTeamAgent: false,
    createProject: false, createDepartment: false,
  },
};

let close = () => { /* set by open */ };
afterEach(() => { act(() => { close(); }); });

function open(over: Partial<MenuSource> = {}) {
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  const does = { onPick: vi.fn(), onRetry: vi.fn(), onCancel: vi.fn() };
  const render = (source: Partial<MenuSource>) => { act(() => { root.render(<CommandPanel source={{ ...base, ...source }} {...does} />); }); };
  render(over);
  const input = box.all(node => node.tagName === 'INPUT')[0];
  if (!input) throw new Error('no box to type in');
  input.focus();
  const rows = () => box.all(node => node.getAttribute('role') === 'option');
  return {
    box, input, rows, render, ...does,
    type: (text: string) => { act(() => { typeIn(input, text); }); },
    key: (name: string, more: { repeat?: boolean; isComposing?: boolean } = {}) => { act(() => { input.send('keydown', { key: name, ...more }); }); },
    /** The marked rows, which are also what a screen reader is told. */
    marked: () => {
      const marked = rows().filter(row => row.getAttribute('aria-selected') === 'true');
      expect(marked.map(row => row.getAttribute('id'))).toEqual([input.getAttribute('aria-activedescendant')]);
      return marked[0]?.textContent;
    },
  };
}

test('the arrows move the mark from the first row to the last and around; Enter opens the marked one', () => {
  const menu = open();
  menu.type('週會');
  const passed = [menu.marked(), ...['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp'].map(name => { menu.key(name); return menu.marked(); })];
  expect(passed).toEqual(['# 週會甲', '# 週會乙', '搜尋訊息：「週會」', '# 週會甲', '搜尋訊息：「週會」', '# 週會乙']);
  menu.key('Enter');
  expect(menu.onPick.mock.calls).toEqual([[{ view: 'channel', id: 'chn_b' }]]);
});

test('typing on marks the first row again', () => {
  const menu = open();
  menu.type('週');
  menu.key('ArrowDown');
  menu.type('週會');
  expect(menu.marked()).toBe('# 週會甲');
});

test('a row stays marked when another comes in before it', () => {
  const menu = open();
  menu.type('週會');
  menu.key('ArrowDown');
  menu.render({ channels: [channel('chn_new', '週會新'), ...base.channels] });
  expect(menu.marked()).toBe('# 週會乙');
});

test('a key for the input method picks nothing and moves nothing', () => {
  const menu = open();
  menu.type('週會');
  menu.key('ArrowDown', { isComposing: true });
  menu.key('Enter', { isComposing: true });
  expect(menu.marked()).toBe('# 週會甲');
  expect(menu.onPick).not.toHaveBeenCalled();
});

test('an Enter still held down from what opened the menu picks nothing', () => {
  const menu = open();
  menu.key('Enter', { repeat: true });
  expect(menu.onPick).not.toHaveBeenCalled();
  menu.key('Enter');
  expect(menu.onPick.mock.calls).toEqual([[{ view: 'home' }]]);
});

test('a press on a row opens it; 取消 closes the menu', () => {
  const menu = open();
  const shortcuts = menu.rows().find(row => row.textContent === '快捷鍵');
  act(() => { shortcuts?.send('click'); });
  expect(menu.onPick.mock.calls).toEqual([['shortcuts']]);
  act(() => { press(button(menu.box, '取消')); });
  expect(menu.onCancel).toHaveBeenCalledTimes(1);
});

test('a list that did not come says so and can be read again; the rest works, and the box has the focus', () => {
  const menu = open({ channels: [], chatReading: 'error', agentsReading: 'error' });
  expect(menu.box.textContent).toContain('頻道和私訊讀不到，其他項目照常可以用。');
  expect(menu.box.textContent).not.toContain('Agent 清單讀不到');
  menu.type('知識');
  expect(menu.box.textContent).toContain('Agent 清單讀不到，其他項目照常可以用。');
  expect(menu.rows().map(row => row.textContent)).toEqual(['知識庫', '搜尋訊息：「知識」']);
  act(() => { press(button(menu.box, '重試', 1)); });
  expect(menu.onRetry.mock.calls).toEqual([['agents']]);
  expect(page.activeElement).toBe(menu.input);
});

test('while a list is on its way its group says so, and nothing is said to be missing', () => {
  const menu = open({ channels: [], chatReading: 'loading' });
  menu.type('沒有這個');
  expect(menu.box.textContent).toContain('讀取中…');
  expect(menu.box.textContent).not.toContain('找不到');
  menu.render({ channels: [] });
  expect(menu.box.textContent).not.toContain('讀取中…');
  expect(menu.box.all(node => node.getAttribute('role') === 'status')[0]?.textContent).toBe('找不到「沒有這個」');
  expect(menu.rows().map(row => row.textContent)).toEqual(['搜尋訊息：「沒有這個」']);
});
