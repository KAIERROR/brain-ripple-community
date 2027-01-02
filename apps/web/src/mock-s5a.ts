import type { AgentTask, Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import { hiddenAgentId, hiddenTaskInstructions, hiddenTaskTitle } from '@brain-ripple/contracts/a2a';
import type { DecisionDetail, DecisionView } from '@brain-ripple/contracts/decisions';
import {
  attachmentMaxBytes, attachmentName, attachmentTypeOf, attachmentUploadMaxBytes, dmDefaultAction, dmMessageDataLevel,
  dmRefusalMessages, dmReply, dmSend, levelRaiseAbilities,
} from '@brain-ripple/contracts/dm';
import type {
  Attachment, DmLimits, DmSend, DmSendResult, DmThreadMessage, LevelRaise, TaskStreamEvent,
} from '@brain-ripple/contracts/dm';
import type { StepState } from '@brain-ripple/contracts/bridge';
import type { ActionLevel, DataLevel, UseLevel } from '@brain-ripple/contracts/policy';
import { actionLevelRank, dataLevelRank } from '@brain-ripple/contracts/policy';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { scheduleCreate, scheduleUpdate } from '@brain-ripple/contracts/schedules';
import type { Schedule } from '@brain-ripple/contracts/schedules';
import { skillMaxChars, skillRefusalMessages } from '@brain-ripple/contracts/skills';
import type { Skill } from '@brain-ripple/contracts/skills';
import type { z } from 'zod';

import { reactionRefused } from './agents-api.ts';
import { ApiFailure, uploadFailure } from './api.ts';
import { isHeldQuestion } from './cards/card-rules.ts';
import { previewHash, revisionProblem, type ApprovalRevision, type EditableDraft, type EditableField } from './approval-edit.ts';
import { mockDiffReply } from './mock-diff-reply.ts';
import { mockFormattedReply } from './mock-formatted-reply.ts';
import { readSkillMd } from './s5a-api.ts';
import { mockRemoveWork } from './mock-work-removal.ts';

const tenant = 'tnt_demo';
let clock = Date.parse('2026-12-05T02:00:00Z');
const now = () => { clock += 1000; return new Date(clock).toISOString(); };
let serial = 0;
const next = (prefix: string) => { serial += 1; return `${prefix}_s5a${String(serial).padStart(5, '0')}`; };
/** A file with one of these in its name is refused as by a server with no room left, in other words than the screen's. */
const uploadLimitCodes = ['UPLOAD_LIMIT_MEMBER', 'UPLOAD_LIMIT_WORKSPACE'];
/** An outside tool's call as the server words its card (mcpCardDetail): the spellings chat turns into links, two spaces, a hidden turn. */
export const mockCallDetail = ['服務：示範筆記（0a1b2c3d）', '目標：page_id＝page-1', '工具：search', '參數：3 個', '・page_id：page-1',
  '・query：先看 [[kb:kbd_a#一|週報]]，再看 [[drive:1AbC|預算]]，交給 @[小明](usr_bob)', '・note：網址 https://example.test/a  b，藏字\u202E在這裡（假資料）'].join('\n');
type TaskStep = Extract<TaskStreamEvent, { type: 'step' }>;
type ScheduleRun = NonNullable<Schedule['last_run']>;
const final = new Set<AgentTask['status']>(['succeeded', 'failed', 'cancelled', 'stopped', 'blocked_policy']);

export interface MockS5aOptions {
  /** Milliseconds per scripted step; tests use 0. */
  stepMs?: number;
  /** The asker's highest data level (min with the agent's position is applied per agent). */
  myMaxData?: DataLevel;
  /** How many events of a task one reading gives, as the server's limit. */
  eventPage?: number;
  /** The agents to talk to (the preview passes the sidebar's agents); default: the two below. */
  agents?: readonly MockDmAgent[];
}

export interface MockDmAgent { id: string; name: string; my_use: UseLevel; max_data_level: DataLevel }

export function createMockS5a(me: { id: string; name: string }, options: MockS5aOptions = {}) {
  const stepMs = options.stepMs ?? 500;
  const myMax = options.myMaxData ?? 'confidential';
  const lower = (a: DataLevel, b: DataLevel) => dataLevelRank[a] <= dataLevelRank[b] ? a : b;
  const agents: MockDmAgent[] = options.agents ? options.agents.map(agent => ({ ...agent, max_data_level: lower(myMax, agent.max_data_level) })) : [
    { id: 'agt_s5a_research', name: '研究助理', my_use: 'approve', max_data_level: lower(myMax, 'confidential') },
    { id: 'agt_s5a_finance', name: '財務長 Agent', my_use: 'ask', max_data_level: 'public' },
  ];
  const threads = new Map<string, DmThreadMessage[]>();
  const retiredId = 'agt_s5a_retired';
  const retired: DmThreadMessage[] = [
    { id: 'stm_s5a_retired1', owner_id: me.id, agent_id: hiddenAgentId, role: 'user', body: '幫我整理上個月的採購清單（假資料）\n\n## 保留我打的字', task_id: null, approval_id: null, created_at: '2026-11-20T03:00:00.000Z' },
    { id: 'stm_s5a_retired2', owner_id: me.id, agent_id: hiddenAgentId, role: 'staff', body: '採購清單整理好了：共 12 筆（假資料）。\n\n' + mockFormattedReply, task_id: null, approval_id: null, created_at: '2026-11-20T03:01:00.000Z' },
  ];
  const tasks = new Map<string, AgentTask>();
  const streams = new Map<string, TaskStreamEvent[]>();
  /** The last number given out in each task's stream: a step's new state takes one too, and is not an event of the list. */
  const numbers = new Map<string, number>();
  const eventPage = options.eventPage ?? 500;
  const attachments = new Map<string, Attachment>();
  const raises: LevelRaise[] = [];
  const approvals: Approval[] = [];
  const cards: DecisionCard[] = [];
  const drafts = new Map<string, Omit<EditableDraft, 'hash'>>();
  const steering = new Map<string, string[]>();
  const installedSkills = new Map<string, { id: string; name: string }[]>(agents.filter(agent => agent.my_use !== 'ask')
    .map(agent => [agent.id, [{ id: 'skl_mock_weekly', name: '週報' }]]));
  const listeners = new Set<(event: ServerEvent) => void>();
  const emit = (event: ServerEvent) => { for (const listener of listeners) listener(event); };
  const sleep = () => new Promise<void>(resolve => { setTimeout(resolve, stepMs); });

  const findAgent = (agentId: string) => {
    const found = agents.find(agent => agent.id === agentId);
    if (!found) throw new ApiFailure(404);
    return found;
  };
  const limits = (agent: MockDmAgent): DmLimits => {
    const action = dmDefaultAction(agent.my_use);
    return {
      mode: agent.my_use === 'ask' ? 'ask' : 'assign', my_use: agent.my_use, action_level: action,
      max_data_level: agent.max_data_level, data_level: lower('internal', agent.max_data_level), can_raise: agent.my_use !== 'ask',
    };
  };
  const thread = (agentId: string) => {
    const list = threads.get(agentId) ?? [];
    threads.set(agentId, list);
    return list;
  };
  const receipts = new Set<string>();
  const post = (agentId: string, message: Omit<DmThreadMessage, 'id' | 'owner_id' | 'agent_id' | 'created_at'>, receipt = false) => {
    const record: DmThreadMessage = { id: next('stm'), owner_id: me.id, agent_id: agentId, created_at: now(), ...message };
    if (receipt) receipts.add(record.id);
    thread(agentId).push(record);
    emit({ type: 'staff_message.created', message: record });
    return record;
  };
  const update = (taskId: string, patch: Partial<AgentTask>) => {
    const current = tasks.get(taskId);
    if (!current || final.has(current.status)) return undefined;
    const task = { ...current, ...patch, updated_at: now() };
    tasks.set(taskId, task);
    emit({ type: 'task.updated', task });
    return task;
  };
  const isOpen = (taskId: string) => {
    const status = tasks.get(taskId)?.status;
    return status !== undefined && !final.has(status) && status !== 'on_hold';
  };
  const number = (taskId: string) => {
    const seq = (numbers.get(taskId) ?? 0) + 1;
    numbers.set(taskId, seq);
    return seq;
  };
  /** Like the server: the new state goes out, and becomes part of the step in the list. */
  const stepState = (taskId: string, state: StepState, more: Pick<TaskStep, 'reason' | 'waiting_for' | 'approval_id'> = {}) => {
    const list = streams.get(taskId) ?? [];
    const index = list.findIndex(event => event.type === 'step' && (event.state === 'running' || event.state === 'waiting'));
    const step = list[index];
    if (step?.type !== 'step' || !step.step_id) return;
    const seq = number(taskId);
    const at = now();
    const { seq: first, label, at: began, step_id } = step;
    list[index] = { type: 'step', seq: first, label, at: began, step_id, state, ...more, state_at: at, state_seq: seq };
    emit({ type: 'task.step_state', task_id: taskId, seq, step_id, state, ...more, at });
  };
  const stream = (taskId: string, event: { type: 'step'; label: string } | { type: 'text_delta'; text: string }) => {
    // The step before it ended, as far as the Agent can tell.
    if (event.type === 'step') stepState(taskId, 'done');
    const list = streams.get(taskId) ?? [];
    streams.set(taskId, list);
    const seq = number(taskId);
    const at = now();
    if (event.type === 'step') {
      serial += 1;
      const step_id = 'stp_' + serial.toString(16).padStart(16, '0');
      list.push({ type: 'step', seq, label: event.label, at, step_id, state: 'running', state_at: at, state_seq: seq });
      emit({ type: 'task.step', task_id: taskId, seq, label: event.label, step_id });
      update(taskId, { progress: event.label });
    } else {
      list.push({ type: 'text_delta', seq, text: event.text, at });
      emit({ type: 'task.text_delta', task_id: taskId, seq, text: event.text });
    }
  };
  const finish = (agentId: string, taskId: string, text: string) => {
    const status = tasks.get(taskId)?.status;
    if (status && !final.has(status)) stepState(taskId, 'done');
    const done = update(taskId, { status: 'succeeded', result: text, summary: text.slice(0, 80) });
    if (done) post(agentId, { role: 'staff', body: text, task_id: taskId, approval_id: null, request_id: done.request_id });
  };

  async function run(agent: MockDmAgent, taskId: string, body: string, previous: string | null, skill?: string) {
    await sleep();
    if (skill) stream(taskId, { type: 'step', label: `套用技能「${skill}」` });
    if (body.includes('[政策]')) {
      update(taskId, { status: 'blocked_policy', error_kind: 'data_policy', error_message: '這則訊息的資料等級高於這個 Agent 讀得到的上限（假資料）。' });
      return;
    }
    if (body.includes('[離線]')) { update(taskId, { status: 'waiting_bridge', progress: '等待你的 Brain Bridge 上線' }); return; }
    if (body.includes('[額度]')) {
      // A5 「等額度」: the engine's quota is used up; the runner retries at retry time (假資料).
      update(taskId, { status: 'waiting_quota', progress: '等 AI 額度恢復，預計 1 小時後自動繼續（假資料）' });
      return;
    }
    update(taskId, { status: 'running', executor: { runtime: 'bridge', bridge_id: 'brg_mock_mac', engine: 'claude', account: 'personal', model_used: 'claude-sonnet-5-5' } });
    stream(taskId, { type: 'step', label: '讀取你的問題' });
    await sleep();
    if (body.includes('[別人停止]')) {
      // An emergency stop pressed by someone else (假資料): the asker's screen must not say 「你停止」.
      await sleep();
      update(taskId, { status: 'stopped', error_kind: 'other', error_message: '緊急停止' });
      return;
    }
    if (body.includes('[電腦停止]')) {
      // The person's own computer ended the work (假資料), as when the app is closed: no reason comes with it.
      await sleep();
      update(taskId, { status: 'stopped' });
      return;
    }
    if (body.includes('[失敗]')) {
      update(taskId, { status: 'failed', error_kind: 'other', error_message: '假引擎失敗（假資料）。' });
      return;
    }
    if (body.includes('[中間失敗]')) {
      // One step fails and the Agent goes on without it (假資料): the work itself succeeds.
      stream(taskId, { type: 'step', label: '讀取檔案' });
      await sleep();
      if (!isOpen(taskId)) return;
      stream(taskId, { type: 'step', label: '搜尋網路' });
      await sleep();
      if (!isOpen(taskId)) return;
      stepState(taskId, 'failed', { reason: 'tool_error' });
      stream(taskId, { type: 'step', label: '整理摘要' });
      await sleep();
      if (isOpen(taskId)) finish(agent.id, taskId, '摘要整理好了；網路上的資料這次沒有查到（假資料）。');
      return;
    }
    if (body.includes('[長說明]')) {
      // A step whose name is longer than two lines (假資料); what to do about it comes last.
      stream(taskId, { type: 'step', label: '資料夾「示範專案」這次只能看，不能改（假資料）：裡面有一個項目還沒有設定完成，所以先保留原來的內容，其他資料夾照常使用，已經整理好的檔案也都還在。要讓 Agent 改這個資料夾，請先完成那個項目的設定，再重新送出這項工作；不確定怎麼設定，請找管理員協助。' });
      await sleep();
      if (isOpen(taskId)) finish(agent.id, taskId, '資料夾看完了，沒有改動（假資料）。');
      return;
    }
    if (body.includes('[A3看不到]')) {
      const approval: Approval = {
        id: next('apr'), tenant_id: tenant, task_id: taskId, agent_id: hiddenAgentId, origin_user_id: me.id,
        action: hiddenTaskTitle, detail: hiddenTaskInstructions, status: 'pending', hidden: true,
        decided_by: null, decided_at: null, created_at: now(), expires_at: new Date(Date.now() + 86400_000).toISOString(),
      };
      approvals.push(approval);
      update(taskId, { status: 'awaiting_approval' });
      emit({ type: 'approval.requested', approval });
      emit({ type: 'task.approval_requested', task_id: taskId, approval });
      return;
    }
    if (body.includes('[填登入]') || body.includes('[操作App]')) {
      const step: NonNullable<Approval['computer_use']> = body.includes('[填登入]')
        // A name written from right to left: it must not turn the words around it.
        ? { app: { bundle_id: 'browser', name: '瀏覽器' }, act: 'fill', target: 'x', text_preview: null,
          fill: { item_name: 'חנות (假資料) 2', field: 'password', site: 'https://shop.example.test' } }
        : { app: { bundle_id: 'com.apple.TextEdit', name: '文字編輯' }, act: 'click', target: '儲存（假資料）', text_preview: null };
      const approval: Approval = {
        id: next('apr'), tenant_id: tenant, task_id: taskId, agent_id: agent.id, origin_user_id: me.id,
        action: 'computer_use.' + step.act, status: 'pending', kind: 'computer_use', bridge_id: 'brg_mock_mac', computer_use: step,
        detail: step.fill ? '{"tool":"fill_login"}' : JSON.stringify({ app: step.app.name, tool: 'click', query: step.target }),
        decided_by: null, decided_at: null, created_at: now(), expires_at: new Date(Date.now() + 86400_000).toISOString(),
      };
      approvals.push(approval);
      update(taskId, { status: 'awaiting_approval' });
      emit({ type: 'approval.requested', approval });
      emit({ type: 'task.approval_requested', task_id: taskId, approval });
      return;
    }
    if (body.includes('[MCP]')) {
      const approval: Approval = {
        id: next('apr'), tenant_id: tenant, task_id: taskId, agent_id: agent.id, origin_user_id: me.id,
        action: 'mcp.mock.search', detail: 'MCP 工具（假資料）：在「示範筆記」搜尋「週報」。', status: 'pending',
        decided_by: null, decided_at: null, created_at: now(), expires_at: new Date(Date.now() + 86400_000).toISOString(),
      };
      // As from the server: the list says which Mac opened it, the events below do not.
      approvals.push({ ...approval, allow_tool_bridge_id: 'brg_mock' });
      update(taskId, { status: 'awaiting_approval' });
      emit({ type: 'approval.requested', approval });
      emit({ type: 'task.approval_requested', task_id: taskId, approval });
      return;
    }
    if (body.includes('[MCP細節]')) {
      const approval: Approval = {
        id: next('apr'), tenant_id: tenant, task_id: taskId, agent_id: agent.id, origin_user_id: me.id,
        action: 'mcp.mock.search', detail: mockCallDetail, status: 'pending',
        decided_by: null, decided_at: null, created_at: now(), expires_at: new Date(Date.now() + 86400_000).toISOString(),
      };
      approvals.push({ ...approval, allow_tool_bridge_id: 'brg_mock' });
      update(taskId, { status: 'awaiting_approval' });
      emit({ type: 'approval.requested', approval });
      emit({ type: 'task.approval_requested', task_id: taskId, approval });
      return;
    }
    if (body.includes('[打字細節]')) {
      // Only the start of the words came: the card says so.
      const approval: Approval = {
        id: next('apr'), tenant_id: tenant, task_id: taskId, agent_id: agent.id, origin_user_id: me.id,
        action: 'computer_use.type', detail: '{"app":"備忘錄","tool":"type_text","text_length":120}', status: 'pending',
        kind: 'computer_use', bridge_id: 'brg_mock_mac',
        computer_use: { app: { bundle_id: 'com.apple.Notes', name: '備忘錄' }, act: 'type', target: 'e12',
          text_preview: '本週進度（假資料）：' + '首頁改版完成，'.repeat(9) + '下週再驗收，…', text_length: 120 },
        decided_by: null, decided_at: null, created_at: now(), expires_at: new Date(Date.now() + 86400_000).toISOString(),
      };
      approvals.push(approval);
      update(taskId, { status: 'awaiting_approval' });
      emit({ type: 'approval.requested', approval });
      emit({ type: 'task.approval_requested', task_id: taskId, approval });
      return;
    }
    if (body.includes('[A3]')) {
      const approval: Approval & { editable_fields: EditableField[] } = {
        id: next('apr'), tenant_id: tenant, task_id: taskId, agent_id: agent.id, origin_user_id: me.id,
        action: '對外寄出郵件（假資料）', detail: '寄給 example@example.test：本週進度摘要。', status: 'pending',
        decided_by: null, decided_at: null, created_at: now(), expires_at: new Date(Date.now() + 86400_000).toISOString(),
        editable_fields: ['subject', 'body'],
      };
      approvals.push(approval);
      drafts.set(approval.id, {
        approval_id: approval.id, subject: '本週進度摘要',
        body: 'Hi，\n\n本週完成首頁改版與登入流程，下週進行驗收。\n細節見 https://example.test/report\n\n謝謝',
        fixed: [
          { label: '收件人', value: 'example@example.test' }, { label: '寄件帳號', value: '示範帳號（假資料）' },
          { label: '附件', value: '無' },
        ],
      });
      stream(taskId, { type: 'step', label: '寄出郵件' });
      stepState(taskId, 'waiting', { waiting_for: 'approval', approval_id: approval.id });
      update(taskId, { status: 'awaiting_approval' });
      post(agent.id, { role: 'staff', body: '@[' + agent.name + '](' + agent.id + ') 要執行需要你核准的動作（A3）：' + approval.action + '\n' + approval.detail,
        task_id: taskId, approval_id: approval.id, request_id: tasks.get(taskId)?.request_id ?? null });
      emit({ type: 'approval.requested', approval });
      emit({ type: 'task.approval_requested', task_id: taskId, approval });
      return;
    }
    if (body.includes('[放寬]')) {
      const raise: LevelRaise = {
        id: next('lvr'), task_id: taskId, agent_id: agent.id, origin_user_id: me.id, from_level: 'A1', to_level: 'A2',
        abilities: [...levelRaiseAbilities.A2 ?? []], reason: '我需要把摘要發到 #產品 頻道（假資料，Agent 的說法）。',
        status: 'pending', decided_at: null, created_at: now(),
      };
      raises.push(raise);
      emit({ type: 'task.level_raise_requested', task_id: taskId, level_raise: raise });
      return;
    }
    if (body.includes('[決定]')) {
      const card: DecisionCard = {
        id: next('dcc'), task_id: taskId, agent_id: agent.id, origin_user_id: me.id, question: '報告要用哪個版本？',
        options: [{ id: 'short', label: '一頁摘要', detail: '' }, { id: 'full', label: '完整報告', detail: '含附錄' }],
        recommended: { option_id: 'short', reason: '你上次選一頁版（Agent 的說法）。' }, risk: '', on_timeout: 'stay',
        status: 'pending', answer: null, answered_at: null, due_at: new Date(Date.now() + 86400_000).toISOString(), created_at: now(),
      };
      cards.push(card);
      update(taskId, { status: 'awaiting_decision' });
      emit({ type: 'decision_card.requested', card });
      return;
    }
    if (body.includes('[限定發言]') || body.includes('[限定回覆]')) {
      // An Agent's own words held from work that read limited content (假資料): a held line, or with [限定回覆] a held
      // reply. limited_notice stands for the server's mark, so the page shows its fixed reminder.
      const reply = body.includes('[限定回覆]');
      const card: DecisionCard = {
        id: next('dcc'), task_id: taskId, agent_id: agent.id, origin_user_id: me.id,
        question: reply ? '這則 Agent 回覆涉及承諾，頻道裡先顯示固定句。你要核准（可以改字）還是放棄？' : '這則 Agent 草稿涉及承諾，你希望怎麼處理？',
        options: reply
          ? [{ id: 'approve', label: '核准（可改字）', detail: '' }, { id: 'discard', label: '放棄這則回覆', detail: '' }]
          : [{ id: 'revise', label: '請 Agent 改寫', detail: '' }, { id: 'discard', label: '放棄這則發言', detail: '' }],
        recommended: null, risk: '', on_timeout: 'stay', status: 'pending', answer: null, answered_at: null,
        due_at: new Date(Date.now() + 86400_000).toISOString(), created_at: now(),
        speech_draft: '週五前回覆客戶 CLIENT-FAKE 報價（假資料）', limited_notice: true,
        ...(reply && { held_message_id: next('msg') }),
      };
      cards.push(card);
      update(taskId, { status: 'awaiting_decision' });
      emit({ type: 'decision_card.requested', card });
      return;
    }
    if (body.includes('[提問]')) {
      const card: DecisionCard = {
        id: next('dcc'), task_id: taskId, agent_id: agent.id, origin_user_id: me.id, question: '這則 Agent 草稿涉及金額，你希望怎麼處理？',
        options: [{ id: 'approve', label: '核准送出（可改字）', detail: '' }, { id: 'revise', label: '請 Agent 改寫', detail: '' }, { id: 'discard', label: '放棄這則發言', detail: '' }],
        recommended: null, risk: '', speech_draft: '下個月的場地費 12,000 元要算在哪個專案？（假資料）', on_timeout: 'stay',
        ask_agent_ids: agents.filter(other => other.id !== agent.id).slice(0, 1).map(other => other.id),
        status: 'pending', answer: null, answered_at: null, due_at: new Date(Date.now() + 86400_000).toISOString(), created_at: now(),
      };
      cards.push(card);
      update(taskId, { status: 'awaiting_decision' });
      emit({ type: 'decision_card.requested', card });
      return;
    }
    if (body.includes('[慢]')) {
      for (let step = 1; step <= 30 && isOpen(taskId); step += 1) {
        const steer = steering.get(taskId)?.shift();
        stream(taskId, { type: 'step', label: steer ? `收到補充指示：${steer}` : `慢工作 ${String(step)}/30` });
        await sleep();
      }
      if (isOpen(taskId)) finish(agent.id, taskId, '慢工作完成（假資料）。');
      return;
    }
    if (body.includes('[寫到一半]')) {
      // A reply that is not finished yet, with parts that are wider than a phone (假資料).
      stream(taskId, { type: 'text_delta', text: ['先整理好的部分（假資料）：', '1. 第一步\n2. 第二步', '```js\nconst fake = "' + 'x'.repeat(240) + '";\n```',
        '| 項目 | 一月 | 二月 | 三月 | 四月 | 五月 |\n| --- | --- | --- | --- | --- | --- |\n| 數量 | 1 | 2 | 3 | 4 | 5 |',
        '[![假圖](https://picture.example/badge.svg)](https://github.com/example/a)', '接著寫'].join('\n\n') });
      for (let step = 1; step <= 30 && isOpen(taskId); step += 1) await sleep();
      if (isOpen(taskId)) finish(agent.id, taskId, '寫完了（假資料）。');
      return;
    }
    if (body.includes('[排版]')) {
      // An unfinished fence, followed by the saved reply.
      stream(taskId, { type: 'text_delta', text: '正在核對清單（假資料）。\n\n```js\nconst count = 12;' });
      for (let step = 1; step <= 7 && isOpen(taskId); step += 1) await sleep();
      if (isOpen(taskId)) finish(agent.id, taskId, mockFormattedReply);
      return;
    }
    if (body.includes('[改動]')) {
      finish(agent.id, taskId, mockDiffReply);
      return;
    }
    if (body.includes('[閱讀位置]')) {
      for (let step = 1; step <= 20 && isOpen(taskId); step += 1) {
        const text = `核對第 ${String(step)} 項（假資料）。`;
        stream(taskId, { type: 'step', label: text });
        stream(taskId, { type: 'text_delta', text });
        await sleep();
      }
      if (isOpen(taskId)) finish(agent.id, taskId, '核對完畢（假資料）。');
      return;
    }
    if (body.includes('[很長]')) {
      const text = '很長的回答（假資料）開頭。' + '長'.repeat(9000) + '\n\n'
        + mockFormattedReply + '\n\n第 8,001 字以後的結尾（假資料）。';
      const done = update(taskId, { status: 'succeeded', result: text, summary: '很長的回答（假資料）' });
      if (done) post(agent.id, { role: 'staff', body: dmReply(text), task_id: taskId, approval_id: null, request_id: done.request_id });
      return;
    }
    stream(taskId, { type: 'step', label: '整理回答' });
    const text = previous && /上一題|剛剛|那/.test(body)
      ? `接續上一題「${previous.slice(0, 40)}」：預算是 120 萬（假資料）。[[kb:kbd_mock_budget#預算|2027 預算]]`
      : `這是「${agent.name}」的回答（假資料）。來源：[[kb:kbd_mock_plan|計畫]]、[[drive:mock_drive_file|會議紀錄]]`;
    for (const piece of text.match(/.{1,12}/gsu) ?? []) {
      if (!isOpen(taskId)) return;
      stream(taskId, { type: 'text_delta', text: piece });
      await sleep();
    }
    if (isOpen(taskId)) finish(agent.id, taskId, text);
  }

  /** Every message as the page sent it, refused ones too. */
  const requests: DmSend[] = [];

  return {
    requests,
    agents: () => Promise.resolve(agents.map(agent => ({ ...agent }))),
    limits: (agentId: string) => Promise.resolve(limits(findAgent(agentId))),
    skills: (agentId: string) => { findAgent(agentId); return Promise.resolve([...(installedSkills.get(agentId) ?? [])]); },
    thread: (agentId: string) => {
      if (agentId === retiredId) return Promise.resolve({ items: retired.map(message => ({ ...message })), has_more: false });
      findAgent(agentId);
      return Promise.resolve({ items: [...thread(agentId)], has_more: false });
    },
    pastAgents: () => Promise.resolve([{ agent_id: retiredId, last_message_at: '2026-11-20T03:01:00.000Z' }]),

    send(agentId: string, raw: DmSend): Promise<DmSendResult> {
      requests.push(raw);
      const parsed = dmSend.safeParse(raw);
      if (!parsed.success) return Promise.reject(new ApiFailure(400));
      if (parsed.data.body.includes('[送出失敗]')) return Promise.reject(new ApiFailure(500));
      const input = parsed.data;
      const agent = findAgent(agentId);
      const auto = limits(agent);
      const action: ActionLevel = input.advanced?.action_level ?? auto.action_level;
      if (actionLevelRank[action] > actionLevelRank[auto.action_level]) {
        return Promise.reject(new ApiFailure(400, { 400: dmRefusalMessages.override_raises }));
      }
      const files = input.attachment_ids.map(id => attachments.get(id));
      if (files.some(file => file?.status !== 'ready' || file.task_id !== null)) {
        return Promise.reject(new ApiFailure(400, { 400: dmRefusalMessages.attachment_not_ready }));
      }
      // 「進階」 only lowers: compared with the automatic level (attachments included), never with the ceiling.
      const chosen = dmMessageDataLevel(auto.max_data_level, files.flatMap(file => file ? [file.data_level] : []),
        input.advanced?.data_level);
      if ('refusal' in chosen) return Promise.reject(new ApiFailure(400, { 400: dmRefusalMessages[chosen.refusal] }));
      const data = chosen.level;
      const skill = input.skill_id ? (installedSkills.get(agentId) ?? []).find(item => item.id === input.skill_id) : undefined;
      if (input.skill_id && !skill) return Promise.reject(new ApiFailure(400, { 400: '這個技能不是你的，或沒有裝在這個 Agent 上。' }));
      const fresh = input.conversation === 'new';
      const earlier = fresh ? null : [...thread(agentId)].reverse().find(message => message.role === 'user')?.body ?? null;
      const requestId = next('req');
      const taskId = next('tsk');
      const stamp = now();
      const message = post(agentId, {
        role: 'user', body: input.body, task_id: taskId, approval_id: null, request_id: requestId,
        attachments: files.flatMap(file => file ? [{ ...file, task_id: taskId }] : []), ...(fresh && { context_start: true }),
      });
      for (const file of files) if (file) attachments.set(file.id, { ...file, task_id: taskId });
      const task: AgentTask = {
        id: taskId, tenant_id: tenant, request_id: requestId, agent_id: agentId, status: 'queued', summary: null, result: null,
        error_kind: null, error_message: null, run_record_id: null, created_at: stamp, updated_at: stamp,
        executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
        action_ceiling: action, message_id: message.id, progress: null,
        action_level_chosen: input.advanced?.action_level !== undefined, skill_id: input.skill_id ?? null,
        handoff: {
          version: 1, id: next('hnd'), tenant_id: tenant, origin_user_id: me.id, hop: 1, to_agent_id: agentId,
          chain: [{ kind: 'user', id: me.id }, { kind: 'agent', id: agentId }], action_level: action, data_level: data,
          task: { title: input.body.slice(0, 200), instructions: input.body, expected_output: '' },
          context: { message_ids: [], source_ids: [], ...input.advanced?.context },
          entry: { kind: 'agent_dm', agent_id: agentId }, parent_task_id: null, request_id: requestId, created_at: stamp,
        },
      };
      tasks.set(taskId, task);
      emit({ type: 'task.updated', task });
      post(agentId, { role: 'staff', body: '已收到一項 Agent 私訊工作。', task_id: taskId, approval_id: null, request_id: requestId }, true);
      void run(agent, taskId, input.body, earlier, skill?.name);
      return Promise.resolve({ message, task });
    },

    /** Like the server: the type comes from the bytes (attachmentTypeOf); a bad name → 400; over the body limit → 413. */
    upload(agentId: string, file: { name: string; type: string; bytes: Uint8Array }, dataLevel: DataLevel = 'internal'): Promise<Attachment> {
      const agent = findAgent(agentId);
      if (!attachmentName.safeParse(file.name).success) return Promise.reject(new ApiFailure(400));
      const size = file.bytes.length;
      if (size > attachmentUploadMaxBytes) return Promise.reject(new ApiFailure(413));
      const code = uploadLimitCodes.find(item => file.name.includes(item));
      if (code) {
        const answer = Response.json({ error: { code, message: 'not shown as received', retryable: false } }, { status: 422 });
        return uploadFailure(answer, {}).then(failure => Promise.reject(failure));
      }
      const type = size === 0 || size > attachmentMaxBytes ? null : attachmentTypeOf(file.bytes, file.type, file.name);
      const level: DataLevel = file.name.includes('機密') ? 'confidential' : dataLevel;
      const rejection = size > attachmentMaxBytes ? 'too_large' as const : size === 0 ? 'empty' as const
        : !type ? 'type' as const : dataLevelRank[level] > dataLevelRank[agent.max_data_level] ? 'data_level' as const : null;
      const record: Attachment = {
        id: next('att'), owner_id: me.id, agent_id: agentId, name: file.name, mime_type: type ?? file.type.slice(0, 100),
        size, data_level: level, status: rejection ? 'rejected' : 'ready', rejection, task_id: null, created_at: now(),
      };
      if (!rejection) attachments.set(record.id, record);
      return Promise.resolve(record);
    },

    removeWork: mockRemoveWork({
      me: me.id, task: id => tasks.get(id), putTask: task => { tasks.set(task.id, task); },
      threads: () => threads.values(), files: attachments, emit,
    }),
    stop(taskId: string) {
      const task = update(taskId, { status: 'cancelled' });
      if (!task) return Promise.reject(new ApiFailure(409));
      for (const [index, raise] of raises.entries()) {
        if (raise.task_id === taskId && raise.status === 'pending') raises[index] = { ...raise, status: 'expired', decided_at: now() };
      }
      return Promise.resolve(task);
    },
    instruct(taskId: string, body: string) {
      if (!isOpen(taskId)) return Promise.reject(new ApiFailure(409));
      steering.set(taskId, [...steering.get(taskId) ?? [], body]);
      const task = tasks.get(taskId);
      if (!task) return Promise.reject(new ApiFailure(404));
      return Promise.resolve({ id: next('ins'), delivery: 'live' as const, task });
    },
    events(taskId: string, after = 0) {
      if (!tasks.has(taskId)) return Promise.reject(new ApiFailure(404));
      const rest = (streams.get(taskId) ?? []).filter(event => event.seq > after);
      return Promise.resolve({ items: rest.slice(0, eventPage), has_more: rest.length > eventPage });
    },
    task(taskId: string) {
      const task = tasks.get(taskId);
      return task ? Promise.resolve(task) : Promise.reject(new ApiFailure(404));
    },

    levelRaises: () => Promise.resolve({ items: raises.filter(raise => raise.status === 'pending') }),
    /** `by` defaults to the asker; anyone else gets 404, like the server (only the asker's press counts). */
    decideLevelRaise(raiseId: string, decision: 'approve' | 'reject', by = me.id) {
      const index = raises.findIndex(raise => raise.id === raiseId);
      const found = raises[index];
      if (found?.origin_user_id !== by) return Promise.reject(new ApiFailure(404));
      if (found.status !== 'pending' || !isOpen(found.task_id)) return Promise.reject(new ApiFailure(409));
      const raise: LevelRaise = { ...found, status: decision === 'approve' ? 'approved' : 'rejected', decided_at: now() };
      raises[index] = raise;
      emit({ type: 'task.level_raise_decided', task_id: raise.task_id, level_raise: raise });
      const task = tasks.get(raise.task_id);
      if (decision === 'approve') update(raise.task_id, { action_ceiling: raise.to_level });
      if (task) setTimeout(() => { finish(task.agent_id, task.id, decision === 'approve' ? '已發到頻道（假資料）。' : '沒有放寬，只給你草稿（假資料）。'); }, stepMs);
      return Promise.resolve(raise);
    },

    approvals: () => Promise.resolve({ items: approvals.filter(approval => approval.status === 'pending' || approval.status === 'kept') }),
    decideApproval(approvalId: string, decision: 'approve' | 'reject' | 'keep_draft', via: 'button' | 'reaction' = 'button') {
      const index = approvals.findIndex(approval => approval.id === approvalId);
      const found = approvals[index];
      if (!found) return Promise.reject(new ApiFailure(404));
      // Approval cards are A3: a reaction never decides one (the server answers 400 and records it).
      if (via === 'reaction') return Promise.reject(new ApiFailure(400, { 400: reactionRefused }));
      if (found.status !== 'pending') return Promise.reject(new ApiFailure(409));
      const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'kept';
      const approval: Approval = { ...found, status, decided_by: me.id, decided_at: now() };
      approvals[index] = approval;
      emit({ type: 'approval.decided', approval });
      const task = tasks.get(approval.task_id);
      if (decision === 'keep_draft') update(approval.task_id, { status: 'on_hold', progress: '保留草稿，等你再送核准' });
      else if (decision === 'reject') {
        stepState(approval.task_id, 'denied', { reason: 'rejected' });
        update(approval.task_id, { status: 'cancelled', error_kind: 'rejected' });
      } else if (task) { stepState(task.id, 'running'); update(task.id, { status: 'running' }); setTimeout(() => { finish(task.agent_id, task.id, found.computer_use?.fill ? '已填好（假資料）。' : found.computer_use ? '已操作（假資料）。' : '郵件已寄出（假資料）。'); }, stepMs); }
      return Promise.resolve(approval);
    },
    approvalDraft(approvalId: string, by = me.id) {
      const found = approvals.find(approval => approval.id === approvalId);
      if (found?.origin_user_id !== by) return Promise.reject(new ApiFailure(404));
      if (found.status !== 'pending') return Promise.reject(new ApiFailure(409));
      const draft = drafts.get(approvalId);
      return Promise.resolve(draft ? { ...draft, hash: previewHash(draft) } : null);
    },
    reviseApproval(approvalId: string, revision: ApprovalRevision, by = me.id) {
      const index = approvals.findIndex(approval => approval.id === approvalId);
      const found = approvals[index];
      const draft = drafts.get(approvalId);
      if (found?.origin_user_id !== by) return Promise.reject(new ApiFailure(404));
      if (!draft || found.status !== 'pending' || revision.base_hash !== previewHash(draft)) return Promise.reject(new ApiFailure(409));
      const problem = revisionProblem(draft, revision.subject, revision.body);
      if (problem) return Promise.reject(new ApiFailure(400, { 400: problem }));
      const approval: Approval = {
        ...found, status: 'approved', decided_by: by, decided_at: now(),
        detail: '寄給 example@example.test（已編輯後送出）：' + (revision.subject ?? ''),
      };
      approvals[index] = approval;
      drafts.delete(approvalId);
      emit({ type: 'approval.decided', approval });
      const task = tasks.get(approval.task_id);
      if (task) {
        stepState(task.id, 'running');
        update(task.id, { status: 'running' });
        setTimeout(() => { finish(task.agent_id, task.id, '郵件已照你編輯後的版本寄出（假資料）。'); }, stepMs);
      }
      return Promise.resolve(approval);
    },
    resubmitApproval(approvalId: string) {
      const kept = approvals.find(approval => approval.id === approvalId);
      if (kept?.status !== 'kept' || tasks.get(kept.task_id)?.status !== 'on_hold') return Promise.reject(new ApiFailure(409));
      const approval: Approval = {
        ...kept, id: next('apr'), status: 'pending', decided_by: null, decided_at: null, created_at: now(), resubmitted_from: kept.id,
      };
      // Like the contract: the kept card turns `resubmitted` (once only) and the task waits on the new card.
      const keptIndex = approvals.indexOf(kept);
      approvals[keptIndex] = { ...kept, status: 'resubmitted' };
      approvals.push(approval);
      const draft = drafts.get(kept.id);
      if (draft) drafts.set(approval.id, { ...draft, approval_id: approval.id });
      stepState(kept.task_id, 'waiting', { waiting_for: 'approval', approval_id: approval.id });
      update(kept.task_id, { status: 'awaiting_approval', progress: '重新送出核准，等你決定' });
      emit({ type: 'approval.requested', approval });
      return Promise.resolve(approval);
    },

    decisionCards: () => Promise.resolve({ items: cards.filter(card => card.status === 'pending') }),
    answerDecisionCard(cardId: string, optionId: string, note = '', by = me.id) {
      const index = cards.findIndex(card => card.id === cardId);
      const found = cards[index];
      if (found?.origin_user_id !== by) return Promise.reject(new ApiFailure(404));
      if (found.status !== 'pending' || !found.options.some(option => option.id === optionId)) return Promise.reject(new ApiFailure(409));
      const card: DecisionCard = { ...found, status: 'answered', answer: { option_id: optionId, note }, answered_at: now() };
      cards[index] = card;
      emit({ type: 'decision_card.decided', card });
      update(card.task_id, { status: 'running' });
      setTimeout(() => { finish(card.agent_id, card.task_id, `照你選的「${optionId}」完成（假資料）。`); }, stepMs);
      return Promise.resolve(card);
    },

    /** 核准 on a held reply's or a held question's card (fake: always goes out, no channel message changes). */
    releaseHeldReply(cardId: string, body: string, by = me.id) {
      const index = cards.findIndex(card => card.id === cardId);
      const found = cards[index];
      if (found?.origin_user_id !== by || (!found.held_message_id && !isHeldQuestion(found))) return Promise.reject(new ApiFailure(404));
      if (found.status !== 'pending' || !body.trim()) return Promise.reject(new ApiFailure(409));
      const card: DecisionCard = { ...found, status: 'answered', answer: { option_id: 'approve', note: '' }, answered_at: now() };
      cards[index] = card;
      emit({ type: 'decision_card.decided', card });
      update(card.task_id, { status: 'running' });
      return Promise.resolve({ card });
    },

    isReceipt: (messageId: string) => receipts.has(messageId),
    listen(listener: (event: ServerEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
export type MockS5a = ReturnType<typeof createMockS5a>;

const hex = (bytes: Uint8Array) => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
async function sha256(text: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

export function createMockS5aLists(me: { id: string; name: string }, ownAgentIds: readonly string[]) {
  const stamp = now();
  const later = (ms: number) => new Date(Date.parse(stamp) + ms).toISOString();
  const skills: Skill[] = [{
    id: 'skl_mock_weekly', owner_id: me.id, name: '週報', description: '每週五整理本週完成事項（假資料）', body: '列出完成、卡住、下週計畫。',
    version: 2, installed_agent_ids: ownAgentIds.slice(0, 1), created_at: stamp, updated_at: stamp,
  }];
  const versions = new Map<string, { version: number; body: string; name: string; description: string; created_at: string }[]>([
    ['skl_mock_weekly', [
      { version: 1, name: '週報', description: '每週五整理本週完成事項（假資料）', body: '列出完成事項。', created_at: stamp },
      { version: 2, name: '週報', description: '每週五整理本週完成事項（假資料）', body: '列出完成、卡住、下週計畫。', created_at: stamp },
    ]],
  ]);
  const schedules: Schedule[] = [
    {
      id: 'sch_mock_weekly', owner_id: me.id, agent_id: ownAgentIds[0] ?? 'agt_s5a_research', title: '每週一整理週報（假資料）',
      instructions: '整理上週完成事項。', trigger: { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' }, completion: { kind: 'never' },
      action_level: 'A1', data_level: 'internal', enabled: true, disabled_reason: null, completed_at: null, next_run_at: '2026-12-07T01:00:00.000Z',
      last_run: { id: 'run_mock_1', schedule_id: 'sch_mock_weekly', task_id: null, test: false, status: 'succeeded', location: 'owner_bridge', folded: 0, started_at: stamp, finished_at: stamp },
      has_webhook_token: false, created_at: stamp, updated_at: stamp,
    },
    {
      id: 'sch_mock_hook', owner_id: me.id, agent_id: ownAgentIds[0] ?? 'agt_s5a_research', title: '收到 CI 結果時摘要（假資料）',
      instructions: '摘要這次 CI 結果。', trigger: { kind: 'webhook' }, completion: { kind: 'after_runs', runs: 10 },
      action_level: 'A0', data_level: 'internal', enabled: false, disabled_reason: 'by_person', completed_at: null, next_run_at: null,
      last_run: { id: 'run_mock_2', schedule_id: 'sch_mock_hook', task_id: null, test: true, status: 'waiting_owner', location: null, folded: 3, started_at: stamp, finished_at: null },
      has_webhook_token: true, created_at: stamp, updated_at: stamp,
    },
    {
      // Someone else's schedule on a company agent: the core tier sees it and may turn it off or delete it.
      id: 'sch_mock_company', owner_id: 'usr_mock_other', agent_id: 'agt_mock_company', title: '每天早上整理客服單（假資料，別人設定的）',
      instructions: '整理昨天的客服單。', trigger: { kind: 'cron', cron: '0 8 * * *', timezone: 'Asia/Taipei' }, completion: { kind: 'never' },
      action_level: 'A1', data_level: 'internal', enabled: true, disabled_reason: null, completed_at: null, next_run_at: '2026-12-06T00:00:00.000Z',
      last_run: null, has_webhook_token: false, created_at: stamp, updated_at: stamp,
    },
    {
      // Paused by 「停止」: off until its owner turns it back on.
      id: 'sch_mock_paused', owner_id: me.id, agent_id: ownAgentIds[0] ?? 'agt_s5a_research', title: '每月一號對帳（假資料，按停止時暫停）',
      instructions: '核對上個月的帳。', trigger: { kind: 'cron', cron: '0 9 1 * *', timezone: 'Asia/Taipei' }, completion: { kind: 'never' },
      action_level: 'A1', data_level: 'internal', enabled: false, disabled_reason: 'emergency_stop', completed_at: null, next_run_at: null,
      last_run: null, has_webhook_token: false, created_at: stamp, updated_at: stamp,
    },
    {
      // Event and condition schedules paused by 「停止」: turning them back on says they start from now.
      id: 'sch_mock_paused_event', owner_id: me.id, agent_id: ownAgentIds[0] ?? 'agt_s5a_research', title: '工作完成時通知（假資料，按停止時暫停）',
      instructions: '通知工作完成。', trigger: { kind: 'event', event: 'task.succeeded' }, completion: { kind: 'never' },
      action_level: 'A1', data_level: 'internal', enabled: false, disabled_reason: 'emergency_stop', completed_at: null, next_run_at: null,
      last_run: null, has_webhook_token: false, created_at: stamp, updated_at: stamp,
    },
    {
      id: 'sch_mock_paused_condition', owner_id: me.id, agent_id: ownAgentIds[0] ?? 'agt_s5a_research', title: '工作項完成時收尾（假資料，按停止時暫停）',
      instructions: '整理收尾事項。', trigger: { kind: 'condition', condition: 'work_item.done', object_id: 'wi_mock_fake', every_minutes: 15 },
      completion: { kind: 'never' },
      action_level: 'A1', data_level: 'internal', enabled: false, disabled_reason: 'emergency_stop', completed_at: null, next_run_at: null,
      last_run: null, has_webhook_token: false, created_at: stamp, updated_at: stamp,
    },
    {
      id: 'sch_mock_company_paused', owner_id: 'usr_mock_other', agent_id: 'agt_mock_company', title: '每週五寄出週報（假資料，別人設定的、按停止時暫停）',
      instructions: '寄出本週週報。', trigger: { kind: 'cron', cron: '0 17 * * 5', timezone: 'Asia/Taipei' }, completion: { kind: 'never' },
      action_level: 'A1', data_level: 'internal', enabled: false, disabled_reason: 'emergency_stop', completed_at: null, next_run_at: null,
      last_run: null, has_webhook_token: false, created_at: stamp, updated_at: stamp,
    },
  ];
  const runs = new Map<string, ScheduleRun[]>(schedules.flatMap(item => item.last_run ? [[item.id, [item.last_run]] as const] : []));
  const decision = (id: string, title: string, status: DecisionView['status'], extra: Partial<DecisionView> = {}): DecisionView => ({
    id, tenant_id: tenant, created_by: me.id, created_at: stamp, updated_at: stamp, title, context: '（假資料）', decision: title,
    decided_by: me.id, space_id: null, superseded_by: null, status, decided_at: status === 'proposed' ? null : stamp, supersedes: null, ...extra,
  });
  const decisions: DecisionView[] = [
    decision('dec_mock_old', '個人 AI 帳號只到內部', 'superseded', { superseded_by: 'dec_mock_new', supersedes: 'dec_mock_hidden' }),
    decision('dec_mock_new', '個人 AI 帳號到機密為止', 'decided', { supersedes: 'dec_mock_old' }),
    decision('dec_mock_draft', '先做部門與專案', 'proposed'),
  ];
  // Someone else's space: never listed, never named.
  const hidden = new Map<string, DecisionView>([['dec_mock_hidden', decision('dec_mock_hidden', '別人空間的決策（不應出現）', 'superseded', {
    created_by: 'usr_mock_bob', decided_by: 'usr_mock_bob', space_id: 'spc_mock_private', superseded_by: 'dec_mock_old',
  })]]);
  // A link to a decision the asker cannot read is never named, not even by id.
  const masked = (item: DecisionView): DecisionView => ({
    ...item,
    supersedes: decisions.some(other => other.id === item.supersedes) ? item.supersedes ?? null : null,
    superseded_by: decisions.some(other => other.id === item.superseded_by) ? item.superseded_by : null,
  });
  const chainLink = (id: string) => {
    const shown = decisions.find(item => item.id === id);
    return shown ? { hidden: false as const, decision: masked(shown) } : { hidden: true as const };
  };

  const refuse = (reason: keyof typeof skillRefusalMessages) => Promise.reject(new ApiFailure(400, { 400: skillRefusalMessages[reason] }));
  const checkSkill = (skillMd: string, selfId?: string) => {
    const parsed = readSkillMd(skillMd);
    if (!parsed) return { refusal: 'no_frontmatter' as const };
    if (/^\s*(?:scripts\/|allowed-tools:)/m.test(skillMd)) return { refusal: 'has_files' as const };
    if (parsed.body.length > skillMaxChars) return { refusal: 'too_long' as const };
    if (skills.some(skill => skill.id !== selfId && skill.name === parsed.name)) return { refusal: 'name_taken' as const };
    return { parsed };
  };
  const keepVersion = (skill: Skill) => {
    versions.set(skill.id, [...versions.get(skill.id) ?? [], {
      version: skill.version, name: skill.name, description: skill.description, body: skill.body, created_at: skill.updated_at,
    }]);
  };
  // FAKE: the preview user is core, so company schedules someone else set are visible (turn off only).
  const visible = (item: Schedule) => item.owner_id === me.id || item.agent_id === 'agt_mock_company';
  const findSchedule = (id: string, own = true) => {
    const index = schedules.findIndex(item => item.id === id && (own ? item.owner_id === me.id : visible(item)));
    const found = schedules[index];
    return found ? { index, found } : undefined;
  };
  const saveSchedule = (index: number, schedule: Schedule) => { schedules[index] = schedule; return schedule; };
  const nextRun = (schedule: Pick<Schedule, 'enabled' | 'trigger'>) => schedule.enabled && schedule.trigger.kind === 'cron' ? later(86400_000) : null;

  return {
    skills: () => Promise.resolve({ items: skills.filter(skill => skill.owner_id === me.id) }),
    createSkill(skillMd: string) {
      const checked = checkSkill(skillMd);
      if (!checked.parsed) return refuse(checked.refusal);
      const at = now();
      const skill: Skill = { id: next('skl'), owner_id: me.id, ...checked.parsed, version: 1, installed_agent_ids: [], created_at: at, updated_at: at };
      skills.push(skill);
      keepVersion(skill);
      return Promise.resolve(skill);
    },
    /** PUT skillCreate: a new version. */
    updateSkill(skillId: string, skillMd: string) {
      const index = skills.findIndex(skill => skill.id === skillId);
      const found = skills[index];
      if (!found) return Promise.reject(new ApiFailure(404));
      const checked = checkSkill(skillMd, skillId);
      if (!checked.parsed) return refuse(checked.refusal);
      const skill: Skill = { ...found, ...checked.parsed, version: found.version + 1, updated_at: now() };
      skills[index] = skill;
      keepVersion(skill);
      return Promise.resolve(skill);
    },
    deleteSkill(skillId: string) {
      const index = skills.findIndex(skill => skill.id === skillId);
      if (index < 0) return Promise.reject(new ApiFailure(404));
      skills.splice(index, 1);
      versions.delete(skillId);
      return Promise.resolve();
    },
    async skillVersions(skillId: string) {
      if (!skills.some(skill => skill.id === skillId)) throw new ApiFailure(404);
      const items = await Promise.all((versions.get(skillId) ?? []).map(async item => ({
        version: item.version, length: item.body.length, sha256: await sha256(item.body), created_at: item.created_at,
      })));
      return { items: items.reverse() };
    },
    restoreSkill(skillId: string, version: number) {
      const index = skills.findIndex(skill => skill.id === skillId);
      const found = skills[index];
      const old = versions.get(skillId)?.find(item => item.version === version);
      if (!found || !old) return Promise.reject(new ApiFailure(404));
      const skill: Skill = { ...found, name: old.name, description: old.description, body: old.body, version: found.version + 1, updated_at: now() };
      skills[index] = skill;
      keepVersion(skill);
      return Promise.resolve(skill);
    },
    installSkill(skillId: string, agentIds: readonly string[]) {
      const index = skills.findIndex(skill => skill.id === skillId);
      const found = skills[index];
      if (!found || agentIds.some(id => !ownAgentIds.includes(id))) return Promise.reject(new ApiFailure(404));
      const tooLong = agentIds.some(agentId => skills.filter(skill => skill.id !== skillId && skill.installed_agent_ids.includes(agentId))
        .reduce((sum, skill) => sum + skill.body.length, found.body.length) > skillMaxChars);
      if (tooLong) return refuse('combined_too_long');
      const skill = { ...found, installed_agent_ids: [...agentIds], updated_at: now() };
      skills[index] = skill;
      return Promise.resolve(skill);
    },

    schedules: () => Promise.resolve({ items: schedules.filter(visible) }),
    createSchedule(raw: z.input<typeof scheduleCreate>) {
      const parsed = scheduleCreate.safeParse(raw);
      if (!parsed.success) return Promise.reject(new ApiFailure(400));
      if (!ownAgentIds.includes(parsed.data.agent_id)) return Promise.reject(new ApiFailure(404));
      const at = now();
      const schedule: Schedule = {
        id: next('sch'), owner_id: me.id, ...parsed.data, disabled_reason: parsed.data.enabled ? null : 'by_person', completed_at: null,
        next_run_at: nextRun(parsed.data), last_run: null, has_webhook_token: false, created_at: at, updated_at: at,
      };
      schedules.push(schedule);
      return Promise.resolve(schedule);
    },
    updateSchedule(scheduleId: string, raw: z.input<typeof scheduleUpdate>) {
      const parsed = scheduleUpdate.safeParse(raw);
      const hit = findSchedule(scheduleId, false);
      if (!hit) return Promise.reject(new ApiFailure(404));
      if (!parsed.success) return Promise.reject(new ApiFailure(400));
      // Someone else's company schedule: the core tier may only turn it off; an empty change is not turning off.
      const onlyOff = parsed.data.enabled === false
        && Object.entries(parsed.data).every(([key, value]) => value === undefined || key === 'enabled');
      if (hit.found.owner_id !== me.id && !onlyOff) return Promise.reject(new ApiFailure(404));
      // Absent fields keep their value (zod gives them as undefined).
      const patch = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as Partial<Schedule>;
      const merged: Schedule = { ...hit.found, ...patch, updated_at: now() };
      const enabled = merged.enabled;
      return Promise.resolve(saveSchedule(hit.index, {
        ...merged, disabled_reason: enabled ? null : parsed.data.enabled === false ? 'by_person' : merged.disabled_reason ?? 'by_person',
        next_run_at: nextRun(merged),
      }));
    },
    deleteSchedule(scheduleId: string) {
      const hit = findSchedule(scheduleId, false);
      if (!hit) return Promise.reject(new ApiFailure(404));
      if (hit.found.owner_id !== me.id) return Promise.reject(new ApiFailure(403));
      schedules.splice(hit.index, 1);
      return Promise.resolve();
    },
    /** 202 queued, then (FAKE) succeeded on the owner's Bridge a moment later. */
    testRun(scheduleId: string): Promise<ScheduleRun> {
      const hit = findSchedule(scheduleId);
      if (!hit) return Promise.reject(new ApiFailure(404));
      // Like the server: no test run of a schedule 「停止」 paused until its owner turns it back on.
      if (!hit.found.enabled && hit.found.disabled_reason === 'emergency_stop') return Promise.reject(new ApiFailure(409, undefined, 'CONFLICT'));
      const run: ScheduleRun = {
        id: next('run'), schedule_id: scheduleId, task_id: null, test: true, status: 'queued', location: 'owner_bridge', folded: 0, started_at: now(), finished_at: null,
      };
      runs.set(scheduleId, [run, ...runs.get(scheduleId) ?? []]);
      saveSchedule(hit.index, { ...hit.found, last_run: run });
      setTimeout(() => {
        const again = findSchedule(scheduleId);
        const done: ScheduleRun = { ...run, status: 'succeeded', finished_at: now() };
        runs.set(scheduleId, (runs.get(scheduleId) ?? []).map(item => item.id === run.id ? done : item));
        if (again?.found.last_run?.id === run.id) saveSchedule(again.index, { ...again.found, last_run: done });
      }, 300);
      return Promise.resolve(run);
    },
    scheduleRuns: (scheduleId: string) => findSchedule(scheduleId)
      ? Promise.resolve({ items: runs.get(scheduleId) ?? [] }) : Promise.reject(new ApiFailure(404)),
    /** FAKE random token, returned once per call (create or rotate); lists only say has_webhook_token. */
    webhookToken(scheduleId: string) {
      const hit = findSchedule(scheduleId);
      if (!hit) return Promise.reject(new ApiFailure(404));
      if (hit.found.trigger.kind !== 'webhook') return Promise.reject(new ApiFailure(409));
      saveSchedule(hit.index, { ...hit.found, has_webhook_token: true, updated_at: now() });
      const token = 'fake-' + hex(crypto.getRandomValues(new Uint8Array(24)));
      return Promise.resolve({ token, url: `http://127.0.0.1/api/hooks/schedules/${scheduleId}` });
    },

    decisions: (view: 'current' | 'history' = 'current') => Promise.resolve({
      items: decisions.filter(item => view === 'history' || (item.status !== 'superseded' && item.status !== 'withdrawn')).map(masked), next_after: null,
    }),
    decisionDetail(id: string): Promise<DecisionDetail> {
      const found = decisions.find(item => item.id === id);
      if (!found) return Promise.reject(new ApiFailure(404));
      const replaced: DecisionDetail['replaced'] = [];
      for (let older = found.supersedes; older && replaced.length < 50;) {
        replaced.unshift(chainLink(older));
        older = (decisions.find(item => item.id === older) ?? hidden.get(older))?.supersedes ?? null;
      }
      const replacedBy: DecisionDetail['replaced_by'] = [];
      for (let newer = found.superseded_by; newer && replacedBy.length < 50;) {
        replacedBy.push(chainLink(newer));
        newer = (decisions.find(item => item.id === newer) ?? hidden.get(newer))?.superseded_by ?? null;
      }
      return Promise.resolve({ decision: masked(found), replaced, replaced_by: replacedBy });
    },
  };
}
export type MockS5aLists = ReturnType<typeof createMockS5aLists>;
