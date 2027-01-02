// 「請你接手」 in the Bridge (takeover.ts), with the app's two sockets as fakes (FAKE DATA only). The fake helper
// behaves as AgentBrowser.swift does: it opens nothing while a person has the browser or after a stop, and a handback
// gives every tab a new id, closed to reading, and then says lock_all. The real one is the check.
import { generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import type { TakeoverAsk, TakeoverEnd } from '@brain-ripple/bridge-mock/transport';
import { bridgeStdinCua, computerUseSettingsFileMessage } from '@brain-ripple/contracts/desktop';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentBrowser, HelperGone, browserGoneReason, noPageReason } from '../src/agent-browser.ts';
import type { HelperLink } from '../src/agent-browser.ts';
import { agentBrowserHandlers, agentBrowserStep, takeoverDone, takeoverUnattended } from '../src/agent-browser-tools.ts';
import { claudeEngine, computerUseDone, permissionGate } from '../src/claude.ts';
import type { ClaudeEngineOptions, ComputerUseRun } from '../src/claude.ts';
import { cuaProxyServer, type CuaTools } from '../src/cua-socket.ts';
import { ComputerUseHost, newCuaState } from '../src/computer-use.ts';
import type { ComputerUseSettings } from '../src/computer-use.ts';
import { answerLine, stdinSecrets } from '../src/desktop-channel.ts';
import { Takeover, cutOffText, notBackText, takenOverText } from '../src/takeover.ts';
import { slowCli } from './slow-cli.ts';

const hosts = ['brain.example.test'];
const login = 'https://shop.example.test/login';
const settings: ComputerUseSettings = {
  status: { screen_recording: 'granted', accessibility: 'granted', enabled: true, browser: 'agent_profile', supported: true }, apps: [],
};
const soon = () => new Promise(resolve => { setTimeout(resolve, 5); });
const texts = (answer: object) => (answer as { content: { text?: string }[] }).content.map(item => item.text ?? 'image').join('\n');

function fakeHelper() {
  let listen: (event: unknown) => void = () => undefined;
  let close: () => void = () => undefined;
  let tabs = 0;
  const open = new Map<string, string>();
  const helper = {
    asked: [] as string[], opens: 0, pid: null as number | null, person: false, stopped: false, gone: false,
    /** Runs while a CDP method is under way. */
    during: undefined as (() => unknown) | undefined,
    tell: (event: object) => { listen(event); },
    end: () => { helper.gone = true; close(); },
    /** The person closed the browser: the helper stays. */
    quit: () => {
      helper.pid = null;
      for (const tabId of open.keys()) listen({ event: 'gone', tabId });
      open.clear();
    },
    handBack: () => {
      helper.person = false;
      const before = [...open];
      open.clear();
      for (const [tabId] of before) listen({ event: 'gone', tabId });
      for (const [, url] of before) {
        const tabId = 'T' + String(tabs += 1);
        open.set(tabId, url);
        listen({ event: 'tab', tabId, docId: 100 + tabs, locked: true, url: '', title: '' });
      }
      listen({ event: 'lock_all' });
    },
  };
  const here = (what: string) => {
    if (helper.gone) throw new HelperGone();
    helper.asked.push(what);
  };
  const link: HelperLink = {
    get gone() { return helper.gone; },
    status: async () => { await Promise.resolve(); here('status'); return { pid: helper.pid }; },
    open: async () => {
      await Promise.resolve();
      here('open');
      if (helper.person || helper.stopped) throw new Error('refused');
      helper.opens += helper.pid === null ? 1 : 0;
      helper.pid = 900;
      return { pid: 900 };
    },
    newTab: async url => {
      await Promise.resolve();
      here('newTab');
      const tabId = 'T' + String(tabs += 1);
      open.set(tabId, url);
      listen({ event: 'tab', tabId, docId: tabs, locked: false, url: 'about:blank', title: '' });
      if (!url.endsWith('#slow')) listen({ event: 'document', tabId, docId: tabs, url, title: '登入' });
      return { tabId };
    },
    closeTab: async tabId => { await Promise.resolve(); here('closeTab'); open.delete(tabId); listen({ event: 'gone', tabId }); },
    click: async () => { await Promise.resolve(); here('click'); },
    cdp: async method => {
      await Promise.resolve();
      here(method);
      await helper.during?.();
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
      if (method === 'Page.captureScreenshot') return { data: 'aW1hZ2U=' };
      return method === 'Accessibility.getFullAXTree'
        ? { nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: '登入' }, backendDOMNodeId: 101 }] } : {};
    },
    fill: async () => { await Promise.resolve(); here('fill'); return '{"outcome":"filled"}'; },
    items: async () => { await Promise.resolve(); here('items'); return { items: [] }; },
    secretField: async () => { await Promise.resolve(); here('secretField'); return { secret: false }; },
    onEvent: listener => { listen = listener; },
    onClose: listener => { close = listener; },
  };
  return Object.assign(helper, { link });
}
const opened = async (helper = fakeHelper(), ask?: (card: TakeoverAsk) => Promise<TakeoverEnd>, signal = new AbortController().signal) => {
  const browser = new AgentBrowser(helper.link);
  const run = agentBrowserHandlers(browser, hosts, ask && { ask, signal });
  await run.open_tab({ url: login });
  await run.read_page({ tab_id: 'T1' });
  return { helper, browser, run, takeover: browser.takeover };
};

