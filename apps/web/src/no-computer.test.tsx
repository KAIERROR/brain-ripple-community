// What a person with no computer connected reads, on each kind of device, and who keeps the words from before: someone whose
// computer is only off, whose list of computers is not read, or who looks at somebody else's work. FAKE data only.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { Agent, AgentTask, Bridge, StaffMessage } from './agents-api.ts';
import type { DmApi } from './agent-thread/dm-api.ts';
import type { AiDevice } from './ai-device.ts';
import type { AiLink, StartState } from './staff-start.tsx';
import type { AgentsState } from './use-agents.ts';

const tauri = vi.hoisted(() => ({ app: false }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => tauri.app, invoke: () => new Promise(() => { /* no answer */ }) }));

const { aiDevice, macNoAiText, notYetText } = await import('./ai-device.ts');
const { AgentPage, bridgeOfflineText, BridgeSettings, noComputer, RequestTasks, StaffChat, TaskCard } = await import('./agents-views.tsx');
const { Turn } = await import('./agent-thread/agent-dm.tsx');
const { BridgeHint } = await import('./home-board.tsx');
const { createMockAgents } = await import('./mock-agents.ts');
const { aiLink, aiReason, StaffStart } = await import('./staff-start.tsx');
const { StaffTodayView } = await import('./staff-today.tsx');

const agents = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  android: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  oldIpad: 'Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1',
};
const browser = (userAgent: string, maxTouchPoints = 0) => { vi.stubGlobal('navigator', { userAgent, maxTouchPoints }); };
/** Opens the page in the App, in a browser on a Mac, or on something else. */
function on(device: AiDevice) {
  tauri.app = device === 'app';
  browser(device === 'other' ? agents.windows : agents.mac);
  // The App's own page and the server's are told apart by their address.
  if (tauri.app) vi.stubGlobal('window', { location: new URL('https://workspace.example.test/') });
}
beforeEach(() => { on('other'); });
afterEach(() => { tauri.app = false; vi.unstubAllGlobals(); });

const devices = ['app', 'mac', 'other'] as const;
const appPage = 'https://download.example.test/mac';
const time = '2026-12-04T01:00:00.000Z';
const accounts: Bridge['accounts'] = [{ engine: 'claude', account: 'personal', models: ['m'] }];
const bridge = (extra: Partial<Bridge> = {}): Bridge => ({
  id: 'brg_1', owner_id: 'usr_alice', device_name: '假電腦', online: false, accounts, last_seen_at: null, created_at: time, revoked_at: null, ...extra,
});
/** The lists that mean there is no computer: never one, or every one revoked, whatever it last reported. */
const none: [string, Bridge[]][] = [
  ['never paired', []],
  ['all revoked', [bridge({ revoked_at: time }), bridge({ id: 'brg_2', revoked_at: time, online: true })]],
];
/** And those that do not. */
const known: [string, Bridge[] | undefined][] = [
  ['not read', undefined],
  ['paired and off', [bridge()]],
  ['paired and on', [bridge({ online: true })]],
  ['one revoked, one off', [bridge({ revoked_at: time }), bridge({ id: 'brg_2' })]],
];

describe('which device this is', () => {
  test('a browser on a Mac is a Mac; Windows, Linux, a phone and a tablet are not, also when they name one', () => {
    browser(agents.mac);
    expect(aiDevice()).toBe('mac');
    for (const other of [agents.windows, agents.linux, agents.android, agents.iphone, agents.oldIpad]) {
      browser(other);
      expect(aiDevice(), other).toBe('other');
    }
    // A tablet that asks for desktop pages calls itself a Mac; its touch screen tells.
    browser(agents.mac, 5);
    expect(aiDevice()).toBe('other');
  });

  test('the App is the App, whatever its web view calls itself', () => {
    on('app');
    expect(aiDevice()).toBe('app');
    browser(agents.windows, 5);
    expect(aiDevice()).toBe('app');
  });
});

test('no computer means a list that was read and has none left; off or not read is not that', () => {
  for (const [name, list] of none) expect(noComputer(list), name).toBe(true);
  for (const [name, list] of known) expect(noComputer(list), name).toBe(false);
});

