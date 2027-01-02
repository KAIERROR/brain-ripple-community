import type * as React from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import type { Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import { computerUseElsewhereText, desktopConfirm, desktopOnlyApproveText } from '@brain-ripple/contracts/desktop';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import { tierChangeRecord } from '@brain-ripple/contracts/members';
import { takeoverDesktopOnlyText } from '@brain-ripple/contracts/takeover-payment';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';

import type { DmApi } from './agent-thread/dm-api.ts';
import type { Agent } from './agents-api.ts';
import type { AgentsState } from './use-agents.ts';

const tauri = vi.hoisted(() => ({ desktop: true, behind: 0, invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
// The app answers the version check (desktop-ipc.tsx) with the same version unless it is `behind`; other calls go to the mock.
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? import('./desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL - tauri.behind) : tauri.invoke(cmd, args),
}));

const states: unknown[] = [];
// A server render runs no effects, so they are kept here and a test runs them, as React does once a card is on screen.
const effects: (() => unknown)[] = [];
vi.mock('react', async original => {
  const react = await original<typeof React>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const [value, set] = react.useState(initial);
      return [value, (next: unknown) => { states.push(next); set(next); }];
    },
    useEffect: (effect: () => unknown) => { effects.push(effect); },
  };
});

const {
  HumanPressRefused, approveOf, notSignedText, refreshProofNeeded, setSigner, signedByHuman, touchIdFailedText,
} = await import('./human-press.ts');
const { desktopMismatchText, resetDesktopReady } = await import('./desktop-ipc.tsx');
const { httpAgentsApi } = await import('./agents-api.ts');
const { httpS5aApi } = await import('./s5a-api.ts');
const { httpMembersApi } = await import('./members-api.ts');
const { httpDmApi } = await import('./agent-thread/dm-api.ts');
const { httpReviewsApi } = await import('./dispatch-reviews.ts');
const { ApprovalInline } = await import('./agent-thread/agent-dm.tsx');
const { RaiseCard } = await import('./agent-thread/raise-card.tsx');
const { InlineDecision } = await import('./agent-thread/inline-decision.tsx');
const { ApprovalCard, StaffChat } = await import('./agents-views.tsx');
const { ApprovalCardView } = await import('./cards/approval-card.tsx');
const { AllowApp } = await import('./cards/allow-app.tsx');
const { AllowTool } = await import('./cards/allow-tool.tsx');
const { DecisionCardView } = await import('./cards/decision-card.tsx');
const { TakeoverCardView } = await import('./cards/takeover-card.tsx');
const { ChangeDraftCard } = await import('./change-drafts.tsx');
const { NeedsMe } = await import('./home.tsx');
const { TierChangeList, TierChangePanel } = await import('./members-views.tsx');
const { PeopleAdvanced } = await import('./people-advanced.tsx');

const me = 'usr_alice';
const proof = 'P'.repeat(86);
const made = '2026-12-16T01:02:03.456Z';
const later = '2099-01-01T00:00:00.000Z';
const press = { detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) } };
const click = { detail: 1, x: 30, y: 12, rect: { left: 10, top: 5, width: 80, height: 24 } };

const approval = (extra: Partial<Approval> = {}): Approval => ({
  id: 'apr_1', tenant_id: 'tnt_belltech', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: me, action: '對外寄出郵件',
  detail: '寄給客戶', status: 'pending', decided_by: null, decided_at: null, created_at: made, expires_at: later, ...extra,
});
const decision: DecisionCard = {
  id: 'dcc_1', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: me, question: '報告要用哪個版本？',
  options: [{ id: 'short', label: '一頁摘要', detail: '' }, { id: 'full', label: '完整報告', detail: '' }],
  recommended: null, risk: '', on_timeout: 'stay', status: 'pending', answer: null, answered_at: null, due_at: later, created_at: made,
};
const raise: LevelRaise = {
  id: 'lvr_1', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: me, from_level: 'A1', to_level: 'A2', abilities: [],
  reason: '要發到頻道', status: 'pending', decided_at: null, created_at: made,
};
const change = tierChangeRecord.parse({
  id: 'tch_1', kind: 'promote', subject: 'agent', target_id: 'agt_research', target_name: '研究員', from_tier: 'outer', to_tier: 'inner',
  requested_by: 'usr_bob', requested_by_name: 'Bob', status: 'pending_confirmation', created_at: made, expires_at: later,
});
const takeover: TakeoverCard = {
  id: 'tko_1', task_id: 'tsk_1', agent_name: '研究助理', reason: 'captcha',
  site_origin: 'https://example.com', note: '', state: 'waiting', expires_at: later, created_at: made, resolved_at: null, reopened_at: null,
};

