import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { agentMentionIds, agentToken, matchAgents, safeLink } from './agent-mentions.ts';
import { AgentText } from './agent-text.tsx';
import type { Agent, AgentTask, Approval, Bridge } from './agents-api.ts';
import {
  ApprovalCard, approvalButtons, BridgeItem, bridgeOfflineText, EmergencyStopView, modelLabel, nextStop, SystemPromptField, sortBridges, systemPromptNotice, TaskCard,
} from './agents-views.tsx';
import type { StopState } from './agents-views.tsx';
import { createMockAgents } from './mock-agents.ts';
import { parseRoute, routeHash } from './route.ts';
import { Sidebar } from './sidebar.tsx';

const time = '2026-12-04T01:00:00.000Z';
const agent = (id: string, name: string, kind: Agent['kind'], extra: Partial<Agent> = {}): Agent => ({
  id, tenant_id: 'tnt_x', kind, name, avatar: null, owner_id: 'usr_alice', runtime: 'bridge', model: { engine: 'claude', model: '' },
  scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: name, skills: [], examples: [] },
  home_channel_id: null, status: 'idle', template_id: null, created_at: time, updated_at: time, my_use: 'approve', ...extra,
});
const staff = agent('agt_staff', '幕僚 Agent', 'staff');
const pm = agent('agt_pm', '產品經理', 'team', { my_use: 'assign' });
const mine = agent('agt_mine', '研究助理', 'personal');

afterEach(() => { vi.useRealTimers(); });

test('mention menu lists only agents from GET /api/agents, never the 幕僚 itself', () => {
  // Carol's list does not contain 產品經理, so the menu cannot offer it.
  expect(matchAgents([staff, mine], '產品')).toEqual([]);
  expect(matchAgents([staff, pm, mine], '')).toEqual([pm, mine]);
  expect(matchAgents([staff, pm, mine], '產品')).toEqual([pm]);
  const body = `請 ${agentToken(pm)} 整理 S3 驗收清單`;
  expect(body).toBe('請 @[產品經理](agt_pm) 整理 S3 驗收清單');
  expect(agentMentionIds(body)).toEqual(['agt_pm']);
});

test('the Agent list shows company Agents with my own, without use level or status tags', () => {
  const render = (props: Partial<Parameters<typeof Sidebar>[0]>) => renderToStaticMarkup(
    <Sidebar route={{ view: 'home' }} section="agents" me="usr_alice" channels={[]} dms={[]} members={new Map()} unread={new Map()}
      companyAgents={[]} onNavigate={vi.fn()} {...props} />);
  const empty = render({ myAgents: [mine] });
  expect(empty).not.toContain('產品經理');
  expect(empty).toContain('研究助理');
  const withTeam = render({ companyAgents: [{ ...pm, status: 'busy' }], canCreateTeam: true });
  expect(withTeam).toContain('產品經理');
  expect(withTeam).not.toContain('>交辦<');
  expect(withTeam).not.toContain('aria-label="忙碌"');
  expect(withTeam).toContain('執行中');
  expect(withTeam).toContain('＋建立公司 Agent');
  expect(render({ canCreateTeam: false, companyAgents: [pm] })).not.toContain('＋建立公司 Agent');
});

const approval: Approval = {
  id: 'apr_1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice',
  action: '對外寄出郵件', detail: '寄給 <b>客戶</b>', status: 'pending', decided_by: null, decided_at: null,
  created_at: time, expires_at: '2026-12-05T01:00:00.000Z',
};
const before = Date.parse('2026-12-04T02:00:00.000Z');

