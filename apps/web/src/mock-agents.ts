import { finalTaskStatuses, hiddenAgentId } from '@brain-ripple/contracts/a2a';
import type { Message } from '@brain-ripple/contracts/chat';
import { levelRaiseAbilities } from '@brain-ripple/contracts/dm';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import { tierCapabilities } from '@brain-ripple/contracts/members';
import type { ActionLevel, DataLevel, UseLevel } from '@brain-ripple/contracts/policy';
import { dmDefaultAction } from '@brain-ripple/contracts/dm';
import { maxFanOut, useAllows as levelAllows } from '@brain-ripple/contracts/policy';
import type { NotificationRecord } from '@brain-ripple/contracts/notifications';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { DmApi } from './agent-thread/dm-api.ts';
import { ApiFailure } from './api.ts';
import { agentCreateProblem, reactionRefused } from './agents-api.ts';
import { createMockA2a } from './mock-a2a.ts';
import { mockFormattedReply } from './mock-formatted-reply.ts';
import { createMockMemory } from './mock-memory.ts';
import { createMockS5a, mockCallDetail } from './mock-s5a.ts';
import type { MockS5a } from './mock-s5a.ts';
import { mockRemoveWork } from './mock-work-removal.ts';
import type {
  Agent, AgentDetail, AgentsApi, AgentTask, AgentTemplate, Approval, Bridge, StaffMessage, TenantRole,
} from './agents-api.ts';
import { agentMentionIds } from './agent-mentions.ts';

const tenant = 'tnt_demo';
let clock = Date.parse('2026-12-04T02:00:00Z');
const now = () => { clock += 1000; return new Date(clock).toISOString(); };
let serial = 0;
const next = (prefix: string) => { serial += 1; return `${prefix}_mock${String(serial).padStart(5, '0')}`; };

// The name is the one the server gives every 幕僚; the Agent list shows another one (agent-name.ts).
export const mockStaff = { id: 'agt_mock_staff', name: '幕僚 Agent' };

export interface MockAgentOptions {
  role?: TenantRole;
  bridgeOnline?: boolean;
  // Milliseconds per scripted step; tests use 0.
  stepMs?: number;
  notices?: boolean;
  // days in a row the fake Agents hit their limit (default 3, so the home card shows).
  streakDays?: number;
}

