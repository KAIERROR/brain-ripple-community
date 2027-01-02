// The Computer Use settings on the desktop app's own page, on a fake DOM (agent-thread/fake-dom.ts). The app answers
// through a mocked invoke backed by the FAKE desktop (mock-desktop.ts); the server's connection answer changes between
// polls, so the page renders again while the settings are open.
import { desktopCommands } from '@brain-ripple/contracts/desktop';
import type { DesktopCommand } from '@brain-ripple/contracts/desktop';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { button, installFakeDom, press } from './agent-thread/fake-dom.ts';
import type { FakeElement } from './agent-thread/fake-dom.ts';
import { DESKTOP_PROTOCOL } from './desktop-ipc.tsx';
import { createMockDesktop } from './this-mac/mock-desktop.ts';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
const { invoke } = await import('@tauri-apps/api/core');
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { DesktopHome } = await import('./desktop-home.tsx');
const { ComputerUseSettings, grantsOnServerText } = await import('./this-mac/computer-use.tsx');
const { createMockGrants } = await import('./this-mac/grants-api.ts');

const url = 'https://brain.bell-tech.com';
let box: FakeElement;
let close = () => { /* set by open */ };
const fetched = vi.fn(() => Promise.reject(new Error('no server here')));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetched);
  fetched.mockClear();
  const mac = createMockDesktop();
  let polls = 0;
  const answer = (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'desktop_protocol') return Promise.resolve(DESKTOP_PROTOCOL);
    if (command === 'server_connection') {
      polls += 1;
      return Promise.resolve({ url, host: new URL(url).host, phase: polls < 3 ? 'checking' : 'connected' });
    }
    if (command in desktopCommands) return mac.call(command as DesktopCommand, args?.['input'] as never);
    // The pairing and the app's own behaviour settings are not part of this file.
    return Promise.reject(new Error('unsupported'));
  };
  vi.mocked(invoke).mockReset().mockImplementation(answer as typeof invoke);
});
afterEach(() => { act(() => { close(); }); vi.unstubAllGlobals(); vi.useRealTimers(); });

/** Lets the app answer and the polls up to `ms` run. */
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command);
const settingsOf = () => box.all(node => node.getAttribute('aria-label') === '讓 AI 操作電腦和瀏覽器')[0];
const switchOf = () => box.all(node => node.getAttribute('role') === 'switch')[0];
function there(node: FakeElement | undefined): FakeElement {
  if (!node) throw new Error('not on the page: ' + box.textContent);
  return node;
}
/** What the page shows above the settings: anything there that changes moves the buttons under it. */
function above() {
  const settings = settingsOf();
  const nodes = settings?.parentNode?.childNodes ?? [];
  return nodes.slice(0, settings ? nodes.indexOf(settings) : 0).map(node => node.textContent).join(' | ');
}

async function open(screen = <DesktopHome />) {
  box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); };
  act(() => { root.render(screen); });
  await wait();
}
const headings = (inside: FakeElement | undefined, tag: string) => (inside?.all(node => node.tagName === tag) ?? []).map(node => node.textContent);

/** A person's mouse press: one click, inside the button. */
function mouse(target: FakeElement) {
  Object.assign(target, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 80, height: 24 }) });
  target.send('click', { detail: 1, clientX: 20, clientY: 10 } as never);
}

test('the home page shows the Computer Use settings, read once while the page polls', async () => {
  await open();
  await wait(3000);
  expect(calls('server_connection').length).toBeGreaterThanOrEqual(3);
  const settings = settingsOf();
  expect(settings?.textContent).toContain('允許 AI 操作電腦');
  expect(settings?.textContent).toContain('輔助使用');
  expect(calls('computer_use_get')).toHaveLength(1);
});

