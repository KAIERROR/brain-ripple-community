import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { Attachment, DmThreadMessage, TaskRemoval } from '@brain-ripple/contracts/dm';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { Turn } from './agent-thread/agent-dm.tsx';
import type { DmApi } from './agent-thread/dm-api.ts';
import { PastThread } from './agent-thread/past-agent-dm.tsx';
import { whenThreadChanges } from './agent-thread/past-agents.ts';
import type { Agent, AgentTask, StaffMessage } from './agents-api.ts';
import { TaskCard } from './agents-views.tsx';
import type { ApiFailure } from './api.ts';
import { RateLimited } from './api.ts';
import { mockRemoveWork } from './mock-work-removal.ts';
import { sectionsOf } from './nav/nav-model.ts';
import { shownApproval, shownFileName, shownStaffMessage, shownTask, withRemovalWords } from './removal-words.ts';
import { parseRoute, routeHash } from './route.ts';
import type { AgentsState } from './use-agents.ts';
import { isRewritten, newerTask } from './use-agents.ts';
import { httpRemoveWork, removalRefusals } from './work-removal-api.ts';
import { canOfferRemoval, isWorkId, RemovalDone, RemovalEntry, removalLink, WorkRemovalPage } from './work-removal.tsx';

afterEach(() => { vi.unstubAllGlobals(); });

const secret = 'REMOVED-TEXT-原文：客戶電話（假資料）';
const at = '2026-12-15T00:00:00.000Z';
const task = (over: Partial<AgentTask> = {}): AgentTask => ({
  id: 'tsk_example1', tenant_id: 'ten_demo', request_id: 'req_example1', agent_id: 'agt_writer', status: 'succeeded',
  handoff: {
    from_user_id: 'usr_alice', to_agent_id: 'agt_writer', action_level: 'A1', data_level: 'internal', hop: 1,
    task: { title: '客戶名單標題', instructions: '整理名單', expected_output: '' },
    entry: { kind: 'agent_dm', agent_id: 'agt_writer' },
  },
  executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: 'sonnet' },
  summary: secret, result: secret + '（全文）', error_kind: null, error_message: null, run_record_id: null,
  created_at: at, updated_at: at, ...over,
} as AgentTask);
const gone = (over: Partial<AgentTask> = {}) => task({ output_removed: true, summary: taskRemovedLabel, result: taskRemovedLabel, ...over });
const file = (over: Partial<Attachment> = {}): Attachment => ({
  id: 'att_example1', name: '客戶名單-機密.md', size: 12, media_type: 'text/markdown', data_level: 'internal', status: 'ready',
  task_id: 'tsk_example1', created_at: at, ...over,
} as Attachment);
const removeWork = () => Promise.reject(new Error('never called while rendering'));
const viewer = (tier: AgentsState['tier']) => ({ api: { removeWork }, tier }) as unknown as Pick<AgentsState, 'api' | 'tier'>;
const page = (over: Partial<Parameters<typeof WorkRemovalPage>[0]> = {}) => renderToStaticMarkup(
  <WorkRemovalPage target="output" id="tsk_example1" tier="core" loaded remove={removeWork} onForbidden={vi.fn()} onHome={vi.fn()} {...over} />);

// ---- Required: who may remove ----

test('someone who is not core gets no remove button, next to the work or on the opened link', () => {
  for (const tier of ['inner', 'outer', 'guest', undefined] as const) {
    const card = renderToStaticMarkup(<TaskCard task={task()} agentName="寫作助理" agents={viewer(tier)} />);
    expect(card).toContain('複製移除連結');
    expect(card).not.toContain('>移除</a>');
  }
  for (const target of ['output', 'attachment'] as const) {
    const html = page({ target, id: target === 'output' ? 'tsk_example1' : 'att_example1', tier: 'inner' });
    expect(html).toContain(`請把這個連結交給一位${defaultTierLabels.core}。`);
    expect(html).not.toContain('確認移除');
    expect(html).not.toContain('<form');
  }
  // Before my tier is known, or when it could not be read, there is nothing to press either.
  expect(page({ tier: undefined, loaded: false })).not.toContain('確認移除');
  expect(page({ tier: undefined })).toContain('讀不到你的身分');
});