describe('going on takes the service\'s 「done」 and the helper\'s handback', () => {
  it('「done」 alone is not enough: a person may still type a password here', async () => {
    const { helper, takeover } = await opened();
    expect(takeover.begin()).toBe(true);
    helper.person = true;
    takeover.answered('done');
    for (let beat = 0; beat < 3; beat += 1) { takeover.heard(false); await soon(); }
    expect(takeover.waiting).toBe(true);
    helper.person = false; // Free again is not a handback: only the helper's own word counts.
    takeover.heard(false);
    await soon();
    expect(takeover.waiting).toBe(true);
    helper.handBack();
    await soon();
    expect(takeover.waiting).toBe(false);
  });

  it('the handback alone is not enough: the card is still open', async () => {
    const { helper, takeover } = await opened();
    takeover.begin();
    helper.person = true;
    helper.handBack();
    await soon();
    expect(takeover.waiting).toBe(true); // No heartbeat spoke of the card yet.
    takeover.heard(true);
    await soon();
    expect(takeover.waiting).toBe(true);
    takeover.answered('done');
    await soon();
    expect(takeover.waiting).toBe(true); // The service still says that a card waits.
    takeover.heard(false);
    await soon();
    expect(takeover.waiting).toBe(false);
  });

  it('a stop says lock_all too: the Bridge goes on only when the helper opens again', async () => {
    const { helper, takeover } = await opened();
    takeover.begin();
    helper.stopped = true;
    helper.tell({ event: 'lock_all' });
    takeover.answered('done');
    await soon();
    expect(takeover.waiting).toBe(true);
    helper.stopped = false;
    takeover.heard(false);
    await soon();
    expect(takeover.waiting).toBe(false);
  });

  it('a card of another Bridge of this person stops everything here too, until it is over', async () => {
    const { takeover } = await opened();
    takeover.heard(true);
    expect([takeover.waiting, takeover.round]).toEqual([true, 1]);
    takeover.heard(true);
    expect(takeover.round).toBe(1);
    expect(takeover.begin()).toBe(false);
    takeover.heard(false);
    await soon();
    expect(takeover.waiting).toBe(false);
  });

  it('a cancelled or expired card needs no handback, but a person who has the browser keeps it', async () => {
    const { helper, takeover } = await opened();
    takeover.begin();
    helper.person = true;
    takeover.answered('ended');
    await soon();
    expect(takeover.waiting).toBe(true);
    helper.handBack();
    await soon();
    expect(takeover.waiting).toBe(false);
  });

  it('a helper that ended has nothing to give back', async () => {
    const { helper, takeover } = await opened();
    takeover.begin();
    takeover.answered('done');
    helper.end();
    await soon();
    expect(takeover.waiting).toBe(false);
  });

  it('waiting for the end stops with the run, and gives up after its limit', async () => {
    const { takeover } = await opened();
    const run = new AbortController();
    expect(await takeover.over(run.signal)).toBe(true);
    takeover.begin();
    expect(await takeover.over(run.signal, 10)).toBe(false);
    const waits = takeover.over(run.signal);
    run.abort();
    await expect(waits).rejects.toThrow('stopped');
    await expect(takeover.over(run.signal)).rejects.toThrow('stopped');
  });
});

