import { describe, expect, test, vi } from 'vitest';

import { approvalRecord, decisionCardRecord, taskRecord } from '@brain-ripple/contracts/a2a';
import type { AgentTask } from '@brain-ripple/contracts/a2a';
import { attachmentLimitMessages } from '@brain-ripple/contracts/attachments';
import { decisionDetail, decisionViewPage } from '@brain-ripple/contracts/decisions';
import { attachmentRecord, dmLimits, dmSendResult, dmThreadPage, instructionResult, levelRaiseRecord, taskStreamPage } from '@brain-ripple/contracts/dm';
import { serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { scheduleList, webhookTokenResult } from '@brain-ripple/contracts/schedules';
import { skillList, skillRecord } from '@brain-ripple/contracts/skills';

import { createMockS5a, createMockS5aLists } from './mock-s5a.ts';

const me = { id: 'usr_alice', name: 'Alice' };
const own = 'agt_s5a_research';
const askOnly = 'agt_s5a_finance';

function setup() {
  const api = createMockS5a(me, { stepMs: 0 });
  const events: ServerEvent[] = [];
  api.listen(event => { events.push(serverEvent.parse(event)); });
  const until = async (taskId: string, ok: (task: AgentTask) => boolean) => {
    for (let round = 0; round < 500; round += 1) {
      const task = await api.task(taskId);
      if (ok(task)) return taskRecord.parse(task);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    throw new Error('state not reached: ' + taskId);
  };
  return { api, events, until };
}

describe('card expiry follows the real day', () => {
  test.each(['2026-12-06T03:00:00Z', '2027-06-01T00:00:00Z', '2031-01-01T00:00:00Z'])('an approval card and a decision card made on %s expire about a day later', async today => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(today));
    try {
      const { api, until } = setup();
      const asked = await api.send(own, { body: '[A3] 寄出週報' });
      await until(asked.task.id, task => task.status === 'awaiting_approval');
      const [approval] = (await api.approvals()).items;
      const decided = await api.send(own, { body: '[決定] 寫報告' });
      await until(decided.task.id, task => task.status === 'awaiting_decision');
      const [card] = (await api.decisionCards()).items;
      for (const expires of [approval?.expires_at, card?.due_at]) {
        const left = Date.parse(expires ?? '') - Date.now();
        expect(left, `${String(expires)} on ${today}`).toBeGreaterThan(23 * 3600_000);
        expect(left).toBeLessThanOrEqual(25 * 3600_000);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Agent DM states (A1–A9)', () => {
  test('A1 empty, A2 running with steps and text deltas, A3 done with sources', async () => {
    const { api, events, until } = setup();
    expect(dmThreadPage.parse(await api.thread(own)).items).toEqual([]);
    expect(dmLimits.parse(await api.limits(own))).toMatchObject({ mode: 'assign', action_level: 'A1', can_raise: true });
    const sent = dmSendResult.parse(await api.send(own, { body: 'S5a 計畫是什麼？' }));
    expect(sent.task.action_ceiling).toBe('A1');
    await until(sent.task.id, task => task.status === 'running');
    const done = await until(sent.task.id, task => task.status === 'succeeded');
    expect(done.result).toContain('[[kb:');
    expect(done.result).toContain('[[drive:');
    expect(events.some(event => event.type === 'task.step')).toBe(true);
    const deltas = events.filter(event => event.type === 'task.text_delta');
    expect(deltas.map(event => event.text).join('')).toBe(done.result);
    const page = taskStreamPage.parse(await api.events(sent.task.id, 1));
    expect(page.items.every(event => event.seq > 1)).toBe(true);
  });

  test('a step that fails in the middle stays failed while the work goes on and ends well', async () => {
    const { api, events, until } = setup();
    const sent = await api.send(own, { body: '[中間失敗] 整理訪談' });
    await until(sent.task.id, task => task.status === 'succeeded');
    const { items } = taskStreamPage.parse(await api.events(sent.task.id));
    expect(items.flatMap(event => event.type === 'step' ? [[event.label, event.state, event.reason]] : [])).toEqual([
      ['讀取你的問題', 'done', undefined], ['讀取檔案', 'done', undefined], ['搜尋網路', 'failed', 'tool_error'], ['整理摘要', 'done', undefined],
    ]);
    // No two events of the task have the same number, whatever they say.
    const numbers = events.flatMap(event => event.type === 'task.step' || event.type === 'task.step_state' || event.type === 'task.text_delta' ? [event.seq] : []);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers).toHaveLength(8);
  });

  test('the events of a task come page by page, and the last page says that no more comes', async () => {
    const api = createMockS5a(me, { stepMs: 0, eventPage: 3 });
    const sent = await api.send(own, { body: '[中間失敗] 整理訪談' });
    await vi.waitFor(async () => { expect((await api.task(sent.task.id)).status).toBe('succeeded'); });
    const first = taskStreamPage.parse(await api.events(sent.task.id));
    expect([first.items.length, first.has_more]).toEqual([3, true]);
    const second = taskStreamPage.parse(await api.events(sent.task.id, first.items.at(-1)?.seq));
    expect([second.items.length, second.has_more]).toEqual([1, false]);
  });

  test('the step that needs an approval waits for its card, and is done or denied by the answer', async () => {
    const { api, until } = setup();
    for (const [answer, status, ends] of [['approve', 'succeeded', 'done'], ['reject', 'cancelled', 'denied']] as const) {
      const sent = await api.send(own, { body: '[A3] 寄出週報' });
      await until(sent.task.id, task => task.status === 'awaiting_approval');
      const card = (await api.approvals()).items.find(item => item.task_id === sent.task.id);
      if (!card) throw new Error('no card');
      const last = async () => taskStreamPage.parse(await api.events(sent.task.id)).items.at(-1);
      expect(await last()).toMatchObject({ label: '寄出郵件', state: 'waiting', waiting_for: 'approval', approval_id: card.id });
      await api.decideApproval(card.id, answer);
      await until(sent.task.id, task => task.status === status);
      expect(await last()).toMatchObject({ label: '寄出郵件', state: ends });
    }
  });

  test('A3 follow-up remembers the previous turn; 「＋ 新對話」 does not', async () => {
    const { api, until } = setup();
    const first = await api.send(own, { body: '2027 預算是多少？' });
    await until(first.task.id, task => task.status === 'succeeded');
    const second = await api.send(own, { body: '那上一題的預算呢' });
    expect((await until(second.task.id, task => task.status === 'succeeded')).result).toContain('接續上一題');
    const fresh = await api.send(own, { body: '那上一題的預算呢', conversation: 'new' });
    expect(fresh.message.context_start).toBe(true);
    expect((await until(fresh.task.id, task => task.status === 'succeeded')).result).not.toContain('接續上一題');
  });

  test('A4 approval card: approve finishes, reject cancels, keep_draft holds and can be resubmitted', async () => {
    const { api, events, until } = setup();
    const sent = await api.send(own, { body: '[A3] 寄出週報' });
    await until(sent.task.id, task => task.status === 'awaiting_approval');
    expect(events.some(event => event.type === 'task.approval_requested')).toBe(true);
    const [card] = (await api.approvals()).items;
    if (!card) throw new Error('no card');
    expect(approvalRecord.parse(await api.decideApproval(card.id, 'keep_draft')).status).toBe('kept');
    await until(sent.task.id, task => task.status === 'on_hold');
    const again = approvalRecord.parse(await api.resubmitApproval(card.id));
    expect(again.status).toBe('pending');
    await api.decideApproval(again.id, 'approve');
    await until(sent.task.id, task => task.status === 'succeeded');

    const other = await api.send(own, { body: '[A3] 再寄一次' });
    await until(other.task.id, task => task.status === 'awaiting_approval');
    const pending = (await api.approvals()).items.find(item => item.task_id === other.task.id && item.status === 'pending');
    if (!pending) throw new Error('no card');
    await api.decideApproval(pending.id, 'reject');
    expect((await api.task(other.task.id)).status).toBe('cancelled');
  });

  test('A4 a step in an App: the card names the App, the step and the Mac, and approving it finishes the work', async () => {
    const { api, until } = setup();
    const sent = await api.send(own, { body: '[操作App] 存檔' });
    await until(sent.task.id, task => task.status === 'awaiting_approval');
    const found = (await api.approvals()).items.find(item => item.task_id === sent.task.id);
    if (!found) throw new Error('no card');
    expect(approvalRecord.parse(found)).toMatchObject({
      kind: 'computer_use', action: 'computer_use.click', bridge_id: 'brg_mock_mac', computer_use: { app: { name: '文字編輯' }, act: 'click' },
    });
    await api.decideApproval(found.id, 'approve');
    expect((await until(sent.task.id, task => task.status === 'succeeded')).result).toBe('已操作（假資料）。');
  });

  test('the delayed finish after an approval is the fake engine\'s time, not a patch: a stop pressed meanwhile stays', async () => {
    // stepMs > 0 so the stop lands between the approval and the delayed finish().
    const api = createMockS5a(me, { stepMs: 30 });
    const until = async (taskId: string, ok: (task: AgentTask) => boolean) => {
      for (let round = 0; round < 200; round += 1) {
        if (ok(await api.task(taskId))) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('state not reached: ' + taskId);
    };
    const sent = await api.send(own, { body: '[A3] 寄出週報' });
    await until(sent.task.id, task => task.status === 'awaiting_approval');
    const card = (await api.approvals()).items.find(item => item.task_id === sent.task.id);
    if (!card) throw new Error('no card');
    await api.decideApproval(card.id, 'approve');
    expect((await api.task(sent.task.id)).status).toBe('running');
    await api.stop(sent.task.id);
    // Well past the delayed finish (one step).
    await new Promise(resolve => setTimeout(resolve, 120));
    expect((await api.task(sent.task.id)).status).toBe('cancelled');
  });

  test('level raise card: only the asker counts, A2 at most, raise applies to this task only', async () => {
    const { api, events, until } = setup();
    const sent = await api.send(own, { body: '[放寬] 發到頻道' });
    for (let round = 0; round < 100 && !events.some(event => event.type === 'task.level_raise_requested'); round += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    const [raise] = (await api.levelRaises()).items;
    if (!raise) throw new Error('no raise');
    expect(levelRaiseRecord.parse(raise).to_level).toBe('A2');
    await expect(api.decideLevelRaise(raise.id, 'approve', 'usr_bob')).rejects.toMatchObject({ status: 404 });
    await api.decideLevelRaise(raise.id, 'approve');
    expect((await until(sent.task.id, task => task.status === 'succeeded')).action_ceiling).toBe('A2');
    const followUp = await api.send(own, { body: '下一題' });
    expect(followUp.task.action_ceiling).toBe('A1');
  });

  test('decision card: asker answers, task resumes', async () => {
    const { api, until } = setup();
    const sent = await api.send(own, { body: '[決定] 寫報告' });
    await until(sent.task.id, task => task.status === 'awaiting_decision');
    const [card] = (await api.decisionCards()).items;
    if (!card) throw new Error('no card');
    expect(decisionCardRecord.parse(card).on_timeout).toBe('stay');
    await expect(api.answerDecisionCard(card.id, 'short', '', 'usr_bob')).rejects.toMatchObject({ status: 404 });
    await api.answerDecisionCard(card.id, 'short');
    await until(sent.task.id, task => task.status === 'succeeded');
  });

  test('held Agent words from limited work: a held line and a held reply card carry limited_notice', async () => {
    const { api, until } = setup();
    const line = await api.send(own, { body: '[限定發言] 回覆客戶' });
    await until(line.task.id, task => task.status === 'awaiting_decision');
    const reply = await api.send(own, { body: '[限定回覆] 回覆客戶' });
    await until(reply.task.id, task => task.status === 'awaiting_decision');
    const items = (await api.decisionCards()).items.map(card => decisionCardRecord.parse(card));
    const lineCard = items.find(card => card.task_id === line.task.id);
    const replyCard = items.find(card => card.task_id === reply.task.id);
    expect(lineCard?.limited_notice).toBe(true);
    expect(lineCard?.speech_draft).toContain('假資料');
    expect(lineCard?.held_message_id).toBeUndefined();
    expect(replyCard?.limited_notice).toBe(true);
    expect(replyCard?.held_message_id).toMatch(/^msg_/);
    expect(items.filter(card => card.limited_notice)).toHaveLength(2);
  });

  test('A5 failed and waiting; A6 stopped; steering while running', async () => {
    const { api, until } = setup();
    const failed = await api.send(own, { body: '[失敗] 試試看' });
    expect((await until(failed.task.id, task => task.status === 'failed')).error_message).toBeTruthy();
    const waiting = await api.send(own, { body: '[離線] 等 Bridge' });
    await until(waiting.task.id, task => task.status === 'waiting_bridge');
    const quota = await api.send(own, { body: '[額度] 等額度' });
    expect((await until(quota.task.id, task => task.status === 'waiting_quota')).progress).toContain('額度');
    const slow = await api.send(own, { body: '[慢] 長工作' });
    await until(slow.task.id, task => task.status === 'running');
    expect(instructionResult.parse(await api.instruct(slow.task.id, '改成三點')).delivery).toBe('live');
    await api.stop(slow.task.id);
    await until(slow.task.id, task => task.status === 'cancelled');
    await expect(api.instruct(slow.task.id, '太晚了')).rejects.toMatchObject({ status: 409 });
  });

  test('A7 advanced only lowers; A8 attachments with reasons; A9 ask-only', async () => {
    const { api } = setup();
    await expect(api.send(own, { body: 'x', advanced: { action_level: 'A2' } })).rejects.toMatchObject({ status: 400 });
    const lowered = await api.send(own, { body: 'x', advanced: { action_level: 'A0' } });
    expect(lowered.task.handoff.action_level).toBe('A0');
    // Data level: automatic is internal here; confidential raises → 400, public lowers → used.
    await expect(api.send(own, { body: 'x', advanced: { data_level: 'confidential' } })).rejects.toMatchObject({ status: 400 });
    expect((await api.send(own, { body: 'x', advanced: { data_level: 'public' } })).task.handoff.data_level).toBe('public');
    expect((await api.send(own, { body: 'x', advanced: { data_level: 'internal' } })).task.handoff.data_level).toBe('internal');

    const text = (value: string) => new TextEncoder().encode(value);
    const ok = attachmentRecord.parse(await api.upload(own, { name: 'notes.md', type: '', bytes: text('# 筆記') }));
    expect(ok).toMatchObject({ status: 'ready', mime_type: 'text/markdown', size: text('# 筆記').length });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    expect((await api.upload(own, { name: 'a.png', type: 'image/png', bytes: png })).mime_type).toBe('image/png');
    expect((await api.upload(own, { name: 'big.pdf', type: 'application/pdf', bytes: new Uint8Array(10 * 1024 * 1024 + 1) })).rejection).toBe('too_large');
    await expect(api.upload(own, { name: 'huge.pdf', type: 'application/pdf', bytes: new Uint8Array(11 * 1024 * 1024) })).rejects.toMatchObject({ status: 413 });
    expect((await api.upload(own, { name: 'a.exe', type: 'application/x-msdownload', bytes: text('MZ') })).rejection).toBe('type');
    // Content decides: a PNG claim with text inside, or text named .png, is refused.
    expect((await api.upload(own, { name: 'x.png', type: 'image/png', bytes: text('hello') })).rejection).toBe('type');
    expect((await api.upload(own, { name: 'a.html.txt', type: '', bytes: text('<html><script>') })).rejection).toBe('type');
    expect((await api.upload(own, { name: 'empty.txt', type: 'text/plain', bytes: new Uint8Array() })).rejection).toBe('empty');
    expect((await api.upload(askOnly, { name: 'a.txt', type: 'text/plain', bytes: text('a') })).rejection).toBe('data_level');
    await expect(api.upload(own, { name: '../../.zshrc', type: '', bytes: text('a') })).rejects.toMatchObject({ status: 400 });
    // As a server with no room left answers, read the way the screens read it.
    for (const code of ['UPLOAD_LIMIT_MEMBER', 'UPLOAD_LIMIT_WORKSPACE'] as const) {
      await expect(api.upload(own, { name: code + '.md', type: '', bytes: text('x') }))
        .rejects.toMatchObject({ status: 422, code, message: attachmentLimitMessages[code] });
    }
    // An attachment above the chosen level: 「進階」 cannot label the message lower than its content.
    const secret = await api.upload(own, { name: '機密.md', type: '', bytes: text('x') });
    await expect(api.send(own, { body: 'x', attachment_ids: [secret.id], advanced: { data_level: 'internal' } })).rejects.toMatchObject({ status: 400 });
    expect((await api.send(own, { body: 'x', attachment_ids: [secret.id] })).task.handoff.data_level).toBe('confidential');
    const withFile = await api.send(own, { body: '看附檔', attachment_ids: [ok.id] });
    expect(withFile.message.attachments?.[0]?.task_id).toBe(withFile.task.id);
    await expect(api.send(own, { body: '再用一次', attachment_ids: [ok.id] })).rejects.toMatchObject({ status: 400 });

    expect(dmLimits.parse(await api.limits(askOnly))).toMatchObject({ mode: 'ask', action_level: 'A0', max_data_level: 'public', can_raise: false });
    // Ask-only agent with a public ceiling: A0 and public; an internal attachment is refused before any task exists.
    const asked = await api.send(askOnly, { body: '公開的流程？' });
    expect(asked.task.handoff).toMatchObject({ action_level: 'A0', data_level: 'public' });
    await expect(api.send(askOnly, { body: 'x', advanced: { data_level: 'internal' } })).rejects.toMatchObject({ status: 400 });
    await expect(api.send(askOnly, { body: 'x', advanced: { action_level: 'A1' } })).rejects.toMatchObject({ status: 400 });
  });
});

describe('lists (skills, schedules, decisions)', () => {
  test('every list parses; installs only on own agents; decisions default to current', async () => {
    const lists = createMockS5aLists(me, [own]);
    expect(skillList.parse(await lists.skills()).items).toHaveLength(1);
    const skill = skillRecord.parse(await lists.createSkill('---\nname: 摘要\ndescription: 三點摘要\n---\n只寫三點。'));
    await expect(lists.installSkill(skill.id, ['agt_someone_else'])).rejects.toMatchObject({ status: 404 });
    await expect(lists.createSkill('---\nname: x\ndescription: y\n---\nscripts/run.sh')).rejects.toMatchObject({ status: 400 });
    expect(scheduleList.parse(await lists.schedules()).items.map(item => item.last_run?.status)).toContain('waiting_owner');
    webhookTokenResult.parse(await lists.webhookToken('sch_mock_hook'));
    const current = decisionViewPage.parse(await lists.decisions());
    expect(current.items.map(item => item.id)).not.toContain('dec_mock_old');
    expect(decisionViewPage.parse(await lists.decisions('history')).items.map(item => item.id)).toContain('dec_mock_old');
    const detail = decisionDetail.parse(await lists.decisionDetail('dec_mock_new'));
    // Oldest first; a decision in a space the asker cannot read is only `hidden`, never named.
    expect(detail.replaced.map(link => link.hidden ? 'hidden' : link.decision.id)).toEqual(['hidden', 'dec_mock_old']);
    expect(detail.replaced[0]).toEqual({ hidden: true });
    expect(JSON.stringify(await lists.decisions('history'))).not.toContain('dec_mock_hidden');
  });
});