test('approval card buttons (the asker only): a pending, unexpired card that I may decide, and not while busy', () => {
  expect(approvalButtons(approval, true, false, before)).toEqual({ enabled: true, open: true });
  expect(approvalButtons(approval, false, false, before).enabled).toBe(false);
  expect(approvalButtons(approval, true, true, before).enabled).toBe(false);
  expect(approvalButtons({ ...approval, status: 'approved' }, true, false, before)).toEqual({ enabled: false, open: false });
  expect(approvalButtons(approval, true, false, Date.parse('2026-12-06T00:00:00.000Z')).enabled).toBe(false);
  const decided = renderToStaticMarkup(<ApprovalCard approval={{ ...approval, status: 'rejected' }} agentName="產品經理"
    me="usr_alice" busy={false} onDecide={vi.fn()} />);
  expect(decided).toContain('已拒絕');
  expect(decided.match(/disabled=""/g)).toHaveLength(2);
  const open = { ...approval, expires_at: '2099-01-01T00:00:00.000Z' };
  const forAlice = renderToStaticMarkup(<ApprovalCard approval={open} agentName="產品經理" me="usr_alice" busy={false} onDecide={vi.fn()} />);
  expect(forAlice).not.toContain('disabled=""');
  const forBob = renderToStaticMarkup(<ApprovalCard approval={open} agentName="產品經理" me="usr_bob" busy={false} onDecide={vi.fn()} />);
  expect(forBob).toContain('只有原始提問人可以決定');
  expect(forBob.match(/disabled=""/g)).toHaveLength(2);
  // Detail is agent text: escaped, never HTML.
  expect(forBob).toContain('&lt;b&gt;客戶&lt;/b&gt;');
  const hidden = { ...open, hidden: true as const };
  const cancel = vi.fn();
  const hiddenForAlice = renderToStaticMarkup(<ApprovalCard approval={hidden} agentName="一位你看不到的 Agent" me="usr_alice"
    busy={false} onDecide={vi.fn()} onCancel={cancel} />);
  expect([...hiddenForAlice.matchAll(/<button([^>]*)>([^<]+)<\/button>/g)]
    .map(match => (match[1]?.includes('disabled=""') ? '(off) ' : '') + String(match[2]))).toEqual(['(off) 核准', '(off) 拒絕', '取消工作']);
  expect(hiddenForAlice).toContain('這個 Agent 你已經看不到，只能取消這件工作。');
  expect(hiddenForAlice).not.toContain('只有原始提問人可以決定');
  // bob gets no cancel for alice's task.
  const hiddenForBob = renderToStaticMarkup(<ApprovalCard approval={hidden} agentName="一位你看不到的 Agent" me="usr_bob"
    busy={false} onDecide={vi.fn()} onCancel={cancel} />);
  expect(hiddenForBob).not.toContain('取消工作');
  expect(hiddenForBob).toContain('只有原始提問人可以決定');
});

test('emergency stop asks first and only calls the API on 確定停止', () => {
  let state: StopState = { step: 'idle' };
  state = nextStop(state, { type: 'confirm', human: Promise.resolve() });
  expect(state).toEqual({ step: 'idle' });
  state = nextStop(state, { type: 'ask', scope: 'mine' });
  expect(state).toEqual({ step: 'confirm', scope: 'mine' });
  expect(nextStop(state, { type: 'cancel' })).toEqual({ step: 'idle' });
  state = nextStop(state, { type: 'confirm', human: Promise.resolve() });
  expect(state).toEqual({ step: 'stopping', scope: 'mine' });
  expect(nextStop(state, { type: 'cancel' })).toBe(state);
  expect(nextStop(state, { type: 'stopped', count: 3, complete: true })).toEqual({ step: 'done', count: 3, complete: true });
  for (const shown of [{ step: 'idle' }, { step: 'confirm', scope: 'mine' }, { step: 'done', count: 1, complete: true }] as const) {
    expect(renderToStaticMarkup(<EmergencyStopView state={shown} isAdmin={false} dispatch={vi.fn()} />)).toBe('');
  }
  const idle = renderToStaticMarkup(<EmergencyStopView state={{ step: 'idle' }} isAdmin dispatch={vi.fn()} />);
  expect(idle).toContain('緊急停止');
  expect(idle).toContain('停止<wbr/>全公司');
  expect(idle).not.toContain('確定停止');
  const admin = renderToStaticMarkup(<EmergencyStopView state={{ step: 'confirm', scope: 'tenant' }} isAdmin dispatch={vi.fn()} />);
  expect(admin).toContain('確定停止全公司所有執行中的 Agent 工作？');
  expect(renderToStaticMarkup(<EmergencyStopView state={{ step: 'done', count: 5, complete: true }} isAdmin dispatch={vi.fn()} />))
    .toContain('已停止 5 個工作');
});