/** Called when a card was answered and leaves the list. */
const settled = vi.fn();
const agents: AgentsState = {
  api: httpAgentsApi, role: 'member', permissions: undefined, tier: undefined, companyName: undefined, identity: 'ok', isAdmin: false,
  agents: [], agentMap: new Map(), tasks: new Map(), openTasks: [], openTasksRead: 'ok', approvals: [approval()], staff: [],
  loaded: true, resync: 0, refresh: vi.fn(), reloadAgents: vi.fn(), remember: vi.fn(), addStaff: vi.fn(), addAgent: vi.fn(),
  settle: settled, report: vi.fn(), bridges: undefined, readBridges: vi.fn(),
};
const dm: DmApi = httpDmApi(httpAgentsApi, () => () => undefined);

interface Props extends Record<string, unknown> { children?: ReactNode; onClick?: (event: typeof press) => void }
type Found = ReactElement<Props>;
function find(tree: ReactNode, wanted: (element: Found) => boolean): Found | undefined {
  if (Array.isArray(tree)) return tree.map(item => find(item as ReactNode, wanted)).find(Boolean);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return undefined;
  const element = tree as Found;
  return wanted(element) ? element : find(element.props.children, wanted);
}
/** Runs a component with state as React does and hands back what it rendered. `during` acts on the first render. */
function shown(component: () => ReactNode, during?: (tree: ReactNode) => void): ReactNode {
  let tree: ReactNode;
  let first = true;
  function Shown() {
    tree = component();
    if (first) { first = false; during?.(tree); }
    return null;
  }
  renderToStaticMarkup(<Shown />);
  return tree;
}
function pressButton(tree: ReactNode, name: string) {
  const button = find(tree, element => element.type === 'button' && element.props.children === name);
  expect(button?.props.onClick, name).toBeTypeOf('function');
  button?.props.onClick?.(press);
}
/** The onX prop the page gave to a card inside it. */
function given(tree: ReactNode, type: unknown, prop: string): unknown {
  const value = find(tree, item => item.type === type)?.props[prop];
  expect(value, prop).toBeTypeOf('function');
  return value;
}

/** The app: desktop_confirm signs, or refuses with `refuse` (not_paired: no key here for this person). */
function app(refuse?: string) {
  tauri.invoke.mockImplementation(cmd => {
    // Tauri rejects with the command's error value, a plain string (computer_use_app.rs).
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    if (cmd === 'desktop_confirm') return refuse ? Promise.reject(refuse) : Promise.resolve({ proof, bridge_id: 'brg_1' });
    return Promise.resolve(cmd === 'confirm_human_click' ? null : true);
  });
}
const asked = (cmd: string) => tauri.invoke.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args);
const signedFields = () => asked('desktop_confirm').map(args => desktopConfirm.parse((args as { input: unknown }).input).fields);

/** The server: keeps every body and answers 400 with `message` (the answer itself does not matter here). Asked whether
 *  a proof is needed now, it answers `needed`, and keeps nothing. */
const sent: { path: string; body: unknown }[] = [];
const proofs = { needed: true, asked: 0 };
function server(message: string) {
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
    if (path.includes(agentApiPaths.computerUseProofNeeded)) {
      proofs.asked += 1;
      return Promise.resolve(Response.json({ needed: proofs.needed }));
    }
    sent.push({ path, body: JSON.parse(init.body as string) as unknown });
    return Promise.resolve(Response.json({ error: { code: 'BAD_REQUEST', message, retryable: false } }, { status: 400 }));
  }));
}

beforeEach(async () => {
  tauri.desktop = true;
  tauri.invoke.mockReset();
  settled.mockReset();
  sent.length = 0;
  states.length = 0;
  effects.length = 0;
  app();
  server(desktopOnlyApproveText);
  setSigner({ tenant_id: 'tnt_belltech', user_id: me });
  proofs.needed = true;
  await refreshProofNeeded();
  proofs.asked = 0;
});
afterEach(() => { vi.unstubAllGlobals(); });

