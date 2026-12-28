import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { button, installFakeDom, press } from '../agent-thread/fake-dom.ts';
import type { FakeElement } from '../agent-thread/fake-dom.ts';
import { DESKTOP_PROTOCOL } from '../desktop-ipc.tsx';
import { createMockGrants } from './grants-api.ts';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
const { invoke } = await import('@tauri-apps/api/core');
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { DesktopHome } = await import('../desktop-home.tsx');
const { ThisMacSettings } = await import('./this-mac.tsx');

const repairNote = '這台 Mac 需要重新配對。配對好之前，「允許 AI 操作電腦」會一直關著。請從選單「Brain Ripple → 伺服器與桌面設定…」按「中斷配對」，再重新配對。';
let repairNeeded: boolean | undefined;
let settingsFail: boolean;
/** The switch as the App reads it back while the pairing works. */
let switchOn: boolean;
let box: FakeElement;
let root: ReturnType<typeof createRoot> | undefined;
const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command);
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  repairNeeded = false;
  settingsFail = false;
  switchOn = true;
  const answer = (command: string): Promise<unknown> => {
    if (command === 'desktop_protocol') return Promise.resolve(DESKTOP_PROTOCOL);
    if (command === 'this_bridge') {
      if (repairNeeded === undefined) return Promise.reject(new Error('pairing status unavailable'));
      return Promise.resolve({ bridge_id: 'brg_fake', repair_needed: repairNeeded });
    }
    if (command === 'computer_use_get') {
      if (settingsFail) return Promise.reject(new Error('settings unavailable'));
      return Promise.resolve({ apps: [], status: { supported: true, screen_recording: 'granted', accessibility: 'granted',
        enabled: repairNeeded === false && switchOn, browser: 'agent_profile' } });
    }
    if (command === 'bridge_status') return Promise.resolve({ phase: 'running', running: 0 });
    return Promise.reject(new Error('not in this fake'));
  };
  vi.mocked(invoke).mockReset().mockImplementation(answer);
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = undefined;
  box.parentNode?.removeChild(box);
  vi.useRealTimers();
});

async function open(serverPage = false) {
  box = page.createElement('div');
  page.body.appendChild(box);
  const mounted = createRoot(box as unknown as Element);
  root = mounted;
  act(() => { mounted.render(serverPage ? <ThisMacSettings grants={createMockGrants()} serverPage firstTab="computer" /> : <DesktopHome />); });
  await wait();
}

function toggle() {
  const input = box.all(node => node.getAttribute('role') === 'switch')[0];
  if (!input) throw new Error('Computer Use switch missing');
  return input;
}

test('the App settings explain pairing trouble on the first read', async () => {
  repairNeeded = true;
  await open();
  expect(box.textContent).toContain(repairNote);
});

test('the server Computer Use tab explains pairing trouble on the first read', async () => {
  repairNeeded = true;
  await open(true);
  expect(box.textContent).toContain(repairNote);
  expect(calls('computer_use_get')).toHaveLength(0);
});

test('open App settings show pairing trouble on the next three-second read', async () => {
  await open();
  expect(box.textContent).not.toContain(repairNote);
  repairNeeded = true;
  await wait(2999);
  expect(calls('this_bridge')).toHaveLength(1);
  expect(box.textContent).not.toContain(repairNote);
  await wait(1);
  expect(box.textContent).toContain(repairNote);
});

test('the open server Computer Use tab shows pairing trouble on the next three-second read', async () => {
  await open(true);
  expect(box.textContent).not.toContain(repairNote);
  repairNeeded = true;
  await wait(3000);
  expect(box.textContent).toContain(repairNote);
  expect(calls('computer_use_get')).toHaveLength(0);
});

test('the server Computer Use tab clears the note on the next read after pairing is fixed', async () => {
  repairNeeded = true;
  await open(true);
  expect(box.textContent).toContain(repairNote);
  repairNeeded = false;
  await wait(3000);
  expect(box.textContent).not.toContain(repairNote);
  expect(calls('computer_use_get')).toHaveLength(0);
});

test('the App reloads the switch from the App on both pairing changes', async () => {
  await open();
  const reads = calls('computer_use_get').length;
  expect(toggle().checked).toBe(true);
  repairNeeded = true;
  await wait(3000);
  expect(toggle().checked).toBe(false);
  expect(calls('computer_use_get')).toHaveLength(reads + 1);
  repairNeeded = false;
  await wait(3000);
  expect(toggle().checked).toBe(true);
  expect(calls('computer_use_get')).toHaveLength(reads + 2);
});

test('settings read again after a pairing change replace the error of a failed first read', async () => {
  settingsFail = true;
  await open();
  expect(box.textContent).toContain('settings unavailable');
  settingsFail = false;
  repairNeeded = true;
  await wait(3000);
  expect(toggle().checked).toBe(false);
  expect(box.textContent).not.toContain('settings unavailable');
});

test('the App switch is disabled during repair and usable again once paired', async () => {
  repairNeeded = true;
  await open();
  expect(toggle().disabled).toBe(true);
  repairNeeded = false;
  await wait(3000);
  expect(toggle().disabled).toBe(false);
});

/** Presses the switch while it is off, so the question before it is turned on is open. */
async function askToTurnOn() {
  const input = toggle();
  input.checked = true;
  press(input);
  await wait();
  button(box, '確定打開');
}

test('the open question before turning the switch on closes when pairing trouble starts', async () => {
  switchOn = false;
  await open();
  await askToTurnOn();
  repairNeeded = true;
  await wait(3000);
  expect(box.textContent).toContain(repairNote);
  expect(box.textContent).not.toContain('確定打開');
  expect(calls('computer_use_set')).toHaveLength(0);
});

test('once paired again the question comes back only after another press on the switch', async () => {
  switchOn = false;
  await open();
  await askToTurnOn();
  repairNeeded = true;
  await wait(3000);
  repairNeeded = false;
  await wait(3000);
  expect(box.textContent).not.toContain(repairNote);
  expect(box.textContent).not.toContain('確定打開');
  await askToTurnOn();
  expect(calls('computer_use_set')).toHaveLength(0);
});

test('a failed first pairing read does not show a note', async () => {
  repairNeeded = undefined;
  await open(true);
  expect(calls('this_bridge')).toHaveLength(1);
  expect(box.textContent).not.toContain(repairNote);
});

test('a failed later pairing read keeps the last note', async () => {
  repairNeeded = true;
  await open(true);
  expect(box.textContent).toContain(repairNote);
  repairNeeded = undefined;
  await wait(3000);
  expect(calls('this_bridge')).toHaveLength(2);
  expect(box.textContent).toContain(repairNote);
});
