// The same words as in no-computer.test.tsx where a press or an answer changes the page: the first step opened, the settings
// page before and after its list is read, and the list of my computers itself. On a fake DOM with FAKE data only.
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { button, installFakeDom, press, typeIn } from './agent-thread/fake-dom.ts';
import type { FakeElement, FakeNode } from './agent-thread/fake-dom.ts';
import type { AgentsApi, Bridge } from './agents-api.ts';
import type { StartState } from './staff-start.tsx';
import type { AgentsState } from './use-agents.ts';

const tauri = vi.hoisted(() => ({ app: false }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => tauri.app, invoke: () => new Promise(() => { /* no answer */ }) }));
// The other parts of the page ask a server or the App; here only their place matters.
vi.mock('./ai-settings.tsx', () => ({ AiSettings: () => 'AI 登入區（假）' }));
vi.mock('./drive-settings.tsx', async original => ({ ...await original<object>(), DriveSettings: () => null }));
vi.mock('./kb-unanswered.tsx', async original => ({ ...await original<object>(), KbUnansweredSettings: () => null }));
vi.mock('./this-mac/this-mac.tsx', () => ({ ThisMacSettings: () => null }));
vi.mock('./ai-exclude-settings.tsx', () => ({ AiExcludeSettingsSection: () => null }));

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentWork, BridgeSettings } = await import('./agents-views.tsx');
const { StaffStart } = await import('./staff-start.tsx');
const { useAgents } = await import('./use-agents.ts');

const onMac = () => { vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }); };
const onWindows = () => { vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', maxTouchPoints: 0 }); };

const nothing = () => { /* nothing is open */ };
/** Takes the page away that `show` put up. */
let close = nothing;
beforeEach(() => { onWindows(); });
afterEach(() => { act(() => { close(); }); tauri.app = false; vi.unstubAllGlobals(); });

/** Lets the pending reads and the state they set settle. */
const settled = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 10); }); });
async function show(what: ReactNode): Promise<FakeElement> {
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { close = nothing; root.unmount(); page.body.removeChild(box); };
  act(() => { root.render(what); });
  await settled();
  return box;
}
const buttons = (box: FakeElement) => box.all(node => node.tagName === 'BUTTON').map(node => node.textContent);

const time = '2026-12-04T01:00:00.000Z';
const bridge = (extra: Partial<Bridge> = {}): Bridge => ({
  id: 'brg_1', owner_id: 'usr_alice', device_name: '假電腦', online: false, accounts: [], last_seen_at: null, created_at: time, revoked_at: null, ...extra,
});

describe('the first step, once a subscription is picked', () => {
  const appPage = 'https://download.example.test/mac';
  const onOpen = vi.fn();
  async function opened(link: StartState['link'], given?: string) {
    const start: StartState = { link, steps: [{ step: 'ai', state: 'open' }], finished: false, check: vi.fn(), skip: vi.fn() };
    const box = await show(<StaffStart start={start} agent={{ id: 'agt_staff', kind: 'staff' }} onOpen={onOpen} appPage={given} />);
    act(() => { press(button(box, '用 Claude／Codex 訂閱')); });
    return box;
  }

  test('on a Mac the App is to be downloaded, in a tab of its own; nothing says to connect here', async () => {
    onMac();
    const box = await opened({ state: 'unpaired' }, appPage);
    expect(box.textContent).toContain('還沒有連接電腦。Apple 晶片的 Mac（macOS 13.3 以上）請下載 Mac App，在 App 裡連接。Intel Mac 不能用，先跳過就好。');
    expect(buttons(box)).not.toContain('到設定連接這台電腦');
    const open = vi.fn();
    Object.assign(window, { open });
    act(() => { press(button(box, '下載 Mac App')); });
    expect(open).toHaveBeenCalledExactlyOnceWith(appPage, '_blank', 'noopener,noreferrer');
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('on a Mac, while there is no page to download the App from, there is no button for it', async () => {
    onMac();
    const box = await opened({ state: 'unpaired' });
    expect(buttons(box)).toEqual(['全部跳過', '用 Claude／Codex 訂閱', '跳過', '重新檢查連線']);
  });

  test('in the App the button to the settings stays, and so it does everywhere for a computer that is off', async () => {
    tauri.app = true;
    const inApp = await opened({ state: 'unpaired' }, appPage);
    expect(inApp.textContent).toContain('還沒有連接電腦。登入 Claude 或 Codex 後，到設定連接這台電腦。');
    act(() => { press(button(inApp, '到設定連接這台電腦')); });
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ view: 'settings' });
    act(() => { close(); });
    tauri.app = false;
    for (const device of [onMac, onWindows]) {
      device();
      const box = await opened({ state: 'offline', device: '假電腦' }, appPage);
      expect(buttons(box)).toContain('到設定連接這台電腦');
      expect(buttons(box)).not.toContain('下載 Mac App');
      act(() => { close(); });
    }
  });
});