/** The approval card waiting now: an ordinary one unless a test puts another there. */
const waiting = () => agents.approvals[0] ?? approval();
const inlineApproval = (appMac: string | null = null) => {
  const element = find(shown(() => ApprovalInline({ approval: waiting(), agents, me, dm, appMac, onDecided: settled })), item => item.type === InlineDecision);
  return shown(() => InlineDecision(element?.props as unknown as Parameters<typeof InlineDecision>[0]));
};
const inlineRaise = () => {
  const element = find(shown(() => RaiseCard({ raise, me, dm })), item => item.type === InlineDecision);
  return shown(() => InlineDecision(element?.props as unknown as Parameters<typeof InlineDecision>[0]));
};
const home = () => shown(() => NeedsMe({
  agents, api: httpS5aApi, me, dm, count: 3, raises: [],
  inbox: {
    cards: [decision], kept: [], takeovers: [takeover], answered: settled, updateTakeover: settled,
    keep: vi.fn(), dropKept: vi.fn(), refresh: vi.fn(), refreshTakeovers: vi.fn(),
  },
  reviews: { api: httpReviewsApi(me), cards: [], failed: false, reload: vi.fn(), answer: vi.fn() },
}));
const homeCard = (type: unknown, during?: (tree: ReactNode) => void) => {
  const element = find(home(), item => item.type === type);
  expect(element).toBeDefined();
  return shown(() => (type as (props: unknown) => ReactNode)(element?.props), during);
};
const pickFull = (tree: ReactNode) => {
  const radio = find(tree, element => element.type === 'input' && element.props['value'] === 'full');
  (radio?.props['onChange'] as () => void)();
};
/** The card as the 幕僚 conversation shows it, with what that page hands to it. The person is the 幕僚's owner. */
const staff = () => {
  const state: AgentsState = {
    ...agents, agents: [{ id: 'agt_staff', kind: 'staff', name: '我的幕僚', owner_id: me, my_use: 'approve', runtime: 'bridge' } as Agent],
    staff: [{ id: 'stm_1', owner_id: me, role: 'staff', body: '這一步要你核准。', task_id: 'tsk_1', approval_id: 'apr_1', created_at: made }],
  };
  const page = shown(() => StaffChat({ agents: state, channels: [], context: {}, subscribe: () => () => undefined }));
  const card = find(page, item => item.type === ApprovalCard);
  expect(card).toBeDefined();
  return ApprovalCard(card?.props as unknown as Parameters<typeof ApprovalCard>[0]);
};
const members = () => {
  const page = shown(() => PeopleAdvanced({
    api: httpMembersApi, me, settings: undefined, changes: [change], changesProblem: '',
    onChanges: vi.fn(), onSettings: vi.fn(), onPeople: vi.fn(), onOrgUnits: vi.fn(), onAudit: vi.fn(), onStale: vi.fn(),
  }));
  const onAction = given(page, TierChangePanel, 'onAction') as Parameters<typeof TierChangePanel>[0]['onAction'];
  const panel = TierChangePanel({ changes: [change], me, settings: undefined, error: '', onAction });
  effects.length = 0; // The page above has effects of its own (it needs a window): only the list's are kept.
  return TierChangeList(find(panel, item => item.type === TierChangeList)?.props as unknown as Parameters<typeof TierChangeList>[0]);
};

const apr = { kind: 'approval', id: 'apr_1', answer: 'approve' };
// Every place an approve is pressed, what the app must sign for it, and what reaches the server.
const places: { name: string; tree: () => ReactNode; button: string; about: object; path: string; body: object }[] = [
  { name: '首頁的核准卡', tree: () => homeCard(ApprovalCardView), button: '核准', about: apr, path: '/api/approvals/apr_1', body: { decision: 'approve' } },
  { name: '對話裡的核准卡', tree: inlineApproval, button: '核准這一次', about: apr, path: '/api/approvals/apr_1', body: { decision: 'approve', via: 'button' } },
  { name: 'Agent 頁的核准卡', tree: staff, button: '核准', about: apr, path: '/api/approvals/apr_1', body: { decision: 'approve', via: 'button' } },
  { name: '放寬卡', tree: inlineRaise, button: '只放寬這件工作', about: { kind: 'approval', id: 'lvr_1', answer: 'approve' }, path: '/api/level-raises/lvr_1', body: { decision: 'approve' } },
  { name: '決策卡', tree: () => homeCard(DecisionCardView, pickFull), button: '選「完整報告」並送出', about: { kind: 'decision', id: 'dcc_1', answer: 'full' }, path: '/api/decision-cards/dcc_1', body: { option_id: 'full' } },
  { name: '職等確認', tree: members, button: '確認', about: { kind: 'tier_change', id: 'tch_1', answer: 'confirm' }, path: '/api/tier-changes/tch_1/confirm', body: {} },
  { name: '請你接手', tree: () => homeCard(TakeoverCardView), button: '完成了，繼續', about: { kind: 'takeover', id: 'tko_1', answer: 'done' }, path: '/api/takeovers/tko_1', body: { result: 'done' } },
];