test('a core member gets 移除 next to the work and the form on the link, with nothing chosen yet', () => {
  const card = renderToStaticMarkup(<TaskCard task={task()} agentName="寫作助理" agents={viewer('core')} />);
  expect(card).toContain('href="#/work-removal/output/tsk_example1"');
  expect(card).toContain('>移除</a>');
  const html = page();
  expect(html).toContain('確認移除');
  expect(html).toMatch(/<button[^>]*class="danger"[^>]*disabled=""/);
  expect(html).not.toContain('checked');
});

// ---- Required: the link ----

test('the copied link holds the kind and the id only, never a title, a file name or any text', () => {
  vi.stubGlobal('window', { location: { origin: 'https://ripple.example', href: 'https://ripple.example/?q=' + secret } });
  expect(removalLink('output', 'tsk_example1')).toBe('https://ripple.example/#/work-removal/output/tsk_example1');
  expect(removalLink('attachment', 'att_example1')).toBe('https://ripple.example/#/work-removal/attachment/att_example1');
  // The core member's own 移除 is the same address.
  const html = renderToStaticMarkup(<RemovalEntry target="attachment" id="att_example1" what={file().name} agents={viewer('core')} />);
  expect(/href="([^"]*)"/.exec(html)?.[1]).toBe('#/work-removal/attachment/att_example1');
});

test('the confirm page names the work by its id alone and takes a broken link for what it is', () => {
  const html = page();
  expect(html).toContain('<code>tsk_example1</code>');
  for (const text of [secret, '客戶名單', '寫作助理']) expect(html).not.toContain(text);
  for (const id of ['', 'att_example1', '../tsk_1', 'tsk_' + 'a'.repeat(200)]) {
    expect(isWorkId('output', id)).toBe(false);
    expect(page({ id })).toContain('這個連結不完整');
    expect(page({ id })).not.toContain('確認移除');
  }
  expect(isWorkId('attachment', 'att_example1')).toBe(true);
});

test('the link opens the same page again; an unknown kind or a missing id opens the broken-link page', () => {
  for (const target of ['output', 'attachment'] as const) {
    const route = { view: 'work-removal', target, id: target === 'output' ? 'tsk_example1' : 'att_example1' } as const;
    expect(parseRoute(routeHash(route))).toEqual(route);
  }
  expect(parseRoute('#/work-removal/other/tsk_1')).toEqual({ view: 'work-removal', target: 'output', id: '' });
  expect(parseRoute('#/work-removal/output')).toEqual({ view: 'work-removal', target: 'output', id: '' });
  expect(sectionsOf({ view: 'work-removal', target: 'output', id: 'tsk_example1' })).toEqual(['work']);
});

// ---- Required: what is said before the removal ----

const approvalsNotice = '核准紀錄也會一併清掉，只留工具名稱、誰按的、時間和結果，看不到對象和內容。付款紀錄照舊保留。';

test('removing an output always says what stays of its approvals; removing a file does not', () => {
  const html = page();
  expect(html).toContain(approvalsNotice);
  expect(html).toContain('也不能復原');
  // Above the button, so it is read first.
  expect(html.indexOf(approvalsNotice)).toBeLessThan(html.indexOf('確認移除'));
  const attachment = page({ target: 'attachment', id: 'att_example1' });
  expect(attachment).not.toContain('核准');
  expect(attachment).toContain('也不能復原');
});

test('the form says what goes, what stays, and that the asker is told', () => {
  const output = page();
  expect(output).toContain('會移除這項工作裡 Agent 寫下的成果（文字、摘要、錯誤說明）。提問的人問的話和工作本身不會被刪。');
  expect(output).toContain('提問的人會收到通知');
  const attachment = page({ target: 'attachment', id: 'att_example1' });
  expect(attachment).toContain('會移除這個附檔，檔名和內容都看不到。');
  expect(attachment).not.toContain('工作本身不會被刪');
});


const agent = { id: 'agt_writer', name: '寫作助理', kind: 'personal', owner_id: 'usr_alice' } as Agent;
const asked = { id: 'stm_1', owner_id: 'usr_alice', agent_id: 'agt_writer', role: 'user', body: '整理名單', task_id: 'tsk_example1',
  approval_id: null, created_at: at } as StaffMessage;