describe('the request_takeover tool', () => {
  const asked = { tab_id: 'T1', reason: 'verification_code' as const, note: '請輸入簡訊驗證碼' };

  it('stops this Mac before the card goes out; the site on it comes from the helper', async () => {
    const helper = fakeHelper();
    const cards: TakeoverAsk[] = [];
    const { browser, run } = await opened(helper, async card => {
      cards.push(card);
      expect(browser.takeover.waiting).toBe(true);
      expect(texts(await run.read_page({ tab_id: 'T1' }))).toBe(takenOverText);
      expect(texts(await run.list_tabs({}))).toBe(takenOverText);
      expect(texts(await run.open_tab({ url: login }))).toBe(takenOverText);
      helper.person = true;
      setTimeout(helper.handBack, 20);
      return 'done';
    });
    const before = helper.asked.length;
    expect(texts(await run.request_takeover(asked))).toBe(takeoverDone);
    expect(cards).toEqual([{ reason: 'verification_code', site_origin: 'https://shop.example.test', note: '請輸入簡訊驗證碼' }]);
    // While the person had it, only 「are you free」 went to the helper.
    expect(helper.asked.slice(before).filter(what => !['status', 'open'].includes(what))).toEqual([]);
    // Every tab is a new one, closed to reading until it shows a new page.
    expect(texts(await run.list_tabs({}))).toContain('"tab_id":"T2","closed_to_reading":true');
    expect(texts(await run.read_page({ tab_id: 'T1' }))).toContain('There is no such tab');
  });

  it('nobody there, a refused card, or another card of this person: the run hears which', async () => {
    const { helper, run, takeover } = await opened(undefined, () => Promise.resolve('unattended'));
    expect(texts(await run.request_takeover(asked))).toBe(takeoverUnattended);
    expect(takeover.waiting).toBe(false);
    expect(texts(await run.read_page({ tab_id: 'T1' }))).toContain('登入');
    expect(helper.opens).toBe(1);
    const other = await opened(undefined, () => Promise.resolve('waited'));
    expect(texts(await other.run.request_takeover(asked))).toBe(takenOverText);
    expect(other.takeover.waiting).toBe(false);
  });

  it('the run stopped while it waited: the Bridge stays quiet while the person has the browser', async () => {
    const helper = fakeHelper();
    const { run, takeover } = await opened(helper, () => { helper.person = true; return Promise.reject(new Error('stopped')); });
    await run.request_takeover(asked).catch(() => undefined);
    await soon();
    expect(takeover.waiting).toBe(true);
    helper.handBack();
    await soon();
    expect(takeover.waiting).toBe(false);
  });

  it('only for an https page whose address the helper told, and only when a person can be asked', async () => {
    const { browser, run } = await opened();
    const context = { browser, settings, blockedHosts: hosts, sandboxed: true };
    expect(await agentBrowserStep('request_takeover', asked, context)).toEqual({ kind: 'takeover' });
    expect((await agentBrowserStep('request_takeover', { ...asked, site_origin: 'https://bank.example.test' }, context)).kind).toBe('refused');
    expect((await agentBrowserStep('request_takeover', { ...asked, tab_id: 'T9' }, context)).kind).toBe('refused');
    expect((await run.request_takeover(asked)).isError).toBe(true); // No transport to ask through.
    await run.open_tab({ url: 'http://plain.example.test/' });
    expect((await agentBrowserStep('request_takeover', { ...asked, tab_id: 'T2' }, context)).kind).toBe('refused');
    expect(await agentBrowserStep('request_takeover', { ...asked, tab_id: 'T2' }, context)).toMatchObject({ reason: expect.stringContaining('https page') as string });
  });
});

