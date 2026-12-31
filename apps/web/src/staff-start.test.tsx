import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Agent, StaffMessage } from './agents-api.ts';
import { StaffChat } from './agents-views.tsx';
import { createMockAgents } from './mock-agents.ts';
import { hintSeen, PageHint, saveHintSeen } from './page-hint.tsx';
import { aiLink, aiReason, opensStaffFirst, readSkipped, saveSkipped, StaffStart, startSteps } from './staff-start.tsx';
import type { AiLink, StartState, Step } from './staff-start.tsx';
import type { AgentsState } from './use-agents.ts';

const account = { engine: 'claude' as const, account: 'personal' as const, models: [] };
const bridge = (extra: object) => ({ device_name: '假電腦', online: true, accounts: [], revoked_at: null, ...extra });
const agent = { id: 'agt_staff', kind: 'staff' as const };
const connected: AiLink = { state: 'connected' };
const unpaired: AiLink = { state: 'unpaired' };

// A browser on a Mac: what a device that cannot run an AI shows is in no-computer.test.tsx.
beforeEach(() => { vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }); });
afterEach(() => { vi.unstubAllGlobals(); });

function card(steps: StartState['steps'], link = unpaired) {
  const start: StartState = { link, steps, finished: steps.every(item => item.state !== 'open'), check: vi.fn(), skip: vi.fn() };
  return renderToStaticMarkup(<StaffStart start={start} agent={agent} onOpen={vi.fn()} />);
}
function store() {
  const kept = new Map<string, string>();
  return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
}

test('the AI counts as connected once a Bridge reported an account; otherwise the reason is named', () => {
  expect(aiLink([])).toEqual({ state: 'unpaired' });
  expect(aiLink([bridge({ accounts: [account], revoked_at: '2026-12-01T00:00:00Z' })])).toEqual({ state: 'unpaired' });
  expect(aiLink([bridge({ online: false })])).toEqual({ state: 'offline', device: '假電腦' });
  expect(aiLink([bridge({})])).toEqual({ state: 'no_account', device: '假電腦' });
  // A computer that sleeps is still connected.
  expect(aiLink([bridge({ online: false, accounts: [account] })])).toEqual(connected);
  expect(aiReason({ state: 'offline', device: '假電腦' })).toContain('「假電腦」，但它現在離線');
});

test('the steps come from what is already there: nothing is shown before it is known', () => {
  const facts = { link: unpaired, canInvite: true, alone: true, invited: false, skipped: [] as Step[] };
  expect(startSteps(facts)).toEqual([{ step: 'ai', state: 'open' }, { step: 'invite', state: 'open' }]);
  expect(startSteps({ ...facts, link: connected, invited: true })).toEqual([{ step: 'ai', state: 'done' }, { step: 'invite', state: 'done' }]);
  expect(startSteps({ ...facts, skipped: ['ai'] })).toEqual([{ step: 'ai', state: 'skipped' }, { step: 'invite', state: 'open' }]);
  expect(startSteps({ ...facts, link: { state: 'loading' } })).toBeUndefined();
  expect(startSteps({ ...facts, invited: undefined })).toBeUndefined();
  expect(startSteps({ ...facts, alone: undefined })).toBeUndefined();
});

test('a person who may not invite never sees the invitation step', () => {
  const steps = startSteps({ link: unpaired, canInvite: false, alone: true, invited: undefined, skipped: [] });
  expect(steps).toEqual([{ step: 'ai', state: 'open' }]);
  expect(card(steps ?? [])).not.toContain('邀同事');
});

test('where the text goes and who pays is in the card, before the button that picks a subscription', () => {
  const html = card([{ step: 'ai', state: 'open' }, { step: 'invite', state: 'open' }]);
  const notice = html.indexOf('你交給 Agent 的內容會送到你選的 AI 供應商，費用算在你的帳上。');
  expect(notice).toBeGreaterThan(0);
  expect(notice).toBeLessThan(html.indexOf('用 Claude／Codex 訂閱'));
  expect(html).toContain('第 1 步，共 2 步');
  expect(html).toContain('不是 AI 的回答');
  // Nothing to type in: a key has no field here.
  expect(html).not.toMatch(/<(input|textarea|form|select)/);
});

test('the line under the steps says an outside action is asked about first, and what may not be asked again', () => {
  const html = card([{ step: 'ai', state: 'open' }, { step: 'invite', state: 'open' }]);
  expect(html).toContain('對外動作會先問你；你先前允許過的工具或 App，可能不再問。要停，按工作卡上的「停止」。');
  expect(html).not.toContain('不能復原');
});