const turn = (work: AgentTask, files: Attachment[] = [], shown: StaffMessage[] = []) => renderToStaticMarkup(
  <Turn item={asked} agent={agent} me="usr_alice" dm={{} as DmApi} stoppedHere={false} shown={[asked, ...shown]}
    agents={{ ...viewer('core'), tasks: new Map([[work.id, work]]), approvals: [{ id: 'apr_1', task_id: work.id, action: '寄出 ' + secret,
      detail: secret, status: 'pending', origin_user_id: 'usr_alice', expires_at: '2099-01-01T00:00:00.000Z' }] } as unknown as AgentsState}
    live={new Map([[work.id, { steps: [{ seq: 1, label: '讀取 ' + secret }], text: secret, seen: [1, 2], raises: [] }]])}
    extra={{ attachments: files }} decided={new Map()} onDecided={vi.fn()} onRetry={vi.fn()} onCopy={vi.fn()} />);

test('after the removal the original text is on no screen: work card, streamed text, steps, approval cards', () => {
  const before = turn(task({ status: 'running' }));
  expect(before).toContain(secret);
  const html = turn(shownTask(gone()));
  expect(html).not.toContain('REMOVED-TEXT');
  expect(html).toContain(messageRemovedLabel);
  // Removed once: no second link.
  expect(html).not.toContain('複製移除連結');
  const card = renderToStaticMarkup(<TaskCard task={shownTask(gone())} agentName="寫作助理" agents={viewer('core')} />);
  expect(card).toContain(messageRemovedLabel);
  for (const words of ['REMOVED-TEXT', taskRemovedLabel, '複製移除連結']) expect(card).not.toContain(words);
});

test('a failed work whose output was removed still says it failed, without the removed reason', () => {
  const failed = turn(shownTask(gone({ status: 'failed', error_kind: 'other', error_message: taskRemovedLabel })));
  expect(failed).toContain('沒有完成。');
  expect(failed).not.toContain('上面已完成的步驟保留');
  expect(failed).toContain('重試');
});

test('a sent file offers its own link; once removed it shows the label, no name and no link', () => {
  const sent = turn(task({ status: 'running' }), [file()]);
  expect(sent).toContain('客戶名單-機密.md');
  expect(sent).toContain('href="#/work-removal/attachment/att_example1"');
  const removed = turn(task({ status: 'running' }), [file({ status: 'removed', name: taskRemovedLabel, size: 0 })]);
  expect(removed).toContain('📎 ' + messageRemovedLabel);
  expect(removed).not.toContain('att_example1');
  expect(shownFileName({ status: 'removed', name: 'old-name.md' })).toBe(messageRemovedLabel);
});

test('the history with an Agent I can no longer use offers the same link for a sent file, and the label once removed', () => {
  const past = (tier: AgentsState['tier'], sent: Attachment) => renderToStaticMarkup(
    <PastThread more={false} agents={viewer(tier)} items={[{ ...asked, attachments: [sent] }]} />);
  const mine = past('inner', file());
  expect(mine).toContain('客戶名單-機密.md');
  expect(mine).toContain('複製移除連結');
  expect(mine).not.toContain('>移除</a>');
  expect(past('core', file())).toContain('href="#/work-removal/attachment/att_example1"');
  const removed = past('core', file({ status: 'removed', name: taskRemovedLabel, size: 0 }));
  expect(removed).toContain('📎 ' + messageRemovedLabel);
  expect(removed).not.toContain('att_example1');
});

test('an open history with an Agent I can no longer use is read again when a file in it is removed', () => {
  let shown: readonly DmThreadMessage[] | undefined = [{ ...asked, attachments: [file()] }];
  const reread = vi.fn();
  const apply = whenThreadChanges(() => shown, reread);
  const update = (next: AgentTask) => { apply({ type: 'task.updated', task: next }); };
  // The page never loaded this work, and the event of a removed file looks like any other update of it.
  update(task());
  expect(reread).toHaveBeenCalledTimes(1);
  // A second file of the same work: the same time, status and progress.
  update(task());
  expect(reread).toHaveBeenCalledTimes(2);
  // Work of another conversation reads nothing.
  update(task({ id: 'tsk_other' }));
  expect(reread).toHaveBeenCalledTimes(2);
  // Removed while the thread is still being read: that answer may be older than the removal.
  shown = undefined;
  update(task({ id: 'tsk_early' }));
  expect(reread).toHaveBeenCalledTimes(3);
});

