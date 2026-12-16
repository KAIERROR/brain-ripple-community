import { beforeEach, expect, test, vi } from 'vitest';

const tauri = vi.hoisted(() => ({ desktop: true, invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
// The app answers the version check (desktop-ipc.tsx) with the same version; other calls go to the mock.
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? import('./desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL) : tauri.invoke(cmd, args),
}));

const { HumanPressRefused, pressedByHuman, touchIdFailedText } = await import('./human-press.ts');

const press = { detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) } };
const refuse = (code: string, message: string) => (cmd: string) =>
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  cmd === 'confirm_human_click' ? Promise.reject({ code, message }) : Promise.resolve(false);

beforeEach(() => {
  tauri.desktop = true;
  tauri.invoke.mockReset();
});

test('the desktop app is asked at once with the click and the button rectangle; yes lets it through', async () => {
  tauri.invoke.mockResolvedValue(null);
  const click: { detail: number; clientX: number; clientY: number; currentTarget: typeof press.currentTarget | null } = { ...press };
  const human = pressedByHuman('approve', click as typeof press);
  click.currentTarget = null;
  await expect(human).resolves.toBeUndefined();
  expect(tauri.invoke).toHaveBeenCalledWith('confirm_human_click', {
    action: 'approve', click: { detail: 1, x: 30, y: 12, rect: { left: 10, top: 5, width: 80, height: 24 } },
  });
});

test('a refused click rejects with the app\'s words and never asks Touch ID', async () => {
  tauri.invoke.mockImplementation(refuse('not_human', '這個點擊不是真人操作，已拒絕。'));
  const human = pressedByHuman('stop', press);
  await expect(human).rejects.toBeInstanceOf(HumanPressRefused);
  await expect(human).rejects.toThrow('這個點擊不是真人操作，已拒絕。');
  expect(tauri.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['confirm_human_click']);
});

test('a keyboard press asks Touch ID with the fixed sentence; only a pass lets it through', async () => {
  tauri.invoke.mockImplementation(refuse('not_mouse', '請直接用滑鼠或觸控板按這個按鈕。'));
  await expect(pressedByHuman('decide', press)).rejects.toThrow(touchIdFailedText);
  expect(tauri.invoke).toHaveBeenLastCalledWith('confirm_with_touch_id', { action: 'decide', subject: '' });

  tauri.invoke.mockImplementation(cmd => cmd === 'confirm_human_click'
    ? refuse('not_mouse', '')(cmd) : Promise.resolve(true));
  await expect(pressedByHuman('approve', press)).resolves.toBeUndefined();
});

test('a plain browser has no desktop app: nothing to ask', async () => {
  tauri.desktop = false;
  await expect(pressedByHuman('approve', press)).resolves.toBeUndefined();
  expect(tauri.invoke).not.toHaveBeenCalled();
});