test.each(places)('$name：送出的內容帶證明，簽的是這張卡、這個答案、卡片建立的時間', async ({ tree, button, about, path, body }) => {
  pressButton(tree(), button);
  await vi.waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]?.path).toContain(path);
  expect(sent[0]?.body).toMatchObject({ ...body, desktop_proof: proof });
  expect(signedFields()).toEqual([{ ...about, scope: 'once', tenant_id: 'tnt_belltech', user_id: me, issued_at: made }]);
  expect((asked('desktop_confirm')[0] as { input: { click: unknown } }).input.click).toEqual(click);
  // One press is checked once: the signature checks the click, so nothing used it up before.
  expect(asked('confirm_human_click')).toEqual([]);
});

test.each(places)('$name：App 不簽就不送出', async ({ tree, button }) => {
  app('not_human');
  pressButton(tree(), button);
  await vi.waitFor(() => { expect(asked('desktop_confirm')).toHaveLength(1); });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(sent).toEqual([]);
});

test.each(places)('$name：純瀏覽器不帶證明；伺服器不收時卡片還在等，並說要到桌面 App 按', async ({ name, tree, button, body }) => {
  tauri.desktop = false;
  pressButton(tree(), button);
  await vi.waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]?.body).toMatchObject(body);
  expect(sent[0]?.body).not.toHaveProperty('desktop_proof');
  expect(tauri.invoke).not.toHaveBeenCalled();
  const words = name === '請你接手' ? takeoverDesktopOnlyText : desktopOnlyApproveText;
  await vi.waitFor(() => { expect(states).toContain(words); });
  expect(settled).not.toHaveBeenCalled();
});

test.each(places)('$name：伺服器說現在不用證明，就不叫 App 簽（App 每次簽都問 Touch ID）；照舊確認同一次點擊，不帶證明送出', async ({ tree, button, about, body }) => {
  proofs.needed = false;
  await refreshProofNeeded();
  pressButton(tree(), button);
  await vi.waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]?.body).toMatchObject(body);
  expect(sent[0]?.body).not.toHaveProperty('desktop_proof');
  expect(asked('desktop_confirm')).toEqual([]);
  // A decision card is pressed as a choice, every other card as an approve.
  const action = 'kind' in about && about.kind === 'decision' ? 'decide' : 'approve';
  expect(asked('confirm_human_click')).toEqual([{ action, click }]);
});

/** Runs what the rendered components do once on screen, then undoes it (timers). */
function appear() {
  for (const effect of effects.splice(0)) {
    const undo = effect();
    if (typeof undo === 'function') (undo as () => void)();
  }
}

test.each(places)('$name：卡片出現時再問一次要不要證明，第一次按就叫 App 簽', async ({ tree, button }) => {
  // Learned before the run that uses Computer Use started.
  proofs.needed = false;
  await refreshProofNeeded();
  proofs.needed = true;
  proofs.asked = 0;
  const card = tree();
  appear();
  // The decision card renders twice here (the test picks an option), so its effect is kept twice.
  await vi.waitFor(() => { expect(proofs.asked).toBeGreaterThan(0); });
  await new Promise(resolve => setTimeout(resolve, 20));
  pressButton(card, button);
  await vi.waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]?.body).toMatchObject({ desktop_proof: proof });
});

test('準備好的變更：卡片出現時再問一次要不要證明，第一次按就叫 App 簽', async () => {
  proofs.needed = false;
  await refreshProofNeeded();
  proofs.needed = true;
  proofs.asked = 0;
  const confirm = vi.fn(() => Promise.resolve());
  const id = 'chd_' + 'a'.repeat(32);
  const card = shown(() => ChangeDraftCard({
    view: {
      id, agent_id: 'agt_mine', status: 'open', created_at: made, expires_at: later, version: '1'.repeat(64),
      kind: 'invite', email: 'new@example.test', tier: 'guest', channels: [], valid_days: 7, outside_domain: false,
    },
    settings: undefined, now: Date.parse(made), onConfirm: confirm, onCancel: () => Promise.resolve(),
  }));
  appear();
  await vi.waitFor(() => { expect(proofs.asked).toBe(1); });
  await new Promise(resolve => setTimeout(resolve, 20));
  pressButton(card, '確認');
  await vi.waitFor(() => { expect(confirm).toHaveBeenCalledExactlyOnceWith(proof); });
  expect(signedFields()).toMatchObject([{ kind: 'change_draft', id, answer: 'apply', issued_at: made }]);
});

test('每按一次就再問伺服器要不要證明，下一次照新的答案；問不到就請 App 簽', async () => {
  proofs.needed = false;
  await refreshProofNeeded();
  proofs.needed = true;
  await expect(sign()).resolves.toBeUndefined();
  expect(asked('desktop_confirm')).toEqual([]);
  await vi.waitFor(() => { expect(proofs.asked).toBe(2); });
  await expect(sign()).resolves.toBe(proof);
  expect(asked('desktop_confirm')).toHaveLength(1);
  proofs.needed = false;
  await refreshProofNeeded();
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))));
  await refreshProofNeeded();
  await expect(sign()).resolves.toBe(proof);
  expect(asked('desktop_confirm')).toHaveLength(2);
});

