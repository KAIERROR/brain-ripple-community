// What the page says about the Agent's browser, when it asks, and what each button sends to the desktop app.
// No DOM here: a small stand-in for React's state and effects runs a component as often as a test asks for it.
import type * as React from 'react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { desktopCommands } from '@brain-ripple/contracts/desktop';

import type * as Api from './api.ts';

const tauri = vi.hoisted(() => ({ desktop: true, protocol: 0, invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? Promise.resolve(tauri.protocol) : tauri.invoke(cmd, args),
}));

const hooks = vi.hoisted(() => ({ at: 0, slots: [] as unknown[], ends: [] as (() => void)[] }));
vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useState: (initial: unknown) => {
    const at = hooks.at++;
    if (!(at in hooks.slots)) hooks.slots[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [hooks.slots[at], (next: unknown) => { hooks.slots[at] = next; }];
  },
  useCallback: (call: unknown) => call,
  useEffect: (run: () => (() => void) | undefined, deps: unknown[]) => {
    const at = hooks.at++;
    const before = hooks.slots[at] as { deps: unknown[]; end: (() => void) | undefined } | undefined;
    if (before?.deps.every((value, index) => value === deps[index])) return;
    before?.end?.();
    const end = run();
    hooks.slots[at] = { deps, end };
    if (end) hooks.ends.push(end);
  },
}));

const session = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('./api.ts', async original => ({ ...await original<typeof Api>(), getSession: session.get }));

const { AgentBrowserBar, agentBrowserText, TakeOverHere } = await import('./agent-browser-bar.tsx');
const { TakeoverCardView } = await import('./cards/takeover-card.tsx');
const { AuthShell } = await import('./auth-shell.tsx');
const { DESKTOP_PROTOCOL, resetDesktopReady } = await import('./desktop-ipc.tsx');

interface Props extends Record<string, unknown> { children?: ReactNode; onClick?: (event: unknown) => void }
function all(tree: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(tree)) return tree.flatMap(item => all(item as ReactNode));
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as ReactElement<Props>;
  return [element, ...all(element.props.children)];
}
const buttons = (tree: ReactNode) => all(tree).filter(item => item.type === 'button');
const names = (tree: ReactNode) => buttons(tree).map(item => item.props.children);
const words = (tree: ReactNode) => all(tree).map(item => [item.props.children].flat().filter(child => typeof child === 'string').join('')).join('\n');
const render = (component: () => ReactNode) => { hooks.at = 0; return component(); };
const start = (component: () => ReactNode) => { void render(component); };
const settle = () => vi.advanceTimersByTimeAsync(0);
const asked = (cmd: string) => tauri.invoke.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args);

/** The press as React gives it: currentTarget is gone once onClick returns. */
const pressIt = (tree: ReactNode, name: string) => {
  const event: { currentTarget: unknown } & Record<string, unknown> = {
    detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) },
  };
  buttons(tree).find(item => item.props.children === name)?.props.onClick?.(event);
  event.currentTarget = null;
};
const click = { detail: 1, x: 30, y: 12, rect: { left: 10, top: 5, width: 80, height: 24 } };

