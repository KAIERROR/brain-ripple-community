import { afterEach, expect, test, vi } from 'vitest';

const invoke = vi.fn();
const { DESKTOP_PROTOCOL } = await import('../desktop-ipc.tsx');
let appProtocol = DESKTOP_PROTOCOL;
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, ...args: unknown[]) => command === 'desktop_protocol' ? Promise.resolve(appProtocol) : invoke(command, ...args) as unknown,
  isTauri: () => true }));

const { tauriDesktop } = await import('./desktop-api.ts');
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