test.each([
  { name: '首頁的核准卡', tree: () => homeCard(ApprovalCardView), button: '拒絕' },
  { name: '首頁的核准卡', tree: () => homeCard(ApprovalCardView), button: '保留草稿' },
  { name: '對話裡的核准卡', tree: inlineApproval, button: '拒絕' },
  { name: 'Agent 頁的核准卡', tree: staff, button: '拒絕' },
  { name: '放寬卡', tree: inlineRaise, button: '不放寬' },
  { name: '職等確認', tree: members, button: '拒絕' },
])('$name「$button」不簽，也不帶證明', async ({ tree, button }) => {
  pressButton(tree(), button);
  await vi.waitFor(() => { expect(sent).toHaveLength(1); });
  expect(asked('desktop_confirm')).toEqual([]);
  expect(asked('confirm_human_click')).toHaveLength(1);
  expect(sent[0]?.body ?? {}).not.toHaveProperty('desktop_proof');
});

test('伺服器要證明時，畫面說伺服器那句話；其他 400 不照抄', async () => {
  const answers = [
    () => httpS5aApi.decideApproval('apr_1', 'approve'), () => httpAgentsApi.decide('apr_1', 'approve'),
    () => dm.decideLevelRaise('lvr_1', 'approve'), () => httpS5aApi.answerDecisionCard('dcc_1', 'full'),
    () => httpMembersApi.confirmTierChange('tch_1'),
  ];
  for (const answer of answers) await expect(answer()).rejects.toThrow(desktopOnlyApproveText);
  await expect(httpS5aApi.resolveTakeover('tko_1', 'done')).rejects.toThrow(takeoverDesktopOnlyText);
  server(computerUseElsewhereText);
  for (const answer of answers) await expect(answer()).rejects.toThrow(computerUseElsewhereText);
  server('內部細節：不該出現在畫面上');
  for (const answer of answers) await expect(answer()).rejects.not.toThrow('內部細節');
});

const sign = () => signedByHuman('approve', { kind: 'approval', id: 'apr_1', answer: 'approve', issued_at: made }, press);

test('這台 Mac 沒有替我配對、或還不知道是誰：照舊確認同一次點擊，不帶證明送出', async () => {
  app('not_paired');
  await expect(sign()).resolves.toBeUndefined();
  expect(asked('desktop_confirm')).toHaveLength(1);
  app();
  setSigner(undefined);
  await expect(sign()).resolves.toBeUndefined();
  expect(asked('desktop_confirm')).toHaveLength(1);
  expect(asked('confirm_human_click')).toEqual([{ action: 'approve', click }, { action: 'approve', click }]);
});

test('App 拒絕簽：說原因，什麼都不送；Touch ID 由 App 自己問，網頁不再問一次', async () => {
  for (const [code, words] of [
    ['refused', notSignedText], ['invalid', notSignedText], ['正在更新伺服器連線，請稍後再試。', '正在更新伺服器連線，請稍後再試。'],
    ['Command desktop_confirm not found', notSignedText],
    ['computer_use_running', 'Agent 正在操作這台 Mac'], ['not_mouse', touchIdFailedText],
  ] as const) {
    app(code);
    await expect(sign(), code).rejects.toThrow(words);
    await expect(sign(), code).rejects.toBeInstanceOf(HumanPressRefused);
  }
  expect(asked('confirm_with_touch_id')).toEqual([]);
  expect(asked('confirm_human_click')).toEqual([]);
});

test.each([
  { name: '首頁的核准卡', tree: () => homeCard(ApprovalCardView), button: '核准' },
  { name: '對話裡的核准卡', tree: () => inlineApproval(), button: '核准這一次' },
  { name: 'Agent 頁的核准卡', tree: () => staff(), button: '核准' },
])('$name：Computer Use 的一步用自己的種類簽；沒通過 Touch ID 就不送', async ({ tree, button }) => {
  // Signed even when the server says no proof is needed now.
  agents.approvals = [approval({ kind: 'computer_use', action: 'computer_use.click' })];
  proofs.needed = false;
  await refreshProofNeeded();
  try {
    app('not_mouse');
    pressButton(tree(), button);
    await vi.waitFor(() => { expect(states).toContain(touchIdFailedText); });
    expect(sent).toEqual([]);
    app();
    pressButton(tree(), button);
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    expect(signedFields().map(fields => [fields.kind, fields.scope])).toEqual([['computer_use_step', 'once'], ['computer_use_step', 'once']]);
    expect(sent[0]?.body).toMatchObject({ decision: 'approve', desktop_proof: proof });
  } finally {
    agents.approvals = [approval()];
  }
});

