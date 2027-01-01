import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

const invoke = vi.fn();
let inApp = true;
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) as unknown, isTauri: () => inApp }));

const { DESKTOP_PROTOCOL, DesktopMismatch, DesktopMismatchNotice, desktopInvoke, desktopReady, resetDesktopReady } =
  await import('./desktop-ipc.tsx');

afterEach(() => { invoke.mockReset(); inApp = true; resetDesktopReady(); });

const answer = (version: unknown) => {
  invoke.mockImplementation((command: string) =>
    command === 'desktop_protocol' ? (version instanceof Error ? Promise.reject(version) : Promise.resolve(version))
      : Promise.resolve('ok'));
};

test('the same version: calls go through, the version is asked once', async () => {
  answer(DESKTOP_PROTOCOL);
  expect(await desktopInvoke('bridge_status')).toBe('ok');
  expect(await desktopInvoke('engine_status', { engine: 'claude' })).toBe('ok');
  expect(invoke.mock.calls).toEqual([['desktop_protocol', { page: DESKTOP_PROTOCOL }], ['bridge_status', undefined], ['engine_status', { engine: 'claude' }]]);
});

test.each([
  [DESKTOP_PROTOCOL - 1, 'update_app', '桌面版需要更新'],
  [DESKTOP_PROTOCOL + 1, 'update_server', '請管理者更新伺服器'],
  [new Error('command desktop_protocol not found'), 'update_app', '桌面版需要更新'],
  ['1', 'update_app', '桌面版需要更新'],
])('a different version (%s): no command is called, the page says which side to update', async (version, ready, text) => {
  answer(version);
  expect(await desktopReady()).toBe(ready);
  await expect(desktopInvoke('bridge_connect', { token: 'brb_secret' })).rejects.toBeInstanceOf(DesktopMismatch);
  expect(invoke.mock.calls).toEqual([['desktop_protocol', { page: DESKTOP_PROTOCOL }]]);
  expect(renderToStaticMarkup(<DesktopMismatchNotice ready={ready as 'update_app'} />)).toContain(text);
});

test('the page and the desktop app built from the same source have the same version', () => {
  const source = readFileSync(new URL('../../desktop/src-tauri/src/server.rs', import.meta.url), 'utf8');
  expect(/^pub const DESKTOP_PROTOCOL: u32 = (\d+);$/m.exec(source)?.[1]).toBe(String(DESKTOP_PROTOCOL));
});

test('an app from before it could confirm a prepared change is told to update, and is not asked to confirm one', async () => {
  answer(11);
  expect(await desktopReady()).toBe('update_app');
  await expect(desktopInvoke('desktop_confirm', { fields: { kind: 'change_draft', id: 'chd_1', answer: 'apply' } })).rejects.toBeInstanceOf(DesktopMismatch);
  expect(invoke.mock.calls.map(([command]) => command as string)).toEqual(['desktop_protocol']);
});

test('an app from before a tool could be allowed for a whole conversation is told to update', async () => {
  answer(12);
  expect(await desktopReady()).toBe('update_app');
});

test('an app from before the folders came without waiting for each of them is told to update', async () => {
  answer(13);
  expect(await desktopReady()).toBe('update_app');
});

test('outside the desktop app nothing is asked', async () => {
  inApp = false;
  expect(await desktopReady()).toBe('web');
  await expect(desktopInvoke('bridge_status')).rejects.toBeInstanceOf(DesktopMismatch);
  expect(invoke).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(<DesktopMismatchNotice ready="ready" />)).toBe('');
});