test('every text the server or an Agent wrote reads 已由管理員移除; what a person typed is never changed', () => {
  expect([taskRemovedLabel, messageRemovedLabel]).toEqual(['已由管理員移除', '已由管理員移除']);
  expect(withRemovalWords('做完了：已由管理員移除')).toBe('做完了：已由管理員移除');
  expect(shownStaffMessage({ role: 'staff', body: '做完了：已由管理員移除' }).body).toBe('做完了：已由管理員移除');
  expect(shownStaffMessage({ role: 'user', body: '為什麼寫已由管理員移除？' }).body).toBe('為什麼寫已由管理員移除？');
  const approval = shownApproval({ action: taskRemovedLabel, detail: taskRemovedLabel } as Parameters<typeof shownApproval>[0]);
  expect([approval.action, approval.detail]).toEqual([messageRemovedLabel, messageRemovedLabel]);
  const child = task({ handoff: { ...task().handoff, task: { title: taskRemovedLabel, instructions: taskRemovedLabel, expected_output: '' } } });
  expect(shownTask(child).handoff.task).toMatchObject({ title: messageRemovedLabel, instructions: messageRemovedLabel });
  expect(shownTask(task()).result).toBe(secret + '（全文）');
});

// ---- Which work can be removed, and open screens ----

test('only finished work that I can read and nobody removed yet has the link', () => {
  for (const status of ['succeeded', 'failed', 'cancelled', 'stopped'] as const) expect([status, canOfferRemoval(task({ status }))]).toEqual([status, true]);
  for (const status of ['queued', 'running', 'awaiting_approval', 'blocked_policy'] as const) expect([status, canOfferRemoval(task({ status }))]).toEqual([status, false]);
  expect(canOfferRemoval(gone())).toBe(false);
  expect(canOfferRemoval(task({ hidden: true }))).toBe(false);
  // A fake or older API without removal shows nothing.
  expect(renderToStaticMarkup(<RemovalEntry target="output" id="tsk_1" what="x" agents={{ api: {}, tier: 'core' } as unknown as AgentsState} />)).toBe('');
});

test('a read from before the removal never brings the text back, and a removal makes open screens read again', () => {
  expect(newerTask(gone(), task())).toEqual(gone());
  expect(newerTask(gone(), task({ updated_at: '2026-12-15T01:00:00.000Z' }))).toEqual(gone());
  expect(newerTask(task(), gone())).toEqual(gone());
  expect(isRewritten(task(), gone())).toBe(true);
  expect(isRewritten(undefined, gone())).toBe(true);
  // A removed file or a child's cleared title: the same time, status and progress.
  expect(isRewritten(task(), task())).toBe(true);
  expect(isRewritten(gone(), gone({ updated_at: '2026-12-15T01:00:00.000Z' }))).toBe(false);
  expect(isRewritten(task({ status: 'running', progress: '1' }), task({ status: 'running', progress: '2' }))).toBe(false);
  expect(isRewritten(undefined, task())).toBe(false);
});

// ---- What the server answers ----

const record: TaskRemoval = { target: 'output', task_id: 'tsk_example1', attachment_id: null, reason: 'personal_data',
  removed_by: 'usr_carol', removed_at: at, sent_to_open_task: false };
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push(`${init.method ?? 'GET'} ${path} ${init.body as string}`);
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
  });
  return calls;
};
const failure = async (status: number, message = 'x') => {
  answer(status, { error: { code: 'X', message, retryable: false } });
  try { await httpRemoveWork('output', 'tsk_example1', 'other'); } catch (problem) { return (problem as ApiFailure).message; }
  throw new Error('resolved');
};