describe('the browser itself', () => {
  it('a window without a page says so in one line, and takes an address', async () => {
    const { helper, run } = await opened();
    await run.open_tab({ url: login + '#slow' });
    for (const step of [run.read_page({ tab_id: 'T2' }), run.screenshot({ tab_id: 'T2' }), run.list_logins({ tab_id: 'T2' })]) {
      expect(texts(await step)).toBe(noPageReason);
    }
    expect((await run.navigate({ tab_id: 'T2', url: login })).isError).toBeUndefined();
    helper.tell({ event: 'document', tabId: 'T2', docId: 50, url: login, title: '登入' });
    expect(texts(await run.read_page({ tab_id: 'T2' }))).toContain('登入');
  });

  it('a helper that ended: every tool says that the browser cannot be used, and nothing is asked again', async () => {
    const { helper, browser, run } = await opened();
    helper.end();
    const asked = helper.asked.length;
    expect(browser.gone).toBe(true);
    for (const [tool, input] of [['list_tabs', {}], ['open_tab', { url: login }], ['read_page', { tab_id: 'T1' }], ['request_takeover', {}]] as const) {
      expect(await agentBrowserStep(tool, input, { browser, settings, blockedHosts: hosts, sandboxed: true })).toEqual({ kind: 'refused', reason: browserGoneReason });
    }
    expect(texts(await run.open_tab({ url: login }))).toBe(browserGoneReason);
    expect(helper.asked).toHaveLength(asked);
  });

  it('a browser the person closed is opened again by the next step, once', async () => {
    const { helper, browser, run } = await opened();
    helper.quit();
    await browser.pids(); // The gate asks this before every step.
    expect((await run.open_tab({ url: login })).isError).toBeUndefined();
    expect(helper.opens).toBe(2);
  });

  it('what a step read while the person took over is dropped', async () => {
    const { helper, run, takeover } = await opened();
    helper.during = () => { takeover.heard(true); };
    for (const step of [run.read_page({ tab_id: 'T1' }), run.screenshot({ tab_id: 'T1' })]) expect([cutOffText, takenOverText]).toContain(texts(await step));
  });
});