test('a stop that is not complete asks for another press instead of reading like a plain success', () => {
  const state = nextStop({ step: 'stopping', scope: 'mine' }, { type: 'stopped', count: 2, complete: false });
  expect(state).toEqual({ step: 'done', count: 2, complete: false });
  const html = renderToStaticMarkup(<EmergencyStopView state={state} isAdmin dispatch={vi.fn()} />);
  expect(html).toContain('<p role="alert">停止沒有全部完成，請再按一次。已停止 2 個工作</p>');
  expect(html).not.toContain('role="status"');
  // The button to press again is right there.
  expect(html).toContain('緊急停止');
});

test('agent output is plain text; only allow-listed https links are clickable', () => {
  const html = renderToStaticMarkup(<AgentText text={'<img src=x onerror=alert(1)> 看 https://github.com/a/b 與 https://evil.example/x javascript:alert(1) @[產品經理](agt_pm)'} />);
  expect(html).not.toContain('<img');
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).toContain('<a href="https://github.com/a/b" target="_blank" rel="noopener noreferrer nofollow">');
  expect(html).not.toContain('href="https://evil.example');
  expect(html).not.toContain('href="javascript');
  expect(html).toContain('<span class="mention agent" data-agent="agt_pm">@產品經理</span>');
  expect(safeLink('https://user:pw@github.com/')).toBeNull();
  expect(safeLink('http://github.com/')).toBeNull();
  expect(safeLink('https://github.com.evil.example/')).toBeNull();
});

test('knowledge citations open the in-app document', () => {
  const html = renderToStaticMarkup(<AgentText text={'公告已發佈 [K1]。\n\n來源：\n[K1] [[kb:kbd_abc#標題-一|公告 › 標題一]]'} />);
  expect(html).toContain('href="#/kb-doc/kbd_abc/%E6%A8%99%E9%A1%8C-%E4%B8%80"');
  expect(html).toContain('>公告 › 標題一</a>');
  expect(html).not.toContain('[[kb:');
});

test('Drive citations open the file in Google Drive', () => {
  const html = renderToStaticMarkup(<AgentText text={'來源：[[drive:1AbC_d-9|第三季預算]] 和 [[drive:bad id|x]]'} />);
  expect(html).toContain('href="https://drive.google.com/open?id=1AbC_d-9"');
  expect(html).toContain('rel="noopener noreferrer nofollow"');
  expect(html).toContain('>第三季預算</a>');
  expect(html).toContain('[[drive:bad id|x]]');
});

test('task card: 等級 reads the level the task has now, never below the handoff', () => {
  const task = {
    id: 'tsk_1', status: 'running', agent_id: 'agt_pm', summary: null, error_message: null,
    executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
    handoff: { task: { title: '整理訪談' }, action_level: 'A1', data_level: 'internal' },
  } as unknown as AgentTask;
  expect(renderToStaticMarkup(<TaskCard task={task} agentName="助理" />)).toContain('A1 · 內部');
  expect(renderToStaticMarkup(<TaskCard task={{ ...task, data_level: 'confidential' }} agentName="助理" />)).toContain('A1 · 機密');
  expect(renderToStaticMarkup(<TaskCard task={{ ...task, handoff: { ...task.handoff, data_level: 'confidential' }, data_level: 'internal' }}
    agentName="助理" />)).toContain('A1 · 機密');
});

test('task card shows the executor, the model actually used and why it waits', () => {
  const task = {
    id: 'tsk_1', status: 'waiting_bridge', agent_id: 'agt_pm', summary: null, error_message: null,
    executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
    handoff: { task: { title: '整理 S3 驗收清單' }, action_level: 'A0', data_level: 'internal' },
  } as unknown as AgentTask;
  const waiting = renderToStaticMarkup(<TaskCard task={task} agentName="產品經理" onCancel={vi.fn()} />);
  expect(waiting).toContain('等待中：你的電腦（Brain Bridge）離線，上線後會繼續');
  expect(waiting).toContain('取消工作');
  const done = renderToStaticMarkup(<TaskCard task={{ ...task, status: 'succeeded',
    executor: { ...task.executor, model_used: 'claude-sonnet-5-5' } }} agentName="產品經理" onCancel={vi.fn()} />);
  expect(done).toContain('claude-sonnet-5-5');
  expect(done).not.toContain('取消工作');
});