describe('the settings page', () => {
  /** The page over a list of computers that the test changes. */
  function settings(answer: () => Promise<Bridge[]>, extra: Partial<AgentsApi> = {}) {
    const readBridges = vi.fn();
    const agents = { bridges: undefined, readBridges, report: vi.fn(), api: { bridges: answer, ...extra } } as unknown as AgentsState;
    return { readBridges, open: () => show(<BridgeSettings agents={agents} />) };
  }
  const form = (box: FakeElement) => box.all(node => node.getAttribute('aria-label') === '連接這台電腦').length;
  const elsewhere = '這台裝置不能接；要連接，請到那台 Mac 打開 App 的「設定」。';

  test('a list that could not be read changes nothing; one that is empty takes the form and the AI sign-in away', async () => {
    const failed = await settings(() => Promise.reject(new Error('the read failed'))).open();
    expect(form(failed)).toBe(1);
    expect(failed.textContent).toContain('AI 登入區（假）');
    expect(failed.textContent).not.toContain(elsewhere);
    act(() => { close(); });

    const empty = await settings(() => Promise.resolve([])).open();
    expect(form(empty)).toBe(0);
    expect(empty.textContent).not.toContain('AI 登入區（假）');
    expect(empty.textContent).toContain(elsewhere);
  });

  test('revoking the last computer changes the words at once, here and for the rest of the app', async () => {
    let list = [bridge()];
    const { readBridges, open } = settings(() => Promise.resolve(list), {
      revokeBridge: () => { list = [bridge({ revoked_at: time })]; return Promise.resolve(); },
    });
    const box = await open();
    expect(form(box)).toBe(1);
    act(() => { press(button(box, '撤銷')); });
    act(() => { press(button(box, '確定撤銷')); });
    await settled();
    expect(form(box)).toBe(0);
    expect(box.textContent).toContain(elsewhere);
    expect(readBridges).toHaveBeenCalledTimes(1);
  });

  test('connecting the first computer has the rest of the app look again', async () => {
    onMac();
    let list: Bridge[] = [];
    const { readBridges, open } = settings(() => Promise.resolve(list), {
      pairBridge: () => { list = [bridge()]; return Promise.resolve({ bridge: bridge(), token: 'FAKE-token' }); },
    });
    const box = await open();
    expect(box.textContent).toContain('只有 Apple 晶片的 Mac 能接。');
    const name = box.all(node => node.tagName === 'INPUT')[0];
    if (!name) throw new Error('the form has no field');
    // A browser says `text` of a field without a type; the fake page says nothing, and then React does not see the typing.
    name.type = 'text';
    act(() => { typeIn(name, '假電腦'); });
    act(() => { press(button(box, '連接這台電腦')); });
    await settled();
    expect(readBridges).toHaveBeenCalledTimes(1);
    expect(box.textContent).not.toContain('只有 Apple 晶片的 Mac 能接。');
  });
});

test('我在等: a computer without an AI is spoken of as the other Mac only where nobody can sign one in', async () => {
  const agents = {
    agents: [], agentMap: new Map(), openTasks: [], tasks: new Map(), approvals: [], resync: 0, report: vi.fn(),
    api: { bridges: () => Promise.resolve([bridge({ online: true })]), dm: { listen: () => () => undefined, levelRaises: () => Promise.resolve([]) } },
  } as unknown as AgentsState;
  const work = () => show(<AgentWork agents={agents} subscribe={() => () => undefined} />);
  const here = await work();
  expect(here.textContent).toContain('你的 Mac 已連線，但沒有可用的 AI。請在那台 Mac 登入 Claude 或 Codex。');
  expect(here.textContent).not.toContain('連接我的 AI');
  act(() => { close(); });
  onMac();
  expect((await work()).textContent).toContain('你的電腦已連線，但沒有可用的 AI。連接我的 AI');
});

describe('the list of my computers', () => {
  type Agents = ReturnType<typeof useAgents>;
  interface Read { answer: (list: Bridge[]) => void; fail: () => void }

  /** The hook on a stub API: each read of the computers waits until the test answers it. */
  async function open() {
    const reads: Read[] = [];
    const api = {
      me: () => Promise.resolve({ tenant_role: 'member', permissions: undefined, tier: undefined }),
      agents: () => Promise.resolve([]), tasks: () => Promise.resolve([]), approvals: () => Promise.resolve([]),
      staffMessages: () => Promise.resolve({ items: [] }),
      bridges: () => new Promise<Bridge[]>((answer, reject) => { reads.push({ answer, fail: () => { reject(new Error('the read failed')); } }); }),
    } as unknown as AgentsApi;
    const report = vi.fn();
    const chat = { subscribe: () => () => undefined, resync: 0, fail: report } as unknown as Parameters<typeof useAgents>[1];
    const state: { now?: Agents } = {};
    function Probe() {
      state.now = useAgents(api, chat);
      return null;
    }
    await show(<Probe />);
    const read = (at: number) => {
      const found = reads[at];
      if (!found) throw new Error(`read ${String(at)} was not asked for`);
      return found;
    };
    return { read, count: () => reads.length, now: () => state.now?.bridges, report };
  }
  /** The person comes back to the window. */
  const back = () => { act(() => { (window as unknown as FakeNode).send('focus'); }); };

  test('it is unknown until it was read, and a read that fails says nothing about it', async () => {
    const { read, now, report } = await open();
    expect(now()).toBeUndefined();
    read(0).fail();
    await settled();
    expect(now()).toBeUndefined();
    back();
    read(1).answer([]);
    await settled();
    expect(now()).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  test('coming back to the window reads it again: a computer connected meanwhile is seen, and a failed read keeps it', async () => {
    const { read, count, now } = await open();
    read(0).answer([]);
    await settled();
    expect(count()).toBe(1);
    back();
    expect(count()).toBe(2);
    read(1).answer([bridge()]);
    await settled();
    expect(now()).toEqual([bridge()]);
    back();
    read(2).fail();
    await settled();
    expect(now()).toEqual([bridge()]);
  });

  test('an answer that comes late does not take the place of a newer one', async () => {
    const { read, now } = await open();
    back();
    read(1).answer([bridge()]);
    await settled();
    read(0).answer([]);
    await settled();
    expect(now()).toEqual([bridge()]);
  });
});