test.each([
  { name: '首頁的核准卡', tree: () => homeCard(ApprovalCardView), button: '核准' },
  { name: '對話裡的核准卡', tree: () => inlineApproval(), button: '核准這一次' },
  { name: 'Agent 頁的核准卡', tree: () => staff(), button: '核准' },
])('$name：外部工具的卡照一般核准簽，只這一次，不當成 Computer Use 的一步', async ({ tree, button }) => {
  agents.approvals = [approval({ action: 'mcp.call', allow_tool_bridge_id: 'brg_1' })];
  try {
    pressButton(tree(), button);
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    expect(signedFields().map(fields => [fields.kind, fields.scope])).toEqual([['approval', 'once']]);
    expect(sent[0]?.body).toMatchObject({ decision: 'approve', scope: 'once', desktop_proof: proof });
  } finally {
    agents.approvals = [approval()];
  }
});

// 「這次對話、這個工具都允許」 in the three places an approval card shows. When it shows: cards/allow-tool.test.tsx.
const allowPlaces = [
  { name: '首頁的核准卡', tree: () => homeCard(ApprovalCardView) },
  { name: '對話裡的核准卡', tree: () => inlineApproval() },
  { name: 'Agent 頁的核准卡', tree: () => staff() },
];
/** Presses it as on the Mac that opened the card. */
function pressAllow(tree: ReactNode) {
  const props = find(tree, item => item.type === AllowTool)?.props as unknown as Parameters<typeof AllowTool>[0] | undefined;
  expect(props?.card.allow_tool_bridge_id).toBe('brg_1');
  expect(props?.disabled).toBe(false);
  if (props) props.onPress(signedByHuman('approve', approveOf(props.card), press, 'conversation_tool'));
}
async function withMcpCard(run: () => Promise<void>) {
  agents.approvals = [approval({ action: 'mcp.notes.search', allow_tool_bridge_id: 'brg_1' })];
  try { await run(); } finally { agents.approvals = [approval()]; }
}

test.each(allowPlaces)('$name：整段對話允許一個工具，簽的和送的都是 conversation_tool', async ({ tree }) => {
  await withMcpCard(async () => {
    pressAllow(tree());
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    expect(sent[0]?.path).toContain('/api/approvals/apr_1');
    expect(sent[0]?.body).toMatchObject({ decision: 'approve', scope: 'conversation_tool', desktop_proof: proof });
    expect(signedFields()).toEqual([{ ...apr, scope: 'conversation_tool', tenant_id: 'tnt_belltech', user_id: me, issued_at: made }]);
  });
});

test.each(allowPlaces)('$name：伺服器說現在不用證明，整段對話的允許還是要 App 簽；App 不簽就不送', async ({ tree }) => {
  proofs.needed = false;
  await refreshProofNeeded();
  await withMcpCard(async () => {
    app('not_mouse');
    pressAllow(tree());
    await vi.waitFor(() => { expect(states).toContain(touchIdFailedText); });
    expect(sent).toEqual([]);
    app();
    pressAllow(tree());
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    expect(signedFields().map(fields => [fields.kind, fields.scope])).toEqual([['approval', 'conversation_tool'], ['approval', 'conversation_tool']]);
    expect(sent[0]?.body).toMatchObject({ decision: 'approve', scope: 'conversation_tool', desktop_proof: proof });
  });
});

test.each(allowPlaces)('$name：伺服器不收整段對話的允許時，卡片還在等，畫面說原因', async ({ tree }) => {
  await withMcpCard(async () => {
    pressAllow(tree());
    await vi.waitFor(() => { expect(states).toContain(desktopOnlyApproveText); });
    expect(sent).toHaveLength(1);
    expect(settled).not.toHaveBeenCalled();
  });
});

test.each(allowPlaces)('$name：伺服器建不了整段對話的允許時，說沒有允許成功、這一步還沒做；只核准一次的 400 照舊', async ({ tree }) => {
  server('請確認請求欄位。');
  await withMcpCard(async () => {
    pressAllow(tree());
    await vi.waitFor(() => { expect(states).toContain('沒有允許成功，這一步還沒做。這張卡還在等你，請改按卡片上的其他按鈕。'); });
    expect(sent).toHaveLength(1);
    expect(settled).not.toHaveBeenCalled();
  });
  for (const once of [() => httpS5aApi.decideApproval('apr_1', 'approve', proof, 'once'), () => httpAgentsApi.decide('apr_1', 'approve', 'button', proof, 'once')]) {
    await expect(once()).rejects.toThrow('請檢查填寫的資料後再試一次。');
  }
});