export function createMockAgents(me: { id: string; name: string }, options: MockAgentOptions = {}): AgentsApi & { s5a: MockS5a; called: (message: Message) => void } {
  const stepMs = options.stepMs ?? 600;
  const stamp = now();
  const agent = (kind: Agent['kind'], name: string, summary: string, extra: Partial<AgentDetail> = {}): AgentDetail => ({
    id: next('agt'), tenant_id: tenant, kind, name, avatar: null, title: null, owner_id: me.id, runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary, skills: [], examples: [] }, home_channel_id: null, status: 'idle', template_id: null,
    created_at: stamp, updated_at: stamp, my_use: 'approve', system_prompt: '（假資料）', grants: null,
    accept_agent_questions: kind === 'personal' ? true : null, ...extra,
  });
  const agents: AgentDetail[] = [
    agent('staff', mockStaff.name, '幫你交辦工作、追蹤進度並回報。', { id: mockStaff.id, avatar: 'av01' }),
    agent('personal', '寫作助理', '幫我起草、改寫與整理文件。', {
      avatar: 'av04', template_id: 'agency-marketing-content-creator',
      capability: { summary: '幫我起草、改寫與整理文件。', skills: ['起草'], examples: ['把這週會議重點整理成三點', '改寫這段說明，讓客戶看得懂'] },
    }),
    agent('personal', '週報助理', '整理週報與會議紀錄（首頁示範）。', { avatar: 'av06' }),
    agent('personal', '研究助理', '幫我整理資料與摘要。', { avatar: 'av07', capability: { summary: '幫我整理資料與摘要。', skills: ['摘要'], examples: [] } }),
    agent('team', '產品經理', '規劃衝刺、排定優先順序、整理驗收清單。', {
      owner_id: 'usr_mock_bob', home_channel_id: 'chn_mock_product', template_id: 'agency-product-sprint-prioritizer', avatar: 'av05',
      capability: { summary: '規劃衝刺、排定優先順序、整理驗收清單。', skills: ['衝刺規劃', '驗收條件'], examples: ['整理 S3 驗收清單'] },
      system_prompt: null,
    }),
    agent('team', '程式審查員', '審查程式變更的正確性與安全性。', {
      owner_id: 'usr_mock_bob', home_channel_id: 'chn_mock_eng', template_id: 'agency-engineering-code-reviewer', avatar: 'av08', my_use: 'ask', runtime: 'cloud',
      model: { engine: 'mock', model: '' }, system_prompt: null,
    }),
  ];
  const templates: AgentTemplate[] = [{
    id: 'fake-template', name: '範本（假資料）', suggested_runtime: 'bridge',
    capability: { summary: '假資料範本，接上 API 後改用 packages/agent-templates。', skills: [], examples: [] },
    system_prompt: '只做被交辦的事。', source: { repo: 'fake', path: 'fake.md', license: 'MIT', commit: '0000000' },
  }, ...[
    ['agency-product-sprint-prioritizer', '產品經理'], ['agency-engineering-code-reviewer', '程式審查員'],
    ['agency-marketing-content-creator', '內容與社群行銷'],
  ].map(([id = '', name = '']): AgentTemplate => ({
    id, name, suggested_runtime: 'bridge', capability: { summary: `${name}（假資料範本）。`, skills: [], examples: [] },
    system_prompt: '只做被交辦的事。', source: { repo: 'fake', path: 'fake.md', license: 'MIT', commit: '0000000' },
  }))];
  const staff: StaffMessage[] = [{
    id: next('stm'), owner_id: me.id, role: 'staff', task_id: null, approval_id: null, created_at: stamp,
    body: '我是你的幕僚（假資料）。用 @ 提及 Agent，我會幫你交辦並回報結果。',
  }];
  const notifications: NotificationRecord[] = [];
  if (options.notices) {
    const ref = (id: string, kind: NotificationRecord['kind'], category: NotificationRecord['category'], objectType: NotificationRecord['object_type'], objectId: string) => {
      const row: NotificationRecord = { id, kind, category, object_type: objectType, object_id: objectId, created_at: now() };
      notifications.unshift(row);
      return row;
    };
    const message = (extra: Partial<StaffMessage>): StaffMessage => ({
      id: next('stm'), owner_id: me.id, role: 'staff', task_id: null, approval_id: null, created_at: now(), body: '（通知）', ...extra,
    });
    const notice = (row: NotificationRecord) => message({ notification_id: row.id, notification: row });
    staff.push(
      notice(ref('ntf_demo_card', 'dispatch.submitted', 'needs_person', 'dispatch_card', 'dsp_demo_16')),
      notice(ref('ntf_demo_stuck', 'task.stuck_twice', 'stuck_twice', 'task', 'tsk_demo_stuck')),
      message({ notification_id: 'ntf_demo_gone', notification: null }),
      notice(ref('ntf_demo_done', 'task.taken_over', 'done', 'task', 'tsk_demo_done')),
    );
    ref('ntf_demo_d1', 'dispatch.transfer_decided', 'info', 'dispatch_card', 'dsp_demo_8');
    ref('ntf_demo_d2', 'dispatch.overdue_origin', 'info', 'dispatch_card', 'dsp_demo_13');
    ref('ntf_demo_d3', 'dispatch.overdue_origin', 'info', 'dispatch_card', 'dsp_demo_16');
    staff.push(message({
      body: '（每日摘要）',
      digest: { counts: [{ kind: 'dispatch.transfer_decided', count: 1 }, { kind: 'dispatch.overdue_origin', count: 2 }], more: 2 },
    }));
  }
  const tasks: AgentTask[] = [];
  const approvals: Approval[] = [];
  const bridges: Bridge[] = [{
    id: 'brg_mock_mac', owner_id: me.id, device_name: '我的 MacBook（假資料）', online: options.bridgeOnline ?? true,
    accounts: [{ engine: 'claude', account: 'personal', models: ['claude-sonnet-5-5'] }],
    last_seen_at: stamp, created_at: stamp, revoked_at: null,
  }];
  const listeners = new Set<(event: ServerEvent) => void>();
  const s5a = createMockS5a(me, {
    ...(options.stepMs !== undefined && { stepMs: options.stepMs }),
    agents: agents.filter(item => item.kind !== 'staff').map(item => ({
      id: item.id, name: item.name, my_use: item.my_use, max_data_level: item.my_use === 'ask' ? 'internal' : 'confidential',
    })),
  });
  const raises: LevelRaise[] = [];
  const raiseListeners = new Set<(event: ServerEvent) => void>();
  const raiseEmit = (event: ServerEvent) => { for (const listener of raiseListeners) listener(event); };
  const dm: DmApi = {
    limits: agentId => s5a.limits(agentId),
    thread: agentId => s5a.thread(agentId),
    pastAgents: () => s5a.pastAgents(),
    send: (agentId, input) => s5a.send(agentId, input),
    skills: agentId => s5a.skills(agentId),
    upload: async (agentId, file, dataLevel) => s5a.upload(agentId, { name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) }, dataLevel),
    events: (taskId, after) => s5a.events(taskId, after),
    levelRaises: async () => [...raises, ...(await s5a.levelRaises()).items],
    decideLevelRaise: (raiseId, decision) => {
      const index = raises.findIndex(raise => raise.id === raiseId);
      const found = raises[index];
      if (!found) return s5a.decideLevelRaise(raiseId, decision);
      if (found.status !== 'pending') return Promise.reject(new ApiFailure(409));
      const raise: LevelRaise = { ...found, status: decision === 'approve' ? 'approved' : 'rejected', decided_at: now() };
      raises[index] = raise;
      raiseEmit({ type: 'task.level_raise_decided', task_id: raise.task_id, level_raise: raise });
      const target = agents.find(item => item.id === raise.agent_id);
      if (target) later(raise.task_id, 1, () => { finish(raise.task_id, target); });
      return Promise.resolve(raise);
    },
    decideApproval: (approvalId, decision) => s5a.decideApproval(approvalId, decision),
    listen: listener => {
      raiseListeners.add(listener);
      const stop = s5a.listen(listener);
      return () => { raiseListeners.delete(listener); stop(); };
    },
  };
  const timers = new Map<string, ReturnType<typeof setTimeout>[]>();
  const emit = (event: ServerEvent) => { for (const listener of listeners) listener(event); };
  const later = (taskId: string, steps: number, run: () => void) => {
    const handle = setTimeout(run, stepMs * steps);
    timers.set(taskId, [...(timers.get(taskId) ?? []), handle]);
  };

  function say(body: string, taskId: string | null = null, approvalId: string | null = null,
    requestId = tasks.find(task => task.id === taskId)?.request_id, isSummary = false) {
    const message: StaffMessage = {
      id: next('stm'), owner_id: me.id, role: 'staff', body, task_id: taskId, approval_id: approvalId, created_at: now(), ...(requestId && { request_id: requestId }),
      is_summary: isSummary,
    };
    staff.push(message);
    emit({ type: 'staff_message.created', message });
  }
  function update(taskId: string, patch: Partial<AgentTask>) {
    const index = tasks.findIndex(task => task.id === taskId);
    const current = tasks[index];
    if (!current || finalTaskStatuses.includes(current.status)) return undefined;
    const task = { ...current, ...patch, updated_at: now() };
    tasks[index] = task;
    emit({ type: 'task.updated', task });
    if (finalTaskStatuses.includes(task.status)) {
      for (const handle of timers.get(taskId) ?? []) clearTimeout(handle);
      const batch = tasks.filter(item => item.request_id === task.request_id);
      if (batch.length > 1 && batch.every(item => finalTaskStatuses.includes(item.status))) {
        // Same shape as the API's summary (orchestration.ts summarizeRequest), one line per task.
        const complete = batch.filter(item => item.status === 'succeeded').length;
        const words: Partial<Record<AgentTask['status'], string>> = { succeeded: '完成', failed: '失敗', cancelled: '已取消', stopped: '已停止' };
        const lines = batch.map(item => {
          const name = agents.find(entry => entry.id === item.agent_id)?.name ?? 'Agent';
          const detail = item.status === 'succeeded' ? item.summary ?? '' : item.error_message ?? '';
          return `- @[${name}](${item.agent_id})：${words[item.status] ?? item.status}${detail ? '。' + detail : ''}`;
        });
        say(`這次交辦的 ${String(batch.length)} 項工作都結束了（完成 ${String(complete)} 項）：\n${lines.join('\n')}`,
          null, null, task.request_id, true);
      }
    }
    return task;
  }
  function finish(taskId: string, target: AgentDetail) {
    const done = update(taskId, {
      status: 'succeeded', summary: '已完成（假資料）', result: `${target.name} 的結果（假資料）。`,
      executor: { runtime: target.runtime, bridge_id: target.runtime === 'bridge' ? 'brg_mock_mac' : null,
        engine: target.model.engine, account: target.runtime === 'bridge' ? 'personal' : 'company',
        model_used: target.runtime === 'bridge' ? 'claude-sonnet-5-5' : 'mock-1' },
    });
    if (done) say(`${target.name} 完成了：${done.result ?? ''}`, taskId);
  }

  /** FAKE: the work of five Agents called in one channel message, each in another state; two are ones the asker may not see. */
  function called(message: Message) {
    const requestId = next('req');
    const named = (name: string) => agents.find(item => item.name === name)?.id ?? hiddenAgentId;
    const each: Pick<AgentTask, 'agent_id' | 'hidden' | 'status' | 'taken_over_by'>[] = [
      { agent_id: named('寫作助理'), status: 'running' },
      { agent_id: named('研究助理'), status: 'waiting_quota' },
      { agent_id: hiddenAgentId, hidden: true, status: 'queued' },
      { agent_id: hiddenAgentId, hidden: true, status: 'awaiting_approval' },
      { agent_id: named('產品經理'), status: 'cancelled', taken_over_by: 'usr_mock_bob' },
    ];
    for (const state of each) {
      const stampNow = now();
      const task: AgentTask = {
        id: next('tsk'), tenant_id: tenant, request_id: requestId, summary: null, result: null,
        error_kind: null, error_message: null, run_record_id: null, created_at: stampNow, updated_at: stampNow,
        executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
        handoff: {
          version: 1, id: next('hnd'), tenant_id: tenant, origin_user_id: me.id, hop: 1, to_agent_id: state.agent_id,
          chain: [{ kind: 'user', id: me.id }, { kind: 'agent', id: state.agent_id }],
          entry: { kind: 'channel', channel_id: message.channel_id, topic: message.topic, message_id: message.id },
          action_level: 'A1', data_level: 'internal', parent_task_id: null, request_id: requestId, created_at: stampNow,
          task: { title: message.body, instructions: message.body, expected_output: '' },
          context: { message_ids: [message.id], source_ids: [] },
        },
        ...state,
      };
      tasks.push(task);
      emit({ type: 'task.updated', task });
    }
  }

  return {
    called,
    me: () => {
      const core = tierCapabilities.core;
      return Promise.resolve({ tenant_role: options.role ?? 'admin', tier: 'core' as const, permissions: {
        create_channel: core.create_channel, manage_team_agents: core.manage_team_agents, manage_tiers: core.manage_tiers,
        approve_high_risk: core.approve_high_risk, invite: [...core.may_invite], claim_work: true,
      } });
    },
    agents: () => Promise.resolve(agents.map(item => {
      const listed: Partial<AgentDetail> = { ...item };
      delete listed.system_prompt;
      delete listed.grants;
      delete listed.accept_agent_questions;
      return listed as Agent;
    })),
    agent: agentId => {
      const found = agents.find(item => item.id === agentId);
      return found ? Promise.resolve(found) : Promise.reject(new ApiFailure(404));
    },
    createAgent: input => {
      const refused = agentCreateProblem(input);
      if (refused) return Promise.reject(refused);
      const created = agent(input.kind, input.name, input.capability.summary, {
        runtime: input.runtime, model: input.model, home_channel_id: input.home_channel_id ?? null,
        capability: { summary: input.capability.summary, skills: input.capability.skills ?? [], examples: input.capability.examples ?? [] },
        template_id: input.template_id ?? null, system_prompt: input.system_prompt, avatar: input.avatar ?? null,
        title: input.title === undefined ? templates.find(item => item.id === input.template_id)?.name ?? null : input.title,
      });
      agents.push(created);
      return Promise.resolve(created);
    },
    a2a: createMockA2a(agents, me.id, options.streakDays === undefined ? {} : { streakDays: options.streakDays }),
    updateAvatar: (agentId, avatar) => {
      const found = agents.find(item => item.id === agentId);
      if (!found) return Promise.reject(new ApiFailure(404));
      found.avatar = avatar;
      return Promise.resolve(found);
    },
    updateTitle: (agentId, title) => {
      const found = agents.find(item => item.id === agentId);
      if (!found) return Promise.reject(new ApiFailure(404));
      found.title = title;
      return Promise.resolve(found);
    },
    templates: () => Promise.resolve(templates),
    groups: () => Promise.resolve([]),
    staffMessages: () => Promise.resolve({ items: [...staff], has_more: false }),
    notifications: after => {
      // A page of 5, so the preview shows 「載入更多」 (the server's page is 50).
      const start = after === undefined ? 0 : notifications.findIndex(row => row.id === after) + 1;
      const items = notifications.slice(start, start + 5);
      return Promise.resolve({ items, next_after: start + 5 < notifications.length ? items.at(-1)?.id ?? null : null });
    },
    staffRequest: input => {
      const actionFor = (use: UseLevel): ActionLevel => input.action_level ?? dmDefaultAction(use);
      const data: DataLevel = input.data_level ?? 'internal';
      const requestId = next('req');
      const message: StaffMessage = {
        id: next('stm'), owner_id: me.id, role: 'user', body: input.body, task_id: null, approval_id: null, created_at: now(), request_id: requestId,
      };
      staff.push(message);
      const mentioned = agentMentionIds(input.body).filter(id => id !== agents[0]?.id);
      if (!mentioned.length) {
        // The 幕僚's own answer comes one step later, as from the fake engine (see `later`).
        const reply = input.body.includes('[排版]') ? mockFormattedReply : '收到。（假資料：幕僚用假引擎自己回答，A0）';
        setTimeout(() => { say(reply, null, null, requestId); }, stepMs);
        return Promise.resolve({ message, task: null, tasks: [] });
      }
      const created: AgentTask[] = [];
      let hidden = 0;
      for (const id of mentioned.slice(0, maxFanOut)) {
        const target = agents.find(item => item.id === id);
        if (!target) {
          hidden++;
          continue;
        }
        const action = actionFor(target.my_use);
        if (!levelAllows(target.my_use, action)) {
          say(`無法交辦：你在這個 Agent 的權限等級為 ${target.my_use}，這項工作需要 ${action}。`, null, null, requestId);
          continue;
        }
        const stampNow = now();
        const task: AgentTask = {
          id: next('tsk'), tenant_id: tenant, request_id: requestId, agent_id: target.id, status: 'queued', summary: null, result: null,
          error_kind: null, error_message: null, run_record_id: null, created_at: stampNow, updated_at: stampNow,
          executor: { runtime: target.runtime, bridge_id: null, engine: null, account: null, model_used: null },
          handoff: {
            version: 1, id: next('hnd'), tenant_id: tenant, origin_user_id: me.id, hop: 2, to_agent_id: target.id,
            chain: [{ kind: 'user', id: me.id }, { kind: 'agent', id: agents[0]?.id ?? target.id }, { kind: 'agent', id: target.id }],
            action_level: action, data_level: data, parent_task_id: null, request_id: requestId, created_at: stampNow,
            task: { title: input.body.replace(/@\[([^\]]*)\]\([a-z]+_[A-Za-z0-9_-]+\)/g, '@$1').slice(0, 200), instructions: input.body, expected_output: '' },
            context: { ...input.context, message_ids: input.context?.message_ids ?? [], source_ids: input.context?.source_ids ?? [] },
          },
        };
        tasks.push(task);
        emit({ type: 'task.updated', task });
        say(`已交給「${target.name}」。`, task.id);
        const bridge = bridges.find(item => !item.revoked_at);
        later(task.id, 1, () => {
          if (target.runtime === 'bridge' && !bridge?.online) {
            update(task.id, { status: 'waiting_bridge' });
            say('等待中：你的 Brain Bridge 離線，上線後會自動執行。', task.id);
            return;
          }
          const started = Date.now();
          const slow = input.body.includes('[慢]');
          update(task.id, { status: 'running', started_at: new Date(started - (slow ? 12 * 60_000 : 0)).toISOString(),
            last_step_at: slow ? new Date(started - 3 * 60_000).toISOString() : null,
            ...(slow && { progress: '整理資料（假資料）' }) });
          if (input.body.includes('[排版暫停]')) {
            // A bridge can return a saved draft while the task is on hold.
            later(task.id, 1, () => {
              update(task.id, { status: 'on_hold', summary: '已保留草稿（假資料）', result: mockFormattedReply });
            });
            return;
          }
          if (input.body.includes('[A3]')) {
            const approval: Approval = {
              id: next('apr'), tenant_id: tenant, task_id: task.id, agent_id: target.id, origin_user_id: me.id,
              action: '對外寄出郵件（假資料）', detail: '寄給客戶 example@example.test，內容是驗收清單摘要。',
              status: 'pending', decided_by: null, decided_at: null, created_at: now(),
              expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
            };
            approvals.push(approval);
            later(task.id, 1, () => {
              update(task.id, { status: 'awaiting_approval' });
              emit({ type: 'approval.requested', approval });
              say(`「${target.name}」要做 A3 動作，需要你核准。`, task.id, approval.id);
            });
            return;
          }
          if (input.body.includes('[MCP細節]')) {
            const approval: Approval = {
              id: next('apr'), tenant_id: tenant, task_id: task.id, agent_id: target.id, origin_user_id: me.id,
              action: 'mcp.mock.search', detail: mockCallDetail,
              status: 'pending', decided_by: null, decided_at: null, created_at: now(),
              expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
            };
            approvals.push(approval);
            later(task.id, 1, () => {
              update(task.id, { status: 'awaiting_approval' });
              emit({ type: 'approval.requested', approval });
              say(`「${target.name}」要用外接工具，需要你核准。`, task.id, approval.id);
            });
            return;
          }
          if (input.body.includes('[放寬]')) {
            const raise: LevelRaise = {
              id: next('lvr'), task_id: task.id, agent_id: target.id, origin_user_id: me.id, from_level: action, to_level: 'A2',
              abilities: [...levelRaiseAbilities.A2 ?? []], reason: '我需要把結果發到 #產品 頻道（假資料，Agent 的說法）。',
              status: 'pending', decided_at: null, created_at: now(),
            };
            raises.push(raise);
            later(task.id, 1, () => { raiseEmit({ type: 'task.level_raise_requested', task_id: task.id, level_raise: raise }); });
            return;
          }
          if (input.body.includes('[失敗]')) {
            later(task.id, 1, () => { update(task.id, { status: 'failed', error_kind: 'other', error_message: '假引擎失敗（假資料）。' }); });
            return;
          }
          if (!slow) later(task.id, 2, () => { finish(task.id, target); });
        });
        created.push(task);
      }
      if (hidden) say(`有 ${String(hidden)} 個 Agent 找不到或你沒有使用權限，沒有分派。`, null, null, requestId);
      if (mentioned.length > maxFanOut) say(`一次最多交給 ${String(maxFanOut)} 個 Agent（fanout_limit）。`, null, null, requestId);
      return Promise.resolve({ message, task: created[0] ?? null, tasks: created });
    },
    tasks: () => Promise.resolve(tasks.filter(task => !finalTaskStatuses.includes(task.status)).reverse()),
    recentTasks: () => Promise.resolve([...tasks].reverse()),
    agentTasks: (agentId, state) => Promise.resolve(tasks.filter(task => task.agent_id === agentId
      && finalTaskStatuses.includes(task.status) === (state === 'final')).reverse()),
    requestTasks: requestId => Promise.resolve(tasks.filter(task => task.request_id === requestId).reverse()),
    task: taskId => {
      const found = tasks.find(task => task.id === taskId);
      return found ? Promise.resolve(found) : s5a.task(taskId);
    },
    removeWork: (target, id, reason) => {
      if (target === 'attachment' || !tasks.some(task => task.id === id)) return s5a.removeWork(target, id, reason);
      return mockRemoveWork({
        me: me.id, task: taskId => tasks.find(task => task.id === taskId),
        putTask: task => { tasks.splice(tasks.findIndex(item => item.id === task.id), 1, task); },
        threads: () => [staff], files: new Map(), emit,
      })(target, id, reason);
    },
    cancelTask: taskId => {
      if (!tasks.some(task => task.id === taskId)) return s5a.stop(taskId);
      const task = update(taskId, { status: 'cancelled' });
      return task ? Promise.resolve(task) : Promise.reject(new ApiFailure(409));
    },
    approvals: () => Promise.resolve(approvals.filter(item => item.status === 'pending')),
    decide: (approvalId, decision, via) => {
      const index = approvals.findIndex(item => item.id === approvalId);
      if (index < 0) return s5a.decideApproval(approvalId, decision, via);
      if (via === 'reaction') return Promise.reject(new ApiFailure(400, { 400: reactionRefused }));
      const found = approvals[index];
      if (found?.status !== 'pending') return Promise.reject(new ApiFailure(409));
      if (decision === 'keep_draft') {
        const kept: Approval = { ...found, status: 'kept', decided_by: me.id, decided_at: now() };
        approvals[index] = kept;
        emit({ type: 'approval.decided', approval: kept });
        update(found.task_id, { status: 'on_hold', progress: '保留草稿，等你再送核准' });
        return Promise.resolve(kept);
      }
      const approval: Approval = { ...found, status: decision === 'approve' ? 'approved' : 'rejected', decided_by: me.id, decided_at: now() };
      approvals[index] = approval;
      emit({ type: 'approval.decided', approval });
      const target = agents.find(item => item.id === approval.agent_id);
      if (decision === 'reject') {
        update(approval.task_id, { status: 'cancelled', error_kind: 'rejected' });
        say('你拒絕了，工作已取消。', approval.task_id);
      } else if (target) {
        update(approval.task_id, { status: 'running' });
        later(approval.task_id, 1, () => { finish(approval.task_id, target); });
      }
      return Promise.resolve(approval);
    },
    stop: () => {
      if (options.role === 'member') return Promise.reject(new ApiFailure(403));
      const stopped = tasks.filter(task => !finalTaskStatuses.includes(task.status)).map(task => task.id);
      for (const taskId of stopped) update(taskId, { status: 'stopped', error_kind: 'other', error_message: '緊急停止' });
      for (const [index, approval] of approvals.entries()) {
        if (approval.status !== 'pending') continue;
        approvals[index] = { ...approval, status: 'stopped' };
        emit({ type: 'approval.decided', approval: { ...approval, status: 'stopped' } });
      }
      return Promise.resolve({ stopped_task_ids: stopped, deadline_at: new Date(Date.now() + 10000).toISOString(), complete: true });
    },
    stopCount: () => options.role === 'member' ? Promise.reject(new ApiFailure(403))
      : Promise.resolve(tasks.filter(task => !finalTaskStatuses.includes(task.status)).length),
    // Like GET /api/bridges: revoked Bridges stay in the list (the settings page shows them as 已撤銷).
    bridges: () => Promise.resolve([...bridges]),
    pairBridge: deviceName => {
      const stampNow = now();
      const bridge: Bridge = { id: next('brg'), owner_id: me.id, device_name: deviceName, accounts: [], online: false,
        last_seen_at: null, created_at: stampNow, revoked_at: null };
      bridges.push(bridge);
      // FAKE token for the preview only; the real one comes from the server once.
      return Promise.resolve({ bridge, token: 'fake-token-' + 'x'.repeat(32) });
    },
    revokeBridge: bridgeId => {
      const index = bridges.findIndex(item => item.id === bridgeId);
      const found = bridges[index];
      if (found) bridges[index] = { ...found, revoked_at: now(), online: false };
      return Promise.resolve();
    },
    listen: listener => {
      listeners.add(listener);
      const off = s5a.listen(listener);
      return () => { listeners.delete(listener); off(); };
    },
    dm,
    // FAKE: the owner reads up to 機密 here.
    memory: createMockMemory(me, agentId => agents.find(item => item.id === agentId), { maxDataLevel: 'confidential', ...(options.stepMs === 0 && { slowMs: 0 }) }),
    s5a,
  };
}