test('the client sends the kind, the id and the reason, nothing else', async () => {
  const calls = answer(201, record);
  await expect(httpRemoveWork('output', 'tsk_example1', 'personal_data')).resolves.toEqual(record);
  expect(calls).toEqual(['POST /api/tasks/tsk_example1/output-removal {"reason":"personal_data"}']);
  const files = answer(201, { ...record, target: 'attachment', attachment_id: 'att_example1' });
  await httpRemoveWork('attachment', 'att_example1', 'credential');
  expect(files).toEqual(['POST /api/attachments/att_example1/removal {"reason":"credential"}']);
});

test('403, 404 and 409 say what is wrong in plain words; only the two known sentences of a 409 are shown as they came', async () => {
  expect(await failure(403, secret)).toBe(`只有${defaultTierLabels.core}能移除。`);
  expect(await failure(404, secret)).toBe('找不到這個編號，請向給你連結的人確認。');
  expect(await failure(409, removalRefusals.removed)).toBe(removalRefusals.removed);
  expect(await failure(409, removalRefusals.open)).toBe(removalRefusals.open);
  expect(await failure(409, secret)).toBe('這項已經移除，或工作還沒結束。');
});

test('too often (429) is a wait, not a failure, and is never sent again by itself', async () => {
  const calls = answer(429, {}, { 'Retry-After': '30' });
  await expect(httpRemoveWork('output', 'tsk_example1', 'other')).rejects.toBeInstanceOf(RateLimited);
  expect(calls).toHaveLength(1);
});

test('when the removed content already reached a runner, the result says it cannot be taken back', () => {
  const done = (over: Partial<TaskRemoval>) => renderToStaticMarkup(<RemovalDone record={{ ...record, ...over }} onHome={vi.fn()} />);
  expect(done({})).not.toContain('收不回來');
  expect(done({ sent_to_open_task: true })).toContain('交出去的內容收不回來。要擋下的話，請馬上按「停止」，再選「停全公司」');
  expect(done({ target: 'attachment', attachment_id: 'att_example1', sent_to_open_task: true })).toContain('這個附檔已經送到執行這項工作的電腦，收不回來。要擋下的話，請馬上按「停止」，再選「停全公司」');
  expect(done({ target: 'attachment', attachment_id: 'att_example1', sent_to_open_task: true })).toContain('附檔已移除');
});

// ---- The fake workspace follows the same rules ----

test('the fake workspace: refuses open or already removed work, labels the thread, and leaves the question alone', async () => {
  const tasks = new Map([['tsk_example1', task({ status: 'running' })]]);
  const files = new Map([['att_example1', file()]]);
  const thread = [{ ...asked, attachments: [file()] }, { ...asked, id: 'stm_2', role: 'staff', body: secret }] as DmThreadMessage[];
  const events: ServerEvent[] = [];
  const remove = mockRemoveWork({
    me: 'usr_carol', task: id => tasks.get(id), putTask: next => { tasks.set(next.id, next); }, threads: () => [thread], files,
    emit: event => { events.push(event); },
  });
  const refused = (call: Promise<TaskRemoval>) => call.then(() => 'removed', (problem: unknown) => (problem as ApiFailure).message);
  expect(await refused(remove('output', 'tsk_example1', 'other'))).toBe(removalRefusals.open);
  // A file goes at once, also while the work runs: that runner already has it.
  expect(await remove('attachment', 'att_example1', 'other')).toMatchObject({ target: 'attachment', sent_to_open_task: true });
  expect(thread[0]?.attachments?.[0]).toMatchObject({ status: 'removed', name: taskRemovedLabel });
  expect(await refused(remove('attachment', 'att_example1', 'other'))).toBe(removalRefusals.removed);
  tasks.set('tsk_example1', task());
  expect(await remove('output', 'tsk_example1', 'other')).toMatchObject({ target: 'output', sent_to_open_task: false });
  expect(thread.map(message => message.body)).toEqual(['整理名單', taskRemovedLabel]);
  expect(tasks.get('tsk_example1')).toMatchObject({ output_removed: true, result: taskRemovedLabel, updated_at: at });
  expect(await refused(remove('output', 'tsk_example1', 'other'))).toBe(removalRefusals.removed);
  expect(events.map(event => event.type)).toEqual(['task.updated', 'task.updated']);
});