test('agent routes round-trip through the URL hash', () => {
  for (const route of [{ view: 'agent', id: 'agt_x' }, { view: 'new-agent', kind: 'team' }, { view: 'settings' }] as const) {
    expect(parseRoute(routeHash(route))).toEqual(route);
  }
});

test('FAKE agent API follows the S3 script: handoff, A3 approval, emergency stop', async () => {
  vi.useFakeTimers();
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 10 });
  const events: ServerEvent[] = [];
  api.listen?.(event => { events.push(event); });
  const team = (await api.agents()).find(item => item.name === '產品經理');
  if (!team) throw new Error('fake team agent missing');
  expect(Object.keys(await api.agents().then(list => list[0] ?? {}))).not.toContain('system_prompt');
  const first = await api.staffRequest({ body: `請 ${agentToken(team)} 整理 S3 驗收清單` });
  expect(first.task?.agent_id).toBe(team.id);
  await vi.advanceTimersByTimeAsync(100);
  expect(events.some(event => event.type === 'task.updated' && event.task.status === 'succeeded')).toBe(true);
  const a3 = await api.staffRequest({ body: `${agentToken(team)} [A3] 寄給客戶`, action_level: 'A3' });
  await vi.advanceTimersByTimeAsync(100);
  const [pending] = await api.approvals();
  expect(pending?.task_id).toBe(a3.task?.id);
  await api.decide(pending?.id ?? '', 'reject');
  expect((await api.task(a3.task?.id ?? '')).status).toBe('cancelled');
  for (let index = 0; index < 3; index += 1) await api.staffRequest({ body: `${agentToken(team)} [慢] 第 ${String(index)} 件` });
  await vi.advanceTimersByTimeAsync(50);
  expect((await api.stop('mine')).stopped_task_ids).toHaveLength(3);
  expect(await api.tasks()).toEqual([]);
});

test('FAKE agent API: an A3 approval expires a day from the real now, not from the mock clock', async () => {
  for (const today of ['2026-12-06T03:00:00Z', '2027-06-01T00:00:00Z']) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
    const api = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 10 });
    const team = (await api.agents()).find(item => item.name === '產品經理');
    if (!team) throw new Error('fake team agent missing');
    await api.staffRequest({ body: `${agentToken(team)} [A3] 寄給客戶`, action_level: 'A3' });
    await vi.advanceTimersByTimeAsync(100);
    const [pending] = await api.approvals();
    const left = Date.parse(pending?.expires_at ?? '') - Date.now();
    expect(left, `expires_at ${String(pending?.expires_at)} on ${today}`).toBeGreaterThan(23 * 3600_000);
    expect(left).toBeLessThanOrEqual(25 * 3600_000);
    vi.useRealTimers();
  }
});

test('system prompt field warns that the prompt runs on the user\'s own computer', () => {
  expect(systemPromptNotice).toBe('系統提示會送到使用這個 Agent 的人的電腦上執行，請不要放機密或金鑰。');
  const html = renderToStaticMarkup(<SystemPromptField value="" onChange={() => undefined} />);
  expect(html).toContain(systemPromptNotice);
  expect(html).toContain('aria-describedby="system-prompt-notice"');
});

