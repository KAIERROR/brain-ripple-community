import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { KeyNote } from './human-press.ts';

const tauri = vi.hoisted(() => ({ desktop: true, invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
// The app answers the version check (desktop-ipc.tsx) with the same version; other calls go to the mock.
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? import('./desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL) : tauri.invoke(cmd, args),
}));

const { HumanPressRefused, noteKey, pressedByHuman, touchIdFailedText } = await import('./human-press.ts');

const press = { detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) } };
const refuse = (code: string, message: string) => (cmd: string) =>
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  cmd === 'confirm_human_click' ? Promise.reject({ code, message }) : Promise.resolve(false);

/** The focused button, and a press of it without a mouse (detail 0): what Return or Space on it makes. */
const button = { getBoundingClientRect: press.currentTarget.getBoundingClientRect };
const keyPress = { ...press, detail: 0, currentTarget: button };
const key = (type: 'keydown' | 'keyup', name: string, more: Partial<KeyNote> = {}): KeyNote => ({
  type, key: name, repeat: false, isTrusted: true, isComposing: false, keyCode: name === 'Enter' ? 13 : name === ' ' ? 32 : 65, target: button, ...more,
});
const RETURN = key('keydown', 'Enter');
/** The click each confirm_human_click was asked about. */
const clicks = () => tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'confirm_human_click').map(([, args]) => (args as { click: unknown }).click);
const byMouse = { detail: 0, x: 30, y: 12, rect: { left: 10, top: 5, width: 80, height: 24 } };
const byKey = { ...byMouse, keyboard: true };

beforeEach(() => {
  tauri.desktop = true;
  tauri.invoke.mockReset();
  noteKey(key('keydown', 'a')); // no key from the test before
});

afterEach(() => { vi.useRealTimers(); });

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

test('the person\'s own Return or Space on this very button tells the app so, and a stop it takes asks no Touch ID', async () => {
  tauri.invoke.mockResolvedValue(null);
  noteKey(RETURN);
  await expect(pressedByHuman('stop', keyPress)).resolves.toBeUndefined();
  noteKey(key('keydown', ' '));
  noteKey(key('keyup', ' '));
  await expect(pressedByHuman('stop', keyPress)).resolves.toBeUndefined();
  expect(clicks()).toEqual([byKey, byKey]);
  expect(tauri.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['confirm_human_click', 'confirm_human_click']);
});

/** Keys that are not the person's own press of this button: the app hears of no key, and the stop asks Touch ID. */
const notOwn: { name: string; keys: KeyNote[] }[] = [
  { name: 'a key a page script made', keys: [key('keydown', 'Enter', { isTrusted: false })] },
  { name: 'Return on another button', keys: [key('keydown', 'Enter', { target: {} })] },
  { name: 'a held Return repeating', keys: [key('keydown', 'Enter', { repeat: true })] },
  { name: 'an input method choosing', keys: [key('keydown', 'Enter', { isComposing: true })] },
  { name: 'an input method in WebKit choosing', keys: [key('keydown', 'Enter', { keyCode: 229 })] },
  { name: 'Return let go', keys: [key('keyup', 'Enter')] },
  { name: 'Space still held', keys: [key('keydown', ' ')] },
  { name: 'a letter typed after Return', keys: [RETURN, key('keydown', 'a')] },
];
test.each(notOwn)('a stop after $name asks Touch ID and tells the app of no key', async ({ keys }) => {
  tauri.invoke.mockImplementation(refuse('not_mouse', ''));
  for (const each of keys) noteKey(each);
  await expect(pressedByHuman('stop', keyPress)).rejects.toThrow(touchIdFailedText);
  expect(clicks()).toEqual([byMouse]);
  expect(tauri.invoke).toHaveBeenLastCalledWith('confirm_with_touch_id', { action: 'stop', subject: '' });
});

test('a key older than half a second tells the app of no key', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  tauri.invoke.mockResolvedValue(null);
  for (const later of [500, 501]) {
    vi.setSystemTime(10_000);
    noteKey(RETURN);
    vi.setSystemTime(10_000 + later);
    await pressedByHuman('stop', keyPress);
  }
  expect(clicks()).toEqual([byKey, byMouse]);
});

test('one key press backs one stop only', async () => {
  tauri.invoke.mockResolvedValue(null);
  noteKey(RETURN);
  await pressedByHuman('stop', keyPress);
  await pressedByHuman('stop', keyPress);
  expect(clicks()).toEqual([byKey, byMouse]);
});

test.each(['approve', 'reject', 'decide', 'stop_all'] as const)('a key never stands for %s: it asks Touch ID as before', async action => {
  tauri.invoke.mockImplementation(refuse('not_mouse', ''));
  noteKey(RETURN);
  await expect(pressedByHuman(action, keyPress)).rejects.toThrow(touchIdFailedText);
  expect(clicks()).toEqual([byMouse]);
  expect(tauri.invoke).toHaveBeenLastCalledWith('confirm_with_touch_id', { action, subject: '' });
});