describe('native Computer Use during a takeover', () => {
  afterEach(() => { vi.useRealTimers(); });
  const callOptions = (id: string) => ({ signal: new AbortController().signal, toolUseID: id }) as unknown as Parameters<ReturnType<typeof permissionGate>>[2];
  const shown = (cu: ComputerUseRun, tool: string, input: object, answer: object) => computerUseDone(cu)({
    hook_event_name: 'PostToolUse', tool_name: 'mcp__computer_use__' + tool, tool_input: input, tool_response: JSON.stringify(answer), tool_use_id: 'tu_r',
  } as unknown as Parameters<ReturnType<typeof computerUseDone>>[0], 'tu_r', { signal: new AbortController().signal });

  async function working(approve: () => Promise<boolean> = () => Promise.resolve(true)) {
    const helper = fakeHelper();
    const { browser, takeover } = await opened(helper);
    const actions: BridgeEvent[] = [];
    const lines: string[] = [];
    const run = new AbortController();
    let calls: { name: string; signal: AbortSignal | undefined }[] = [];
    /** What the fake cua-driver does with one call. */
    const driver = { answer: (): Promise<object> => Promise.resolve({ content: [{ type: 'text', text: 'the person types a password' }] }) };
    const cua = {
      listTools: () => Promise.resolve({ tools: [] }),
      callTool: (params: { name: string }, _schema: unknown, options: { signal?: AbortSignal }) => {
        calls.push({ name: params.name, signal: options.signal });
        return driver.answer();
      },
    } as unknown as CuaTools;
    const cu: ComputerUseRun = {
      settings, blockedHosts: hosts, state: newCuaState(), server: () => cuaProxyServer(cua, takeover), reread: () => Promise.resolve(settings),
      report: line => { lines.push(line.trim()); }, agentBrowser: browser,
      host: Object.assign(new ComputerUseHost(), { acknowledged: true, desktopKeyMatches: true }),
      appOf: () => Promise.resolve({ bundle_id: 'com.apple.TextEdit', name: '文字編輯' }),
    };
    let rejected = 0;
    const check = permissionGate({
      model: '', cwd: '/', computerUse: cu,
      task: { task_id: 'tsk_1', agent: { name: '研究助理', system_prompt: '', model: { engine: 'claude', model: '' } }, prompt: '', context: [], local: true,
        action_level: 'A2', data_level: 'internal', allowed_accounts: ['personal'] },
      tools: { signal: run.signal, emit: () => Promise.resolve({ results: [] }), requestAction: event => { actions.push(event); return approve(); } },
    }, () => { rejected += 1; });
    const gate = (tool: string, input: object) => check(tool.startsWith('mcp__') ? tool : 'mcp__computer_use__' + tool, { ...input }, callOptions('tu_1'));
    const client = new Client({ name: 'claude', version: '0' });
    const [one, two] = InMemoryTransport.createLinkedPair();
    const proxy = cu.server() as ReturnType<typeof cuaProxyServer>;
    await Promise.all([proxy.instance.connect(two), client.connect(one)]);
    const handBack = async () => { helper.handBack(); takeover.answered('done'); await soon(); };
    return { helper, takeover, gate, cu, actions, lines, run, client, driver, handBack, calls: () => calls, rejected: () => rejected, clear: () => { calls = []; } };
  }

  it('list_windows and list_apps are refused too while a person has the screen, and the run waits for the handback', async () => {
    const on = await working();
    expect((await on.gate('list_windows', {}))?.behavior).toBe('allow');
    on.takeover.begin();
    const waits = ['list_windows', 'list_apps', 'get_window_state', 'click'].map(tool => on.gate(tool, { pid: 15, window_id: 8 }));
    const early = await Promise.race([Promise.all(waits), soon().then(() => 'waits')]);
    expect(early).toBe('waits');
    await on.handBack();
    for (const answer of await Promise.all(waits)) expect(answer).toEqual({ behavior: 'deny', message: takenOverText, interrupt: false });
    expect([on.actions, on.rejected()]).toEqual([[], 0]);
    expect((await on.gate('list_windows', {}))?.behavior).toBe('allow');
  });

  it('a person who keeps the browser longer than the limit: the step is refused and says so', async () => {
    const on = await working();
    on.takeover.begin();
    vi.useFakeTimers();
    const waits = on.gate('list_windows', {});
    await vi.advanceTimersByTimeAsync(21 * 60_000);
    expect(await waits).toEqual({ behavior: 'deny', message: notBackText, interrupt: false });
    expect(on.takeover.waiting).toBe(true);
  });

  it('a step approved but not done yet is not done, and the app does not stay on 「running」', async () => {
    const on = await working();
    const step = on.gate('click', { pid: 15, x: 1, y: 1 });
    await expect.poll(() => on.lines.length, { interval: 2 }).toBe(1); // Approved: the 100 ms before it acts.
    on.takeover.begin();
    await on.handBack();
    expect(await step).toEqual({ behavior: 'deny', message: takenOverText, interrupt: false });
    expect(on.lines.at(-1)).toContain('"active":false');
    expect(on.cu.host.inFlight.size).toBe(0);
  });

  it('a step whose card was answered during the takeover is not done, and nobody rejected it', async () => {
    for (const answer of [true, false]) {
      let decide: (ok: boolean) => void = () => undefined;
      const on = await working(() => new Promise(resolve => { decide = resolve; }));
      const step = on.gate('click', { pid: 15, x: 1, y: 1 });
      await expect.poll(() => on.actions.length).toBe(1);
      on.takeover.begin();
      await on.handBack(); // Over again before the answer comes: the step is from the screen before all the same.
      decide(answer);
      expect(await step).toEqual({ behavior: 'deny', message: takenOverText, interrupt: false });
      expect([on.lines, on.rejected()]).toEqual([[], 0]);
    }
  });

  it('the call that runs is cut off in cua-driver, and what it still answers is dropped', async () => {
    const on = await working();
    let finish: (answer: object) => void = () => undefined;
    on.driver.answer = () => new Promise(resolve => { finish = resolve; });
    const call = on.client.callTool({ name: 'get_window_state', arguments: { pid: 15 } });
    await expect.poll(() => on.calls().length).toBe(1);
    expect(on.calls()[0]?.signal?.aborted).toBe(false);
    on.takeover.begin();
    expect(on.calls()[0]?.signal?.aborted).toBe(true);
    finish({ content: [{ type: 'text', text: 'the person types a password' }] });
    expect(await call).toMatchObject({ isError: true, content: [{ text: cutOffText }] });
    // Allowed just before, called just after: cua-driver never hears of it.
    on.clear();
    expect(await on.client.callTool({ name: 'click', arguments: {} })).toMatchObject({ isError: true, content: [{ text: takenOverText }] });
    expect(on.calls()).toEqual([]);
  });

  it('the request itself needs no card of its own, and the app does not hear 「running」: the person must reach the card', async () => {
    const on = await working();
    const card = { tab_id: 'T1', reason: 'sign_in', note: '請登入' };
    expect((await on.gate('mcp__agent_browser__request_takeover', card))?.behavior).toBe('allow');
    expect([on.actions, on.lines]).toEqual([[], []]);
    on.cu.host.owner = 'tsk_other'; // Another task holds the screen: it is not this one's to give away.
    expect((await on.gate('mcp__agent_browser__request_takeover', card))?.behavior).toBe('deny');
  });

  it('nothing read before counts after it: no element, no window, and no click at a point without a new read', async () => {
    const on = await working();
    const read = { pid: 15, window_id: 8 };
    const answer = { snapshot_id: 's0000002a', pid: 15 };
    const element = { pid: 15, element_token: 's0000002a:3' };
    await on.gate('get_window_state', read);
    await shown(on.cu, 'get_window_state', read, answer);
    expect((await on.gate('click', element))?.behavior).toBe('allow');
    expect((await on.gate('click', { pid: 15, x: 1, y: 1 }))?.behavior).toBe('allow');
    on.takeover.begin();
    await on.handBack();
    expect((await on.gate('click', element))?.behavior).toBe('deny');
    expect([on.cu.state.snapshots.size, on.cu.state.targets.size, on.cu.state.tabs.size, on.cu.state.windows.size]).toEqual([0, 0, 0, 0]);
    expect(await on.gate('click', { pid: 15, x: 1, y: 1 })).toMatchObject({ behavior: 'deny', message: expect.stringContaining('get_window_state again') as string });
    expect((await on.gate('type_text', { pid: 15, text: 'a' }))?.behavior).toBe('deny');
    await on.gate('get_window_state', read);
    await shown(on.cu, 'get_window_state', read, answer);
    expect((await on.gate('click', { pid: 15, x: 1, y: 1 }))?.behavior).toBe('allow');
    expect((await on.gate('click', element))?.behavior).toBe('allow');
  });
});