test('實際模型 follows the task status until the Bridge reports a model', () => {
  const executor = { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null } as AgentTask['executor'];
  const label = (status: AgentTask['status'], model_used: string | null = null) => modelLabel({ status, executor: { ...executor, model_used } });
  expect(label('queued')).toBe('尚未開始');
  expect(label('waiting_bridge')).toBe('尚未開始');
  expect(label('running')).toBe('執行中');
  expect(label('awaiting_approval')).toBe('執行中');
  expect(label('running', 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
  expect(label('succeeded', 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
  expect(label('cancelled')).toBe('未執行');
});

test('a hidden Agent\'s finished task shows — for 實際模型, not 未執行 (its model is withheld)', () => {
  const executor = { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null } as AgentTask['executor'];
  const hidden = (status: AgentTask['status']) => modelLabel({ status, executor, hidden: true });
  for (const status of ['succeeded', 'failed', 'cancelled', 'stopped'] as const) expect(hidden(status)).toBe('—');
  expect(hidden('running')).toBe('執行中');
  expect(hidden('queued')).toBe('尚未開始');
  const task = {
    id: 'tsk_h', status: 'succeeded', agent_id: 'agt_hidden', summary: null, error_message: null, hidden: true, executor,
    handoff: { task: { title: '交接' }, action_level: 'A0', data_level: 'internal' },
  } as unknown as AgentTask;
  const card = renderToStaticMarkup(<TaskCard task={task} agentName="一位你看不到的 Agent" />);
  expect(card).toContain('<dt>實際模型</dt><dd>—</dd>');
  expect(card).not.toContain('未執行');
});

test('a running task whose Bridge drops shows 等待中 with the offline hint', () => {
  const task = {
    id: 'tsk_2', status: 'running', agent_id: 'agt_pm', summary: null, error_message: null,
    executor: { runtime: 'bridge', bridge_id: 'brg_1', engine: 'claude', account: null, model_used: null },
    handoff: { task: { title: '長工作' }, action_level: 'A0', data_level: 'internal' },
  } as unknown as AgentTask;
  const running = renderToStaticMarkup(<TaskCard task={task} agentName="產品經理" />);
  expect(running).toContain('<dd>執行中</dd>');
  expect(running).not.toContain('尚未開始');
  const dropped = renderToStaticMarkup(<TaskCard task={{ ...task, status: 'waiting_bridge' }} agentName="產品經理" />);
  expect(dropped).toContain('data-status="waiting_bridge">等待中</span>');
  expect(dropped).toContain(bridgeOfflineText);
});

const revokedTime = '2026-12-06T08:30:00.000Z';
const bridge = (id: string, extra: Partial<Bridge> = {}): Bridge => ({
  id, owner_id: 'usr_alice', device_name: `電腦 ${id}`, online: false, accounts: [], last_seen_at: null, created_at: time, revoked_at: null, ...extra,
});
const renderBridge = (item: Bridge, revoking = false) => renderToStaticMarkup(
  <ul><BridgeItem bridge={item} revoking={revoking} busy={false} onAskRevoke={vi.fn()} onConfirm={vi.fn()} onCancel={vi.fn()} /></ul>);

test('a revoked Bridge says 已撤銷 with a time, shows no 撤銷 button, and keeps no online state', () => {
  const revoked = renderBridge(bridge('brg_old', { revoked_at: revokedTime, online: true }));
  expect(revoked).toContain('已撤銷 · ');
  // The time shown is when it was revoked, not when it was paired (they differ here).
  expect(revoked).toContain(`dateTime="${revokedTime}"`);
  expect(revoked).not.toContain(`dateTime="${time}"`);
  expect(revoked).toContain('data-revoked="true"');
  expect(revoked).not.toContain('<button');
  expect(revoked).not.toContain('在線');
  expect(revoked).not.toContain('離線');
  // Even while the confirm row was open for it, a revoked Bridge shows no buttons.
  expect(renderBridge(bridge('brg_old', { revoked_at: time }), true)).not.toContain('<button');
});

test('a live Bridge keeps 在線／離線 and the 撤銷 button; the confirm row still works', () => {
  const online = renderBridge(bridge('brg_on', { online: true, last_seen_at: time }));
  expect(online).toContain('在線 · 最後連線 ');
  expect(online).toContain('>撤銷<');
  expect(online).not.toContain('已撤銷');
  expect(online).not.toContain('data-revoked');
  expect(renderBridge(bridge('brg_off'))).toContain('離線');
  const confirm = renderBridge(bridge('brg_on', { online: true }), true);
  expect(confirm).toContain('確定撤銷');
  expect(confirm).toContain('取消');
});

test('Bridges sort live first, revoked after, keeping the API order inside each group', () => {
  const list = [bridge('a', { revoked_at: time }), bridge('b'), bridge('c', { revoked_at: time }), bridge('d', { online: true })];
  expect(sortBridges(list).map(item => item.id)).toEqual(['b', 'd', 'a', 'c']);
  expect(list.map(item => item.id)).toEqual(['a', 'b', 'c', 'd']);
});

test('the mock lists a Bridge after it was revoked, marked revoked, like the real API', async () => {
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 10 });
  const [first] = await api.bridges();
  expect(first?.revoked_at).toBeNull();
  await api.revokeBridge(first?.id ?? '');
  const after = await api.bridges();
  expect(after).toHaveLength(1);
  expect(after[0]?.revoked_at).not.toBeNull();
  expect(after[0]?.online).toBe(false);
});