test('with every step done or skipped, one closing line is left', () => {
  const html = card([{ step: 'ai', state: 'done' }, { step: 'invite', state: 'skipped' }], connected);
  expect(html).toContain('好了。要做什麼直接跟我說。要停，按工作卡上的「停止」。');
  expect(html).not.toContain('<button');
});

test('what was skipped is kept per person; a browser that keeps nothing still works', () => {
  const kept = store();
  saveSkipped('usr_alice', ['ai'], kept);
  expect(readSkipped('usr_alice', kept)).toEqual(['ai']);
  expect(readSkipped('usr_bob', kept)).toEqual([]);
  kept.setItem('br-staff-start:usr_alice', '{"not":"a list"}');
  expect(readSkipped('usr_alice', kept)).toEqual([]);
  const refuses = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  expect(() => { saveSkipped('usr_alice', ['ai'], refuses); }).not.toThrow();
  expect(readSkipped('usr_alice', refuses)).toEqual([]);
});

test('a newcomer opens on the 幕僚 conversation once; a link, a connected AI or a failed look changes nothing', () => {
  const newcomer = { hash: '', opened: false, link: unpaired, skipped: [] as Step[] };
  expect(opensStaffFirst(newcomer)).toBe(true);
  expect(opensStaffFirst({ ...newcomer, link: { state: 'offline', device: '假電腦' } })).toBe(true);
  expect(opensStaffFirst({ ...newcomer, hash: '#/channel/chn_1' })).toBe(false);
  expect(opensStaffFirst({ ...newcomer, opened: true })).toBe(false);
  expect(opensStaffFirst({ ...newcomer, link: connected })).toBe(false);
  expect(opensStaffFirst({ ...newcomer, link: { state: 'failed' } })).toBe(false);
  expect(opensStaffFirst({ ...newcomer, link: { state: 'loading' } })).toBe(false);
  expect(opensStaffFirst({ ...newcomer, skipped: ['ai'] })).toBe(false);
});

test('the line about a section is shown until that person has seen it in this browser', () => {
  const kept = store();
  expect(hintSeen('usr_alice', 'work', kept)).toBe(false);
  saveHintSeen('usr_alice', 'work', kept);
  expect(hintSeen('usr_alice', 'work', kept)).toBe(true);
  expect(hintSeen('usr_alice', 'files', kept)).toBe(false);
  expect(hintSeen('usr_bob', 'work', kept)).toBe(false);
  expect(renderToStaticMarkup(<PageHint me="usr_alice" page="work" />)).toContain('aria-label="關掉說明"');
});

function staffChat(role: StaffMessage['role'], body: string) {
  const message = { id: 'stm_1', owner_id: 'usr_alice', role, body, task_id: null, approval_id: null,
    created_at: '2026-12-17T00:00:00Z' } as StaffMessage;
  const staffAgent = { ...agent, name: '我的幕僚', owner_id: 'usr_alice', my_use: 'assign', runtime: 'cloud' } as unknown as Agent;
  const state = {
    agents: [staffAgent], agentMap: new Map([[staffAgent.id, staffAgent]]), tasks: new Map(), openTasks: [], staff: [message], approvals: [],
    loaded: true, remember: vi.fn(), report: vi.fn(), addStaff: vi.fn(), settle: vi.fn(), reloadAgents: vi.fn(),
    api: createMockAgents({ id: 'usr_alice', name: 'Alice' }),
  } as unknown as AgentsState;
  return renderToStaticMarkup(<StaffChat agents={state} channels={[]} context={{}} subscribe={() => () => undefined} />);
}

test('an answer that asks for a key stays text: it draws no button, no field and no card', () => {
  const body = ['<button>貼上金鑰</button>', '<form><input name="key"></form>', '[貼上金鑰](javascript:alert(1))',
    '<li class="start-step">第 1 步，共 2 步</li>', '請輸入金鑰：[[kb:doc_fake|按這裡]]'].join('\n');
  const html = staffChat('staff', body);
  const answer = /<li class="message staff-staff".*?<\/ol>/s.exec(html)?.[0] ?? '';
  expect(answer).toContain('&lt;button&gt;貼上金鑰&lt;/button&gt;');
  expect(answer).not.toMatch(/<(button|input|form|textarea|select)[ >]/);
  expect(answer).not.toContain('class="start-step"');
  expect(answer).not.toContain('href="javascript:');
});

test('what a person typed to the 幕僚 stays as typed, and the answer is laid out', () => {
  expect(staffChat('user', '**先看這個**\n- 一')).toContain('<p class="body">**先看這個**\n- 一</p>');
  expect(staffChat('staff', '**先看這個**\n- 一')).toContain('<strong>先看這個</strong>');
});