let state: string;
let refuse: string | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  tauri.desktop = true;
  tauri.protocol = DESKTOP_PROTOCOL;
  state = 'agent';
  refuse = undefined;
  tauri.invoke.mockImplementation((cmd, args) => {
    if (cmd !== 'agent_browser_press') return Promise.resolve(cmd === 'agent_browser_state' ? { state } : null);
    // Tauri rejects with the command's error value, a plain string.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    if (refuse) return Promise.reject(refuse);
    state = desktopCommands.agent_browser_press.input.parse((args as { input: unknown }).input).op === 'take_over' ? 'person' : 'agent';
    return Promise.resolve({ state });
  });
});
afterEach(() => {
  for (const end of hooks.ends) end();
  Object.assign(hooks, { at: 0, slots: [], ends: [] });
  tauri.invoke.mockReset();
  session.get.mockReset();
  resetDesktopReady();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('a stopped browser says why and what to press; taking over and giving back each send that press once', async () => {
  state = 'stopped';
  start(AgentBrowserBar);
  await settle();
  let bar = render(AgentBrowserBar);
  expect(words(bar)).toContain(agentBrowserText.stopped);
  expect(agentBrowserText.stopped).toMatch(/已停住.*密碼或驗證碼.*「接手」.*「交還」/);
  for (const text of Object.values(agentBrowserText)) {
    expect(text, 'where the window is').toMatch(/Dock 或 Mission Control.*Google Chrome 視窗|Google Chrome 視窗.*Dock 或 Mission Control/);
    expect(text, 'a waiting card needs its own button').toMatch(/「交還」；對話裡若有「請你接手」卡片，改按卡片上的「完成了，繼續」/);
  }
  expect(names(bar)).toEqual(['接手']);

  pressIt(bar, '接手');
  expect(buttons(render(AgentBrowserBar))[0]?.props['disabled'], 'one press at a time').toBe(true);
  await settle();
  bar = render(AgentBrowserBar);
  expect(words(bar)).toContain(agentBrowserText.person);
  expect(names(bar)).toEqual(['交還']);

  pressIt(bar, '交還');
  await settle();
  expect(render(AgentBrowserBar)).toBeNull();
  expect(asked('agent_browser_press')).toEqual([{ input: { op: 'take_over', click } }, { input: { op: 'hand_back', click } }]);
  expect(asked('confirm_human_click'), 'the app checks the press itself, once').toEqual([]);
});

test('the state is asked again every two seconds, and no more once the page leaves', async () => {
  start(AgentBrowserBar);
  await settle();
  expect(render(AgentBrowserBar), 'nothing to say while the Agent uses it').toBeNull();
  state = 'stopped';
  await vi.advanceTimersByTimeAsync(2000);
  expect(names(render(AgentBrowserBar))).toEqual(['接手']);
  for (const end of hooks.ends) end();
  const times = asked('agent_browser_state').length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(asked('agent_browser_state')).toHaveLength(times);
});

test.each([
  ['not_found', 'Agent 的瀏覽器已經關閉'],
  ['not_mouse', '請再按一次'],
  ['computer_use_running', '請等它停下來再按'],
  ['refused', '請重新整理頁面'],
])('giving back that the app refuses (%s) says so, and the browser stays with the person', async (code, text) => {
  state = 'person';
  refuse = code;
  start(AgentBrowserBar);
  await settle();
  pressIt(render(AgentBrowserBar), '交還');
  await settle();
  const bar = render(AgentBrowserBar);
  expect(words(bar)).toContain(text);
  expect(names(bar)).toEqual(['交還']);
});

test.each(['off', 'agent', 'unavailable'])('%s: no bar', async now => {
  state = now;
  start(AgentBrowserBar);
  await settle();
  expect(render(AgentBrowserBar)).toBeNull();
});

test('a browser without the app asks nothing; an app of another version gets no such question', async () => {
  tauri.desktop = false;
  start(AgentBrowserBar);
  await settle();
  expect(render(AgentBrowserBar)).toBeNull();
  Object.assign(hooks, { at: 0, slots: [] });
  tauri.desktop = true;
  tauri.protocol = DESKTOP_PROTOCOL - 1;
  state = 'stopped';
  start(AgentBrowserBar);
  await settle();
  expect(render(AgentBrowserBar)).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('a waiting 「請你接手」 card offers the browser while the Agent has it; an answered card asks nothing', async () => {
  const card = (waiting: boolean) => render(() => TakeOverHere({ waiting }));
  expect(card(false)).toBeNull();
  await settle();
  expect(tauri.invoke).not.toHaveBeenCalled();
  start(() => TakeOverHere({ waiting: true }));
  await settle();
  const open = card(true);
  expect(names(open)).toEqual(['接手 Agent 的瀏覽器']);
  expect(words(open), 'where the window is').toMatch(/Google Chrome 視窗.*Dock 或 Mission Control/);
  pressIt(open, '接手 Agent 的瀏覽器');
  await settle();
  expect(card(true), 'taken over: the bar says the rest').toBeNull();
  expect(asked('agent_browser_press')).toEqual([{ input: { op: 'take_over', click } }]);
});

test.each([['waiting', true], ['done', false]] as const)('a %s card asks about the browser: %s', (cardState, waiting) => {
  const card = {
    id: 'tko_1', task_id: 'tsk_1', agent_id: 'agt_1', agent_name: '研究助理', origin_user_id: 'usr_a', reason: 'login', site_origin: 'https://example.com',
    note: '', state: cardState, expires_at: '2099-01-01T00:00:00.000Z', created_at: '2026-12-16T01:00:00.000Z', resolved_at: null, reopened_at: null,
  } as unknown as Parameters<typeof TakeoverCardView>[0]['card'];
  const tree = render(() => TakeoverCardView({ card, onResolve: () => Promise.resolve() }));
  expect(all(tree).find(item => item.type === TakeOverHere)?.props['waiting']).toBe(waiting);
});

test.each([
  ['signed in', { user: { id: 'usr_a' }, tenantId: 'tnt_a', signedIn: true }, 'desktop_signed_in', { tenant_id: 'tnt_a', user_id: 'usr_a' }],
  ['a session that ended', { user: undefined, tenantId: undefined, signedIn: false }, 'desktop_signed_out', undefined],
  ['no workspace yet', { user: undefined, tenantId: undefined, signedIn: true }, 'desktop_signed_out', undefined],
])('when the page opens the app hears whose browser it is: %s', async (_, answer, command, args) => {
  vi.stubGlobal('window', { location: { pathname: '/', search: '', hash: '' }, history: { replaceState: vi.fn() }, sessionStorage: undefined });
  session.get.mockResolvedValue(answer);
  start(() => AuthShell({ inviteApi: vi.fn(), children: () => null }));
  await settle();
  expect(tauri.invoke.mock.calls).toEqual([[command, args]]);
  const page = render(() => AuthShell({ inviteApi: vi.fn(), children: () => null }));
  expect(all(page).some(item => item.type === AgentBrowserBar), 'the bar is over the workspace, not over the sign-in page').toBe(answer.user !== undefined);
});

test('a session that cannot be read says nothing: it may still be the same person', async () => {
  vi.stubGlobal('window', { location: { pathname: '/', search: '', hash: '' } });
  session.get.mockRejectedValue(new Error('offline'));
  start(() => AuthShell({ inviteApi: vi.fn(), children: () => null }));
  await settle();
  expect(tauri.invoke).not.toHaveBeenCalled();
});
