import { desktopKeyRepairText } from '@brain-ripple/contracts/desktop';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { installFakeDom, press } from './agent-thread/fake-dom.ts';
import type { FakeElement } from './agent-thread/fake-dom.ts';
import { DESKTOP_PROTOCOL } from './desktop-ipc.tsx';
import type { BuiltInBridge } from './desktop-settings.tsx';
import type { NotchView } from './notch.tsx';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => undefined) }));
const { invoke } = await import('@tauri-apps/api/core');
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { NotchSurface } = await import('./notch.tsx');

let bridge: BuiltInBridge | undefined;
let repairNeeded: boolean | undefined;
let view: NotchView;
let box: FakeElement;
let root: ReturnType<typeof createRoot> | undefined;
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const countLine = (number: number) => `${String(number)} 件工作進行中`;
const bar = () => box.querySelector('button[aria-label="展開 Brain Ripple 狀態"]');
const card = () => box.querySelector('section[aria-label="Brain Ripple 狀態"]');

beforeEach(() => {
  vi.useFakeTimers();
  bridge = { phase: 'running', running: 0 };
  repairNeeded = false;
  view = { expanded: false, content: 'full', has_notch: true, approve_here: true };
  const answer = (command: string): Promise<unknown> => {
    if (command === 'desktop_protocol') return Promise.resolve(DESKTOP_PROTOCOL);
    if (command === 'notch_view') return Promise.resolve(view);
    if (command === 'notch_expand') return Promise.resolve({ ...view, expanded: true });
    if (command === 'notch_report') return Promise.resolve(null);
    if (command === 'bridge_status' && bridge) return Promise.resolve(bridge);
    if (command === 'this_bridge' && repairNeeded !== undefined) {
      return Promise.resolve({ bridge_id: 'brg_fake', repair_needed: repairNeeded });
    }
    return Promise.reject(new Error('App command unavailable'));
  };
  vi.mocked(invoke).mockReset().mockImplementation(answer as typeof invoke);
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = undefined;
  box.parentNode?.removeChild(box);
  vi.useRealTimers();
});

async function open() {
  box = page.createElement('div');
  page.body.appendChild(box);
  const mounted = createRoot(box as unknown as Element);
  root = mounted;
  act(() => { mounted.render(<NotchSurface />); });
  await wait();
}

async function expand() {
  const button = bar();
  if (!button) throw new Error('collapsed notch missing');
  act(() => { press(button); });
  await wait();
}

test('an idle notch says pairing needs repair in both views', async () => {
  repairNeeded = true;
  await open();
  expect(bar()?.textContent).toBe(desktopKeyRepairText);
  await expand();
  expect(card()?.querySelector('p')?.textContent).toBe(desktopKeyRepairText);
});

test('the open notch picks up pairing trouble and its recovery on successive polls', async () => {
  await open();
  expect(bar()?.textContent).toBe('Brain Ripple');
  repairNeeded = true;
  await wait(2999);
  expect(bar()?.textContent).toBe('Brain Ripple');
  await wait(1);
  expect(bar()?.textContent).toBe(desktopKeyRepairText);
  repairNeeded = false;
  await wait(3000);
  expect(bar()?.textContent).toBe('Brain Ripple');
});

test('a failed notch pairing read keeps the repair note while the work count updates', async () => {
  bridge = { phase: 'running', running: 1 };
  repairNeeded = true;
  await open();
  await expand();
  expect(card()?.textContent).toContain(desktopKeyRepairText);
  expect(card()?.querySelector('p')?.textContent).toBe(countLine(1));
  bridge = { phase: 'running', running: 2 };
  repairNeeded = undefined;
  await wait(3000);
  expect(card()?.querySelector('p')?.textContent).toBe(countLine(2));
  expect(card()?.textContent).toContain(desktopKeyRepairText);
});

test('a failed notch work read still lets the pairing note appear', async () => {
  bridge = undefined;
  await open();
  expect(bar()?.textContent).toBe('Brain Ripple');
  repairNeeded = true;
  await wait(3000);
  expect(bar()?.textContent).toBe(desktopKeyRepairText);
});

test('a failed first notch pairing read does not show the repair note', async () => {
  repairNeeded = undefined;
  await open();
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'this_bridge')).toHaveLength(1);
  expect(bar()?.textContent).toBe('Brain Ripple');
});

test('a busy notch preserves the count and adds the repair note only when expanded', async () => {
  bridge = { phase: 'running', running: 2 };
  repairNeeded = true;
  await open();
  expect(bar()?.textContent).toBe(countLine(2));
  await expand();
  expect(card()?.querySelectorAll('p').map(line => line.textContent)).toEqual([countLine(2), desktopKeyRepairText]);
});

test('a damaged pairing token takes precedence over the repair note', async () => {
  bridge = { phase: 'token_damaged', running: 0 };
  repairNeeded = true;
  await open();
  expect(bar()?.textContent).toBe('配對權杖壞了，請清除後重新配對');
  await expand();
  expect(card()?.textContent).toContain('清除權杖');
  expect(card()?.textContent).not.toContain(desktopKeyRepairText);
});

test('the idle notch hides the repair note in both views during sharing', async () => {
  view = { ...view, content: 'count_only', approve_here: false };
  repairNeeded = true;
  await open();
  expect(bar()?.textContent).toBe('Brain Ripple');
  await expand();
  expect(card()?.querySelector('p')?.textContent).toBe('Brain Ripple');
  expect(card()?.textContent).not.toContain(desktopKeyRepairText);
});

test('the busy notch hides the extra repair line during sharing', async () => {
  view = { ...view, content: 'count_only', approve_here: false };
  bridge = { phase: 'running', running: 2 };
  repairNeeded = true;
  await open();
  expect(bar()?.textContent).toBe(countLine(2));
  await expand();
  expect(card()?.querySelector('p')?.textContent).toBe(countLine(2));
  expect(card()?.textContent).not.toContain(desktopKeyRepairText);
});