// 「這次對話、這個 App：看、捲動、打字都允許」 is on the step card in an Agent DM. When it shows: cards/allow-app.test.tsx.
const stepCard = () => approval({
  kind: 'computer_use', action: 'computer_use.click', bridge_id: 'brg_1',
  computer_use: { app: { bundle_id: 'com.apple.TextEdit', name: '文字編輯' }, act: 'click', target: '儲存', text_preview: null },
});
const appButton = (tree: ReactNode) => find(tree, item => item.type === AllowApp)?.props as unknown as Parameters<typeof AllowApp>[0] | undefined;
async function withStepCard(run: () => Promise<void>) {
  agents.approvals = [stepCard()];
  try { await run(); } finally { agents.approvals = [approval()]; }
}

test('對話裡的步驟卡：整段對話允許一個 App，簽的和送的都是 conversation_app', async () => {
  await withStepCard(async () => {
    const button = appButton(inlineApproval('brg_1'));
    expect(button).toMatchObject({ cardId: 'apr_1', mac: 'brg_1', disabled: false });
    button?.onPress(press);
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    expect(sent[0]?.path).toContain('/api/approvals/apr_1');
    expect(sent[0]?.body).toMatchObject({ decision: 'approve', scope: 'conversation_app', desktop_proof: proof });
    expect(signedFields()).toEqual([{
      ...apr, kind: 'computer_use_step', scope: 'conversation_app', tenant_id: 'tnt_belltech', user_id: me, issued_at: made,
    }]);
  });
});

test('對話裡的步驟卡：App 不簽，整段對話的允許就不送，畫面說原因', async () => {
  await withStepCard(async () => {
    app('not_mouse');
    appButton(inlineApproval('brg_1'))?.onPress(press);
    await vi.waitFor(() => { expect(states).toContain(touchIdFailedText); });
    expect(signedFields().map(fields => fields.scope)).toEqual(['conversation_app']);
    expect(sent).toEqual([]);
    expect(settled).not.toHaveBeenCalled();
  });
});

test('對話裡的步驟卡：伺服器不收整個 App 的允許時，卡片還在等，畫面說原因', async () => {
  await withStepCard(async () => {
    appButton(inlineApproval('brg_1'))?.onPress(press);
    await vi.waitFor(() => { expect(states).toContain(desktopOnlyApproveText); });
    expect(sent).toHaveLength(1);
    expect(settled).not.toHaveBeenCalled();
  });
});

test('沒有說是哪台 Mac 的卡，或不是我能決定的卡：沒有整個 App 都允許的按鈕', () => {
  try {
    agents.approvals = [stepCard()];
    expect(appButton(inlineApproval())?.mac).toBeNull();
    agents.approvals = [{ ...stepCard(), origin_user_id: 'usr_bob' }];
    expect(appButton(inlineApproval('brg_1'))).toBeUndefined();
  } finally {
    agents.approvals = [approval()];
  }
});

test('對話裡的核准卡：可以允許整段對話的卡，不說每次都要你核准', () => {
  const caption = (card: Approval, appMac: string | null = null) => (find(shown(() => ApprovalInline({ approval: card, agents, me, dm, appMac, onDecided: settled })), item => item.type === InlineDecision)
    ?.props as unknown as Parameters<typeof InlineDecision>[0]).caption;
  expect(caption(approval({ action: 'mcp.notes.search', allow_tool_bridge_id: 'brg_1' }))).toBe('這是 A3 對外動作，要你核准。');
  expect(caption(stepCard(), 'brg_1')).toBe('這是 A3 對外動作，要你核准。');
  expect(caption(stepCard())).toBe('這是 A3 對外動作，每次都要你核准。');
  expect(caption(approval())).toBe('這是 A3 對外動作，每次都要你核准。');
});

async function neverSentUnsigned(kind: 'approval' | 'computer_use_step', scope: 'conversation_tool' | 'conversation_app') {
  const allow = () => signedByHuman('approve', { kind, id: 'apr_1', answer: 'approve', issued_at: made }, press, scope);
  tauri.desktop = false;
  await expect(allow(), 'browser').rejects.toThrow(notSignedText);
  tauri.desktop = true;
  setSigner(undefined);
  await expect(allow(), 'nobody signed in').rejects.toThrow(notSignedText);
  expect(tauri.invoke).not.toHaveBeenCalled();
  setSigner({ tenant_id: 'tnt_belltech', user_id: me });
  for (const [code, words] of [['not_paired', notSignedText], ['invalid', notSignedText], ['not_mouse', touchIdFailedText]] as const) {
    app(code);
    await expect(allow(), code).rejects.toThrow(words);
    await expect(allow(), code).rejects.toBeInstanceOf(HumanPressRefused);
  }
  expect(asked('confirm_human_click')).toEqual([]);
  expect(asked('confirm_with_touch_id')).toEqual([]);
}