test('the home page says that local work may still be running, also when this Mac is not paired any more', async () => {
  const answer = vi.mocked(invoke).getMockImplementation();
  if (!answer) throw new Error('no app');
  let bridge: object = { phase: 'running', running: 0, keys_left: false, work_may_run: true };
  vi.mocked(invoke).mockImplementation(((command: string, args?: Record<string, unknown>) =>
    command === 'bridge_status' ? Promise.resolve(bridge) : answer(command, args)) as typeof invoke);
  const mayRun = '之前的本機工作可能還在讀寫檔案。請把這台 Mac 重新開機，才能確定停了。';
  await open();
  await wait(1000);
  expect(box.textContent).toContain(mayRun);
  expect(box.textContent).not.toContain('這台電腦已連線');
  bridge = { phase: 'not_paired', running: 0, keys_left: false, work_may_run: true };
  await wait(6000);
  expect(box.textContent).not.toContain('中斷配對');
  expect(box.textContent).toContain(mayRun);
  bridge = { phase: 'running', running: 0, keys_left: false, work_may_run: false };
  await wait(6000);
  expect(box.textContent).toContain('這台電腦已連線');
  expect(box.textContent).not.toContain(mayRun);
});

test('the home page says which folder is in the way of a local task while the app says so, and a broken answer hides only that', async () => {
  const answer = vi.mocked(invoke).getMockImplementation();
  if (!answer) throw new Error('no app');
  let blocked: () => Promise<unknown> = () => Promise.resolve(null);
  vi.mocked(invoke).mockImplementation(((command: string, args?: Record<string, unknown>) =>
    command === 'bridge_blocked' ? blocked()
      : command === 'bridge_status' ? Promise.resolve({ phase: 'running', running: 0, keys_left: false, work_may_run: false })
        : answer(command, args)) as typeof invoke);
  const title = '有一件本機工作沒有開始';
  const path = '/Users/fake/in-the-way';
  const shown = async () => { await wait(1000); return box.textContent.includes(title) && box.textContent.includes(path); };
  await open();
  await wait(1000);
  expect(box.textContent).not.toContain(title);
  const inTheWay = () => Promise.resolve({ why: 'git', path });
  const broken: (() => Promise<unknown>)[] = [
    () => Promise.resolve(null), () => Promise.reject(new Error('unsupported')), () => Promise.resolve({ why: 'git', path: 7 }), () => Promise.resolve('x'),
  ];
  for (const nothing of broken) {
    blocked = inTheWay;
    expect(await shown()).toBe(true);
    blocked = nothing;
    await wait(1000);
    expect(box.textContent).not.toContain(title);
    // The rest of the page stays.
    expect(box.textContent).toContain('中斷配對');
    expect(settingsOf()?.textContent).toContain('允許 AI 操作電腦');
  }
});

test('the home page never reads the server list of grants', async () => {
  await open();
  await wait(2000);
  expect(fetched).not.toHaveBeenCalled();
  expect(settingsOf()?.textContent).not.toContain('目前沒有。');
});

test('the home page says where the list of grants is', async () => {
  await open();
  expect(settingsOf()?.textContent).toContain(grantsOnServerText);
});

test('the settings say which steps ask first, which do not, and what from the vault always does', async () => {
  await open();
  const settings = there(settingsOf());
  expect(settings.textContent).toContain('讓你的幕僚和個人 Agent 看畫面、點選、輸入。這些動作都會先問你；列出開著的 App 和視窗標題不會問。設成「允許」的 App，看畫面、捲動、在文字欄打字或填帳號名稱不再問你；在核准卡上選「這次對話、這個 App：看、捲動、打字都允許」後，24 小時內，那位 Agent 在那段對話裡對這個 App 也是這樣。點按、按鍵、開網址、開 App、有換行的文字，以及從密碼庫填密碼和驗證碼，每次都會問你。');
  expect(settings.textContent).not.toContain('一律逐次核准');
});

