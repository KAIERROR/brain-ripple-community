import { readFileSync } from 'node:fs';

import { desktopError } from '@brain-ripple/contracts/desktop';
import { afterEach, expect, test, vi } from 'vitest';

const invoke = vi.fn();
const { DESKTOP_PROTOCOL } = await import('../desktop-ipc.tsx');
let appProtocol = DESKTOP_PROTOCOL;
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, ...args: unknown[]) => command === 'desktop_protocol' ? Promise.resolve(appProtocol) : invoke(command, ...args) as unknown,
  isTauri: () => true }));

const { DesktopFailure, tauriDesktop } = await import('./desktop-api.ts');
const { DesktopMismatch, resetDesktopReady } = await import('../desktop-ipc.tsx');

afterEach(() => { invoke.mockReset(); appProtocol = DESKTOP_PROTOCOL; resetDesktopReady(); });

test('same version: the command is called with its input', async () => {
  invoke.mockResolvedValue({ items: [] });
  expect(await tauriDesktop().call('folders_list', {})).toEqual({ items: [] });
  expect(invoke).toHaveBeenCalledWith('folders_list', { input: {} });
});

test('another version: nothing is called and the page says which side to update', async () => {
  appProtocol = DESKTOP_PROTOCOL + 1;
  await expect(tauriDesktop().call('folders_list', {})).rejects.toBeInstanceOf(DesktopMismatch);
  expect(invoke).not.toHaveBeenCalled();
});

test('tasks that have not stopped: the page hears it from the app as its own answer', async () => {
  invoke.mockRejectedValue('still_stopping');
  const problem: unknown = await tauriDesktop().call('folder_revoke', { id: 'fld_fake1', all: false, confirm: true }).catch((error: unknown) => error);
  expect(problem).toBeInstanceOf(DesktopFailure);
  expect(problem).toMatchObject({
    code: 'still_stopping',
    message: '設定已經改了，但無法確認之前的工作是否停下來了，可能還在讀寫這個資料夾。如果工作在背景留下程式，重新開機可以確定停止。',
  });
});

test('and of those that could not be written down: it says both', async () => {
  invoke.mockRejectedValue('still_stopping_not_noted');
  await expect(tauriDesktop().call('folder_revoke', { id: 'fld_fake1', all: false, confirm: true })).rejects.toMatchObject({
    code: 'still_stopping_not_noted',
    message: '設定已經改了，但無法確認之前的工作是否停下來了，可能還在讀寫這個資料夾。如果工作在背景留下程式，重新開機可以確定停止。'
      + '這台 Mac 沒辦法留下紀錄，之後用到剛撤銷的資料夾的 MCP，可能不先問你就啟動。',
  });
});

test('the app passes on every answer that the page knows, and no other', () => {
  const source = readFileSync(new URL('../../../desktop/src-tauri/src/folders.rs', import.meta.url), 'utf8');
  const codes = /^const ERRORS: &\[&str\] = &\[([^\]]*)\];$/m.exec(source)?.[1] ?? '';
  expect([...codes.matchAll(/"([a-z_]+)"/g)].map(([, code]) => code).sort()).toEqual([...desktopError.options].sort());
});
