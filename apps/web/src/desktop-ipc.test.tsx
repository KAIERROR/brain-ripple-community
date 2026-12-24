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

test('outside the desktop app nothing is asked', async () => {
  inApp = false;
  expect(await desktopReady()).toBe('web');
  await expect(desktopInvoke('bridge_status')).rejects.toBeInstanceOf(DesktopMismatch);
  expect(invoke).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(<DesktopMismatchNotice ready="ready" />)).toBe('');
});