test('the question before the switch is turned on says that Apps allowed before may not ask again', async () => {
  await open();
  press(button(there(settingsOf()), '打開系統設定'));
  await wait();
  const toggle = there(switchOf());
  toggle.checked = true;
  press(toggle);
  await wait();
  expect(settingsOf()?.textContent).toContain('允許 AI 操作電腦？Agent 會能看畫面、點選、輸入；你先前允許過的 App，可能不再問。');
});

test('a widening press on the home page keeps its place through the polls and sends the click', async () => {
  await open();
  press(button(there(settingsOf()), '打開系統設定'));
  await wait();
  const toggle = there(switchOf());
  expect(toggle.disabled).toBe(false);
  toggle.checked = true;
  press(toggle);
  await wait();
  const yes = button(there(settingsOf()), '確定打開');
  const top = above();
  expect(box.textContent).toContain('正在連線到 brain.bell-tech.com');
  // The server's answer changes over these polls and the page renders again: the question and its button stay put,
  // and nothing above them changes.
  await wait(3000);
  expect(box.textContent).toContain('已連線到 brain.bell-tech.com');
  expect(above()).toBe(top);
  expect(box.contains(yes)).toBe(true);
  expect(button(there(settingsOf()), '確定打開')).toBe(yes);
  expect(switchOf()).toBe(toggle);
  mouse(yes);
  await wait();
  const sent = calls('computer_use_set').map(([, args]) => (args as { input: unknown }).input);
  expect(sent).toEqual([{ enabled: true, click: { detail: 1, x: 20, y: 10, rect: { left: 0, top: 0, width: 80, height: 24 } } }]);
  expect(switchOf()?.checked).toBe(true);
  expect(settingsOf()?.textContent).not.toContain('確定打開');
});

test('on the home page the settings are an h2 under the h1, and their own headings are h3', async () => {
  await open();
  expect(headings(box, 'H1')).toEqual(['Brain Ripple']);
  expect(headings(settingsOf(), 'H2')).toEqual(['讓 AI 操作電腦和瀏覽器']);
  expect(headings(settingsOf(), 'H3')).toEqual(['macOS 權限', '依 App 允許', '瀏覽器']);
  expect(headings(settingsOf(), 'H4')).toEqual([]);
});

test('when the app cannot read the settings, the home page says so and offers no switch', async () => {
  const answer = vi.mocked(invoke).getMockImplementation() ?? (() => Promise.reject(new Error('no answer')));
  const refused = (command: string, args?: Record<string, unknown>): Promise<unknown> => command === 'computer_use_get'
    ? Promise.reject(new Error('讀不到這台 Mac 的設定（測試）'))
    : answer(command, args);
  vi.mocked(invoke).mockImplementation(refused as typeof invoke);
  await open();
  await wait(2000);
  const settings = there(settingsOf());
  expect(settings.all(node => node.getAttribute('role') === 'alert').map(node => node.textContent)).toEqual(['讀不到這台 Mac 的設定（測試）']);
  expect(switchOf()).toBeUndefined();
  expect(settings.textContent).not.toContain('允許 AI 操作電腦');
  expect(settings.textContent).not.toContain('已開啟');
  // The way to the server's list is still there.
  expect(settings.textContent).toContain(grantsOnServerText);
});

// With the server's list the settings are shown only in the browser preview of this Mac's page (this-mac.tsx); the
// static tests there do not run the effect that reads the list.
test('with the server list, the settings read it once shown and take one back', async () => {
  await open(<ComputerUseSettings desktop={createMockDesktop()} grants={createMockGrants()} />);
  await wait();
  const settings = there(settingsOf());
  expect(settings.textContent).not.toContain(grantsOnServerText);
  const list = () => settings.all(node => node.getAttribute('aria-label') === '這次對話都允許')[0];
  expect(list()?.textContent).toContain('Safari');
  expect(list()?.textContent).toContain('擴充工具 search_docs');
  press(button(there(list()), '收回'));
  await wait();
  expect(list()?.textContent).not.toContain('Safari');
  expect(list()?.textContent).toContain('擴充工具 search_docs');
});