test('整段對話的允許沒有簽名就不送：瀏覽器、不知道是誰、沒配對、App 拒絕', async () => {
  await neverSentUnsigned('approval', 'conversation_tool');
});

test('整段對話允許一個 App 也要簽名才送：瀏覽器、不知道是誰、沒配對、App 拒絕，都不送', async () => {
  await neverSentUnsigned('computer_use_step', 'conversation_app');
});

test('點擊在第一個 await 之前就讀好（React 處理完就清掉 currentTarget）', async () => {
  const event: { detail: number; clientX: number; clientY: number; currentTarget: typeof press.currentTarget | null } = { ...press };
  const human = signedByHuman('approve', { kind: 'approval', id: 'apr_1', answer: 'approve', issued_at: made }, event as typeof press);
  event.currentTarget = null;
  await expect(human).resolves.toBe(proof);
});

test('沒有配對而改用舊的確認時，用的也是先讀好的點擊', async () => {
  app('not_paired');
  const event: { detail: number; clientX: number; clientY: number; currentTarget: typeof press.currentTarget | null } = { ...press };
  const human = signedByHuman('approve', { kind: 'approval', id: 'apr_1', answer: 'approve', issued_at: made }, event as typeof press);
  event.currentTarget = null;
  await expect(human).resolves.toBeUndefined();
  expect(asked('confirm_human_click')).toEqual([{ action: 'approve', click }]);
});

test('準備好的變更在沒有配對的 Mac 上一律要 Touch ID：滑鼠點也要，鍵盤按只問一次，沒通過就不送', async () => {
  const about = { kind: 'change_draft', id: 'chd_' + 'a'.repeat(32), answer: 'apply', issued_at: made } as const;
  const unsigned = [() => { app('not_paired'); }, () => { app(); setSigner(undefined); }];
  for (const setUp of unsigned) {
    setUp();
    await expect(signedByHuman('approve', about, press)).resolves.toBeUndefined();
  }
  expect(asked('confirm_human_click')).toEqual([{ action: 'approve', click }, { action: 'approve', click }]);
  expect(asked('confirm_with_touch_id')).toHaveLength(2);

  const answers = (clicked: () => Promise<unknown>, touched: boolean) => {
    tauri.invoke.mockReset().mockImplementation(cmd => cmd === 'confirm_human_click' ? clicked() : Promise.resolve(touched));
  };
  // Tauri rejects with the command's error value, not an Error.
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  const refused = (code: string) => () => Promise.reject({ code, message: '這個點擊不是真人操作，已拒絕。' });
  answers(refused('not_mouse'), true);
  await expect(signedByHuman('approve', about, press)).resolves.toBeUndefined();
  expect(asked('confirm_with_touch_id')).toHaveLength(1);
  answers(() => Promise.resolve(null), false);
  await expect(signedByHuman('approve', about, press)).rejects.toThrow(touchIdFailedText);
  answers(refused('not_human'), true);
  await expect(signedByHuman('approve', about, press)).rejects.toThrow('這個點擊不是真人操作');
  expect(asked('confirm_with_touch_id')).toEqual([]);
});

test('準備好的變更：伺服器說現在不用證明時，滑鼠點也要 Touch ID，沒通過就不送', async () => {
  const about = { kind: 'change_draft', id: 'chd_' + 'a'.repeat(32), answer: 'apply', issued_at: made } as const;
  proofs.needed = false;
  await refreshProofNeeded();
  await expect(signedByHuman('approve', about, press)).resolves.toBeUndefined();
  expect(asked('desktop_confirm')).toEqual([]);
  expect(asked('confirm_human_click')).toEqual([{ action: 'approve', click }]);
  expect(asked('confirm_with_touch_id')).toHaveLength(1);
  tauri.invoke.mockReset().mockImplementation(cmd => Promise.resolve(cmd === 'confirm_human_click' ? null : false));
  await expect(signedByHuman('approve', about, press)).rejects.toThrow(touchIdFailedText);
});

test('App 和伺服器的版本不合：說要更新哪一邊，不簽也不送', async () => {
  try {
    for (const [behind, ready] of [[1, 'update_app'], [-1, 'update_server']] as const) {
      tauri.behind = behind;
      resetDesktopReady();
      await expect(sign(), ready).rejects.toThrow(desktopMismatchText(ready));
    }
    expect(tauri.invoke).not.toHaveBeenCalled();
  } finally {
    tauri.behind = 0;
    resetDesktopReady();
  }
});