describe('the first step of the start page', () => {
  const start = (link: AiLink): StartState => ({ link, steps: [{ step: 'ai', state: 'open' }], finished: false, check: vi.fn(), skip: vi.fn() });
  const card = (link: AiLink) =>
    renderToStaticMarkup(<StaffStart start={start(link)} agent={{ id: 'agt_staff', kind: 'staff' }} onOpen={vi.fn()} />);
  const subscription = '用 Claude／Codex 訂閱';

  test('no computer: each device reads its own words', () => {
    expect(aiReason({ state: 'unpaired' }, 'app')).toBe('還沒有連接電腦。登入 Claude 或 Codex 後，到設定連接這台電腦。');
    expect(aiReason({ state: 'unpaired' }, 'mac'))
      .toBe('還沒有連接電腦。連接要用 Mac App（限 Apple 晶片的 Mac，macOS 13.3 以上），目前還沒開放下載，先跳過就好。');
    expect(aiReason({ state: 'unpaired' }, 'other'))
      .toBe('這台裝置接不了 AI。要 AI 替你做事，需要一台 Apple 晶片的 Mac（macOS 13.3 以上）和 Mac App；Mac App 目前還沒開放下載。可以先跳過，聊天、檔案、知識庫照常能用。');
  });

  test('a device that cannot run an AI: the words, 「重新檢查連線」 and 「跳過」, and no way into signing in or connecting', () => {
    for (const [name, list] of none) {
      const html = card(aiLink(list));
      expect(html, name).toContain('這台裝置接不了 AI。');
      expect([...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(found => found[1]), name).toEqual(['全部跳過', '重新檢查連線', '跳過']);
      expect(html, name).not.toContain('接好我才能回答你');
    }
  });

  test('in the App and on a Mac the button that picks a subscription stays', () => {
    for (const device of ['app', 'mac'] as const) {
      on(device);
      const html = card({ state: 'unpaired' });
      expect(html, device).toContain(subscription);
      expect(html, device).not.toContain('這台裝置接不了 AI');
    }
  });

  test('a computer that is off or has no AI, and a list that is not read, keep their words on every device', () => {
    const before: [AiLink, string][] = [
      [aiLink([bridge({ accounts: [] })]), '已連接「假電腦」，但它現在離線。讓那台電腦連上線，再檢查一次。'],
      [aiLink([bridge({ online: true, accounts: [] })]), '「假電腦」已連上，但還沒有可用的 AI 帳號。在那台電腦登入 Claude 或 Codex，再檢查一次。'],
      [{ state: 'failed' }, '讀不到連線狀態。請再檢查一次，或先跳過。'],
      [{ state: 'loading' }, '正在檢查連線…'],
    ];
    for (const device of devices) {
      on(device);
      for (const [link, words] of before) {
        expect(aiReason(link), device).toBe(words);
        expect(card(link), device).toContain(subscription);
      }
    }
  });
});

describe('the line on the home page', () => {
  const hint = (bridges: readonly Bridge[] | undefined, page?: string) => renderToStaticMarkup(<BridgeHint bridges={bridges} appPage={page} />);
  const macWords = '還沒有連接電腦，Agent 現在不能替你做事。';
  const otherWords = '還沒有能跑 AI 的電腦，Agent 現在不能替你做事。需要一台裝好 App 並連接的 Apple 晶片 Mac。';

  test('no computer: the App keeps the way to pairing, a Mac gets the way to the App, anything else only the words', () => {
    for (const [name, list] of none) {
      on('app');
      expect(hint(list, appPage), name).toBe('<p class="board-hint">還沒有連線的電腦，Agent 工作會先等著。<a href="#/settings">到設定連接這台電腦</a></p>');
      on('mac');
      expect(hint(list, appPage), name)
        .toBe(`<p class="board-hint">${macWords}<a href="${appPage}" target="_blank" rel="noopener noreferrer">怎麼接上</a></p>`);
      on('other');
      expect(hint(list, appPage), name).toBe(`<p class="board-hint">${otherWords}</p>`);
    }
  });

  test('on a Mac, while there is no page to download the App from, there is no link', () => {
    on('mac');
    expect(hint([])).toBe(`<p class="board-hint">${macWords}</p>`);
  });

  test('a computer that is off, or a list that is not read, says nothing on any device', () => {
    for (const device of devices) {
      on(device);
      for (const [name, list] of known) expect(hint(list, appPage), `${device}, ${name}`).toBe('');
    }
  });

  test('a computer without an AI: only a device that cannot sign one in is sent to the Mac', () => {
    const list = [bridge({ online: true, accounts: [] })];
    expect(hint(list)).toBe('<p class="board-hint">你的 Mac 已連線，但沒有可用的 AI。請在那台 Mac 登入 Claude 或 Codex。</p>');
    for (const device of ['app', 'mac'] as const) {
      on(device);
      expect(hint(list), device).toBe('<p class="board-hint">你的電腦已連線，但沒有可用的 AI。<a href="#/settings">連接我的 AI</a></p>');
    }
  });
});

/** Only what the screens read: Alice's 幕僚 and one Agent of hers. */
const mine = { id: 'agt_mine', name: '研究', kind: 'personal', owner_id: 'usr_alice', status: 'waiting', my_use: 'approve', runtime: 'bridge',
  capability: { summary: '整理資料。', skills: [], examples: [] } } as unknown as Agent;
const staff: Agent = { ...mine, id: 'agt_staff', name: '幕僚 Agent', kind: 'staff' };
const api = createMockAgents({ id: 'usr_alice', name: 'Alice' });
const state = (bridges: Bridge[] | undefined, extra: Partial<AgentsState> = {}) => ({
  agents: [staff, mine], agentMap: new Map([[staff.id, staff], [mine.id, mine]]), tasks: new Map(), openTasks: [], approvals: [], staff: [],
  loaded: true, isAdmin: false, resync: 0, bridges, readBridges: vi.fn(), remember: vi.fn(), report: vi.fn(), addStaff: vi.fn(), addAgent: vi.fn(),
  settle: vi.fn(), reloadAgents: vi.fn(), api, ...extra,
}) as unknown as AgentsState;
const task = (asker = 'usr_alice', status: AgentTask['status'] = 'waiting_bridge'): AgentTask => ({
  id: 'tsk_1', tenant_id: 'tnt_x', request_id: 'req_1', agent_id: mine.id, status, summary: null, result: null, error_kind: null,
  error_message: null, run_record_id: null, created_at: time, updated_at: time,
  executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
  handoff: {
    version: 1, id: 'hnd_1', tenant_id: 'tnt_x', origin_user_id: asker, hop: 1, to_agent_id: mine.id,
    chain: [{ kind: 'user', id: asker }, { kind: 'agent', id: mine.id }], action_level: 'A0', data_level: 'internal',
    parent_task_id: null, request_id: 'req_1', created_at: time,
    task: { title: '整理驗收', instructions: '整理驗收', expected_output: '' }, context: { message_ids: [], source_ids: [] },
  },
});

describe('the settings page', () => {
  const settings = (bridges: Bridge[] | undefined) => renderToStaticMarkup(<BridgeSettings agents={state(bridges)} />);
  const words = '連接你的電腦後，Agent 會在你的電腦上，用你自己的 AI 帳號執行。帳號密碼不會離開你的電腦。';
  const macOnly = '只有 Apple 晶片的 Mac 能接。';
  const elsewhere = 'Agent 在你自己的 Apple 晶片 Mac 上執行，用你的 AI 帳號。這台裝置不能接；連接要用 Mac App，目前還沒開放下載。';
  const connects = ['aria-label="連接這台電腦"', '裝置名稱', '<h2 id="ai-connections">'];

  test('no computer, on a device that cannot be one: where to connect, and neither the form nor the AI sign-in', () => {
    for (const [name, list] of none) {
      const html = settings(list);
      expect(html, name).toContain(`<p class="muted">${elsewhere}</p>`);
      for (const part of connects) expect(html, name).not.toContain(part);
      expect(html, name).not.toContain(words);
    }
  });

  test('no computer, on a Mac: the page as before, and which Macs can connect', () => {
    on('mac');
    for (const [name, list] of none) {
      const html = settings(list);
      expect(html, name).toContain(`<p class="muted">${words}${macOnly}</p>`);
      for (const part of connects) expect(html, name).toContain(part);
    }
  });

  test('in the App, and for whoever has a computer or whose list is not read: the page as before', () => {
    const before: [AiDevice, string, Bridge[] | undefined][] = [
      ...none.map(([name, list]): [AiDevice, string, Bridge[]] => ['app', name, list]),
      ...devices.flatMap(device => known.map(([name, list]): [AiDevice, string, Bridge[] | undefined] => [device, name, list])),
    ];
    for (const [device, name, list] of before) {
      on(device);
      const html = settings(list);
      expect(html, `${device}, ${name}`).toContain(`<p class="muted">${words}</p>`);
      for (const part of connects) expect(html, `${device}, ${name}`).toContain(part);
    }
  });
});

describe('work that waits for a first computer', () => {
  const cannot = '現在做不了：你還沒有接上能跑 AI 的電腦。';
  const how: Record<AiDevice, string> = {
    app: '到「設定」連接這台電腦。',
    other: '需要一台 Apple 晶片的 Mac 和 Mac App；Mac App 目前還沒開放下載。',
    mac: '連接要用 Apple 晶片 Mac 上的 Mac App，目前還沒開放下載。',
  };
  const kept = '這件工作先留著，接上以後會自動開始';
  const withStop = '；不想做了可以按「停止」。';
  const notYet = '還不能做';
  const statusOf = (html: string) => /data-status="[a-z_]+">([^<]*)</.exec(html)?.[1];

  test('the sentence on each device, with and without a 「停止」 to press', () => {
    for (const device of devices) {
      on(device);
      expect(notYetText(true), device).toBe(cannot + how[device] + kept + withStop);
      expect(notYetText(false), device).toBe(cannot + how[device] + kept + '。');
    }
  });

  const card = (bridges: Bridge[] | undefined, work = task()) =>
    renderToStaticMarkup(<RequestTasks agents={state(bridges)} requestId="req_1" tasks={[work]} />);

  test('my own card says that it cannot be done yet, how to change that, and that it stays', () => {
    for (const device of devices) {
      on(device);
      for (const [name, list] of none) {
        const html = card(list);
        expect(html, `${device}, ${name}`).toContain(cannot + how[device] + kept + withStop);
        expect(statusOf(html), `${device}, ${name}`).toBe(notYet);
        // The button the sentence names is there.
        expect(html, `${device}, ${name}`).toMatch(/<button class="task-stop"[^>]*>停止<\/button>/);
        expect(html, `${device}, ${name}`).not.toContain(bridgeOfflineText);
      }
    }
  });

  test('a computer that is off, or a list that is not read: the card waits as before', () => {
    for (const device of devices) {
      on(device);
      for (const [name, list] of known) {
        const html = card(list);
        expect(html, `${device}, ${name}`).toContain(bridgeOfflineText);
        expect(statusOf(html), `${device}, ${name}`).toBe('等待中');
        expect(html, `${device}, ${name}`).not.toContain(cannot);
      }
    }
  });

  test('somebody else\'s card keeps its words: my computers say nothing about theirs', () => {
    const html = card([], task('usr_bob'));
    expect(html).toContain(bridgeOfflineText);
    expect(statusOf(html)).toBe('等待中');
    expect(html).not.toContain(cannot);
  });

  test('my work in any other state keeps its words', () => {
    for (const status of ['queued', 'running', 'waiting_quota', 'failed'] as const) {
      const html = card([], task('usr_alice', status));
      expect(html, status).not.toContain(cannot);
      expect(statusOf(html), status).not.toBe(notYet);
    }
  });

  test('a card with no 「停止」 on it does not name one', () => {
    const html = renderToStaticMarkup(<TaskCard task={task()} agentName="研究" unpaired />);
    expect(html).toContain(cannot + how.other + kept + '。');
    expect(html).not.toContain('停止');
  });

  test('the page of an Agent has no 「停止」, so its card names none', () => {
    const page = (bridges: Bridge[] | undefined) => renderToStaticMarkup(
      <AgentPage agents={state(bridges, { tasks: new Map([['tsk_1', task()]]) })} id={mine.id} me="usr_alice" onDirect={vi.fn()}
        inbox={{ cards: [], kept: [], takeovers: [] }} raises={[]} schedulesApi={{ schedules: () => Promise.resolve([]) }} />);
    const html = page([]);
    expect(html).toContain(cannot + how.other + kept + '。');
    expect(statusOf(html)).toBe(notYet);
    expect(html).not.toContain('不想做了');
    expect(page([bridge()])).toContain(bridgeOfflineText);
    expect(page(undefined)).toContain(bridgeOfflineText);
  });

  test('a card under an answer of the 幕僚 says the same', () => {
    const answer = { id: 'stm_1', owner_id: 'usr_alice', role: 'staff', body: '已交給研究。', task_id: 'tsk_1', approval_id: null,
      created_at: time } as StaffMessage;
    const chat = (bridges: Bridge[] | undefined) => renderToStaticMarkup(<StaffChat channels={[]} context={{}} subscribe={() => () => undefined}
      agents={state(bridges, { staff: [answer], tasks: new Map([['tsk_1', task()]]) })} />);
    const html = chat([]);
    expect(html).toContain(cannot + how.other + kept + withStop);
    expect(statusOf(html)).toBe(notYet);
    expect(chat([bridge()])).toContain(bridgeOfflineText);
    expect(chat([bridge()])).not.toContain(cannot);
  });

  test('today\'s list on the home page gives the short word, and only while there is no computer', () => {
    const today = { dispatched: [task()], done: 0, needsMe: new Set<string>() };
    const list = (given: { unpaired?: boolean }) => renderToStaticMarkup(
      <StaffTodayView {...given} today={today} agentName={() => '研究'} onNavigate={vi.fn()} />);
    expect(list({ unpaired: true })).toContain(`交給 研究 · ${notYet}`);
    for (const html of [list({ unpaired: false }), list({})]) {
      expect(html).toContain('等電腦連線');
      expect(html).not.toContain(notYet);
    }
    const running = renderToStaticMarkup(<StaffTodayView today={{ ...today, dispatched: [task('usr_alice', 'running')] }} unpaired
      agentName={() => '研究'} onNavigate={vi.fn()} />);
    expect(running).not.toContain(notYet);
  });

  const sent = { id: 'stm_2', owner_id: 'usr_alice', role: 'user', body: '整理驗收', task_id: 'tsk_1', approval_id: null, created_at: time } as StaffMessage;
  const turn = (bridges: Bridge[] | undefined, canStop: boolean, work = task()) => renderToStaticMarkup(<Turn item={sent} agent={mine}
    agents={state(bridges, { tasks: new Map([['tsk_1', work]]) })} me="usr_alice" dm={{} as DmApi} live={new Map()} shown={[sent]} canStop={canStop}
    extra={undefined} decided={new Map()} stoppedHere={false} onDecided={vi.fn()} onRetry={vi.fn()} onCopy={vi.fn()} onGrow={vi.fn()} />);

  test('in a conversation with an Agent the same sentence stands under what I sent', () => {
    for (const device of devices) {
      on(device);
      for (const [name, list] of none) {
        expect(turn(list, true), `${device}, ${name}`).toContain(cannot + how[device] + kept + withStop);
        expect(turn(list, false), `${device}, ${name}`).toContain(cannot + how[device] + kept + '。');
      }
    }
  });

  test('a conversation keeps its words for a computer that is off, a list not read, another asker and a used-up quota', () => {
    for (const [name, list] of known) {
      expect(turn(list, true), name).toContain(bridgeOfflineText);
      expect(turn(list, true), name).not.toContain(cannot);
    }
    expect(turn([], true, task('usr_bob'))).toContain(bridgeOfflineText);
    const quota = turn([], true, task('usr_alice', 'waiting_quota'));
    expect(quota).toContain('等待中：AI 額度暫時用完，恢復後會自動執行。');
    expect(quota).not.toContain(cannot);
  });
});

test('the words for a Mac without an AI', () => {
  expect(macNoAiText).toBe('你的 Mac 已連線，但沒有可用的 AI。請在那台 Mac 登入 Claude 或 Codex。');
});