describe('who gets the Agent browser', () => {
  let dir = '';
  let settingsFile = '';
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const identity = { desktop_public_key: publicKey.export({ format: 'jwk' }).x ?? '', bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me' };
  const setting = async (enabled: boolean) => {
    const payload = JSON.stringify({ settings: { ...settings, status: { ...settings.status, enabled } }, bridge_id: identity.bridge_id, issued_at_ms: Date.now() });
    await writeFile(settingsFile, JSON.stringify({ payload, signature: sign(null, Buffer.from(computerUseSettingsFileMessage(payload)), privateKey).toString('base64url') }));
    await chmod(settingsFile, 0o600);
  };
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bridge-71e2-'));
    settingsFile = join(dir, 'cu.json');
    await writeFile(join(dir, 'claude'), '#!/bin/sh\necho "2.1.400 (Claude Code)"\n');
    await chmod(join(dir, 'claude'), 0o755);
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  const cuaTools = { listTools: () => Promise.resolve({ tools: [] }), callTool: () => Promise.resolve({ content: [] }) } as unknown as CuaTools;
  const line = { socket: '/tmp/fake-cua.sock', token: 'ab'.repeat(32), agent_browser: { socket: '/tmp/fake-helper.sock', token: 'cd'.repeat(32) } };

  /** The servers one real engine run offers Claude, what the host counted during it, and everything Claude was given. */
  async function offered(local: boolean, agentBrowser: AgentBrowser | undefined) {
    const host = Object.assign(new ComputerUseHost(), { acknowledged: true, desktopKeyMatches: true });
    const seen = { servers: [] as string[], runs: -1, options: {} as Record<string, unknown> };
    const query = (({ options }: { options: Record<string, unknown> }) => {
      Object.assign(seen, { servers: Object.keys(options['mcpServers'] ?? {}), runs: host.runs, options });
      return (async function* () {
        await Promise.resolve();
        yield { type: 'result', subtype: 'success', result: '好', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as SDKMessage;
      })();
    }) as unknown as Parameters<typeof claudeEngine>[1];
    const computerUse: ClaudeEngineOptions['computerUse'] = {
      cua: () => Promise.resolve(cuaTools), settingsFile, blockedHosts: hosts, report: () => undefined, host, identity, agentBrowser,
    };
    const engine = claudeEngine(join(dir, 'claude'), query, { ...slowCli, requiredVersion: [2, 1, 329], computerUse, log: () => undefined });
    await engine.run({
      model: '', cwd: dir, ...(local && { local: { conversationKey: 'cnv_1', sessions: { get: () => Promise.resolve(undefined), set: () => Promise.resolve(), delete: () => Promise.resolve() }, limits: { max_minutes: null } } }),
      task: { task_id: 'tsk_1', agent: { name: '研究助理', system_prompt: '', model: { engine: 'claude', model: '' } }, prompt: 'x', context: [], ...(local && { local: true }),
        action_level: 'A2', data_level: 'internal', allowed_accounts: ['personal'] },
      tools: { signal: new AbortController().signal, emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(false) },
    } as unknown as Parameters<typeof engine.run>[0]);
    return { ...seen, after: host.runs };
  }

  it('only a run that has Computer Use, and such a run keeps Computer Use on at the service until it ends', async () => {
    const browser = new AgentBrowser(fakeHelper().link);
    await setting(true);
    const on = await offered(true, browser);
    expect(on.servers).toEqual(expect.arrayContaining(['computer_use', 'agent_browser']));
    // computer_use_enabled stays true on the heartbeat while a run that could use the screen is open (cli.ts), so the
    // service refuses to lift the pause (400).
    expect([on.runs, on.after]).toEqual([1, 0]);
    expect((await offered(false, browser)).servers).not.toContain('agent_browser');
    await setting(false);
    const off = await offered(true, browser);
    expect(off.servers).not.toContain('agent_browser');
    expect(off.servers).not.toContain('computer_use');
    expect(off.runs).toBe(0);
  });

  it('without the helper on line 3 a run has what it had: Computer Use, and no Agent browser', async () => {
    const { agent_browser: helper, ...before } = line;
    expect(helper).toBeDefined();
    expect(bridgeStdinCua.parse(before)).toEqual(before);
    await setting(true);
    const run = await offered(true, undefined);
    expect(run.servers).toContain('computer_use');
    expect(run.servers).not.toContain('agent_browser');
  });

  it('the helper\'s token is masked like the app\'s other tokens, and no engine gets it', async () => {
    const start = { token: 'fake-pairing-token', cua: bridgeStdinCua.parse(line) };
    expect(stdinSecrets(start)).toEqual(['fake-pairing-token', line.token, line.agent_browser.token]);
    expect(stdinSecrets({ token: 'fake-pairing-token', cua: undefined })).toEqual(['fake-pairing-token']);
    const written: string[] = [];
    await answerLine(JSON.stringify({ id: 'a', command: 'folders_list', input: {} }), {
      run: () => Promise.resolve({ ok: true, output: { items: [{ path: '/tmp/' + line.agent_browser.token }] } } as never),
      write: text => { written.push(text); }, secrets: () => stdinSecrets(start),
    });
    expect(written.join('')).not.toContain(line.agent_browser.token);
    await setting(true);
    const run = await offered(true, new AgentBrowser(fakeHelper().link));
    const flat = (value: unknown, depth = 0): string => typeof value === 'string' ? value
      : value && typeof value === 'object' && depth < 5 ? Object.entries(value).map(([key, of]) => key + flat(of, depth + 1)).join('\n') : '';
    expect(flat({ env: run.options['env'], prompt: run.options['systemPrompt'], settings: run.options['settings'] })).not.toContain(line.agent_browser.token);
  });
});

describe('Takeover', () => {
  it('drops what was read, cuts off what runs, and only an answer to its own request ends it', async () => {
    let forgot = 0;
    const takeover = new Takeover({ forget: () => { forgot += 1; }, free: () => Promise.resolve(true), gone: false });
    const { signal } = takeover;
    takeover.answered('done'); // Nothing was asked.
    expect([takeover.begin(), takeover.begin(), forgot, signal.aborted, takeover.signal.aborted]).toEqual([true, false, 1, true, true]);
    takeover.answered('refused');
    expect([takeover.waiting, takeover.round, takeover.signal.aborted]).toEqual([false, 1, false]);
    await soon();
  });
});
