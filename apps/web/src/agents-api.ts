import type { AgentA2aApi } from './agent-a2a-settings.tsx';
import {
  agentCreate, agentDetail, agentList, agentRecord, agentTemplateList, agentUpdate, groupList,
} from '@brain-ripple/contracts/agents';
import type { Agent, AgentAvatar, AgentTemplate, FallbackModel, ReasoningEffort } from '@brain-ripple/contracts/agents';
import {
  agentApiPaths, agentLimitsMe, agentPauseCreate, agentPauseCreated, approvalDecision, approvalList, approvalRecord,
  staffMessageListQuery, staffMessagePage, staffRequest, staffRequestResult, stopCount, stopRequest, stopResult, taskList,
  taskListQuery, taskRecord, taskTimeline,
} from '@brain-ripple/contracts/a2a';
import type { AgentTask, Approval, StaffMessage, TaskTimeline } from '@brain-ripple/contracts/a2a';
import { meView } from '@brain-ripple/contracts/auth';
import type { Me } from '@brain-ripple/contracts/auth';
import { bridgeList, bridgePair, bridgePairAsk, bridgePairAsked, bridgePairResult, bridgePairState, bridgePaths } from '@brain-ripple/contracts/bridge';
import { notificationPage } from '@brain-ripple/contracts/notifications';
import type { NotificationPage } from '@brain-ripple/contracts/notifications';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { z } from 'zod';

import type { DmApi } from './agent-thread/dm-api.ts';
import type { MemoryApi } from './agent-thread/memory-api.ts';
import { ApiFailure, approveRefusals, request } from './api.ts';
import type { SignedScope } from './human-press.ts';
import { httpRemoveWork } from './work-removal-api.ts';
import type { RemoveWork } from './work-removal-api.ts';
import { tierName } from './tier-names.ts';

export type AgentDetail = z.infer<typeof agentDetail>;
export type AgentCreateInput = z.input<typeof agentCreate>;
export type StaffRequestInput = z.input<typeof staffRequest>;
export type AgentGroup = z.infer<typeof groupList>['items'][number];
export type Bridge = z.infer<typeof bridgeList>['items'][number];
export type BridgePairResult = z.infer<typeof bridgePairResult>;
export type BridgePairAsked = z.infer<typeof bridgePairAsked>;
export type BridgePairConfirmation = z.infer<typeof bridgePair>['confirmation'];
export type StopResult = z.infer<typeof stopResult>;
/** Shown instead of a plain success when the answer to a stop says `complete: false`. */
export const stopIncompleteText = '停止沒有全部完成，請再按一次';
export type TenantRole = Me['tenant_role'];
export type { Agent, AgentTask, AgentTemplate, Approval, StaffMessage };

export interface AgentsApi {
  me(): Promise<Pick<Me, 'tenant_role'> & Partial<Pick<Me, 'tier' | 'permissions'>>>;
  agents(): Promise<Agent[]>;
  agent(id: string): Promise<AgentDetail>;
  createAgent(input: AgentCreateInput): Promise<Agent>;
  updateModelSettings?(id: string, patch: { reasoning_effort: ReasoningEffort | null; fallback_models: FallbackModel[] }): Promise<AgentDetail>;
  updateAvatar?(id: string, avatar: AgentAvatar): Promise<AgentDetail>;
  updateTitle?(id: string, title: string | null): Promise<AgentDetail>;
  templates(): Promise<AgentTemplate[]>;
  groups(): Promise<AgentGroup[]>;
  staffMessages(before?: string, agentId?: string): Promise<{ items: StaffMessage[]; has_more: boolean }>;
  staffRequest(input: StaffRequestInput, agentId?: string): Promise<z.infer<typeof staffRequestResult>>;
  notifications?(after?: string): Promise<NotificationPage>;
  tasks(): Promise<AgentTask[]>;
  recentTasks?(): Promise<AgentTask[]>;
  requestTasks(requestId: string): Promise<AgentTask[]>;
  task(id: string): Promise<AgentTask>;
  cancelTask(id: string): Promise<AgentTask>;
  removeWork?: RemoveWork;
  taskTimeline?(id: string): Promise<TaskTimeline>;
  approvals(): Promise<Approval[]>;
  decide(id: string, decision: 'approve' | 'reject' | 'keep_draft', via?: 'button' | 'reaction', proof?: string, scope?: SignedScope): Promise<Approval>;
  stop(scope: 'mine' | 'tenant'): Promise<StopResult>;
  /** How many tasks `stop('tenant')` would stop now. Core tier only. */
  stopCount(): Promise<number>;
  bridges(): Promise<Bridge[]>;
  /** Asks to pair; nothing pairs until the person confirms at start_path in a browser. */
  askPairing(deviceName: string, desktopKey?: string): Promise<BridgePairAsked>;
  pairingState(id: string): Promise<'waiting' | 'confirmed' | 'gone'>;
  pairBridge(deviceName: string, desktopKey: string | undefined, confirmation: BridgePairConfirmation): Promise<BridgePairResult>;
  /** 「知道了」 on the notice of a new pairing. */
  seenBridge(id: string): Promise<void>;
  revokeBridge(id: string): Promise<void>;
  // Only the fake API pushes its own events; the real ones arrive on the chat WebSocket.
  listen?(onEvent: (event: ServerEvent) => void): () => void;
  dm?: DmApi;
  /** 接受別人 Agent 的提問, 暫停我所有 Agent and today's usage. Optional for older test doubles. */
  a2a?: AgentA2aApi;
  /** The calls for an Agent's 記憶: the mock workspace brings its own (mock-memory.ts), otherwise the real routes are used. */
  memory?: MemoryApi;
}

export function checkAgentCreate(input: AgentCreateInput) {
  const parsed = agentCreate.safeParse(input);
  if (parsed.success) return parsed.data;
  throw agentCreateRefusal(parsed.error);
}

/** The ApiFailure for fields the contract refuses, or null when it takes them (the fake API rejects with it). */
export function agentCreateProblem(input: AgentCreateInput): ApiFailure | null {
  const parsed = agentCreate.safeParse(input);
  return parsed.success ? null : agentCreateRefusal(parsed.error);
}

function agentCreateRefusal(error: z.ZodError) {
  const reason = error.issues.find(issue => issue.path[0] === 'name' && (issue.code === 'invalid_format' || issue.code === 'custom'));
  return new ApiFailure(400, reason && { 400: reason.message });
}

export const reactionRefused = 'A3 對外動作要按「核准這一次」，表情不算核准。';

const messages = {
  403: '你沒有執行這項操作的權限。',
  404: '找不到這個 Agent 或工作，或你沒有權限。',
  409: '這一筆剛被變更，已重新載入。',
  429: '發太快了，請稍等幾秒。',
};
const send = (path: string, body?: object, method?: string) => request(path, body, method, messages);
const id = (value: string) => encodeURIComponent(value);

export const httpAgentsApi: AgentsApi = {
  async me() { return meView.parse(await send(agentApiPaths.me)); },
  async agents() { return agentList.parse(await send('/api/agents')).items; },
  async agent(agentId) { return agentDetail.parse(await send(`/api/agents/${id(agentId)}`)); },
  async createAgent(input) {
    return agentRecord.parse(await request('/api/agents', checkAgentCreate(input), 'POST', {
      ...messages, 403: `只有${tierName('core')}可以建立公司 Agent。`, 409: '已經有同名的 Agent，請換一個名稱。',
    }));
  },
  async updateModelSettings(agentId, patch) {
    return agentDetail.parse(await request(`/api/agents/${id(agentId)}`, agentUpdate.parse(patch), 'PATCH', {
      ...messages, 400: '備用模型不能和主模型一樣，兩個備用也不能一樣。', 403: `只有這個 Agent 的建立者（公司 Agent 是${tierName('core')}）可以修改。`,
    }));
  },
  async updateAvatar(agentId, avatar) {
    return agentDetail.parse(await request(`/api/agents/${id(agentId)}`, agentUpdate.parse({ avatar }), 'PATCH', {
      ...messages, 403: `只有這個 Agent 的建立者（公司 Agent 是${tierName('core')}）可以修改。`,
    }));
  },
  async updateTitle(agentId, title) {
    return agentDetail.parse(await request(`/api/agents/${id(agentId)}`, agentUpdate.parse({ title }), 'PATCH', {
      ...messages, 400: '職稱最多 40 個字，不能有「[」「]」或換行。', 403: `只有這個 Agent 的建立者（公司 Agent 是${tierName('core')}）可以修改。`,
    }));
  },
  a2a: {
    async limits() { return agentLimitsMe.parse(await send(agentApiPaths.agentLimitsMe)); },
    async setAccept(agentId, accept) {
      return agentDetail.parse(await send(`/api/agents/${id(agentId)}`, agentUpdate.parse({ accept_agent_questions: accept }), 'PATCH'));
    },
    async pauseAll() {
      agentPauseCreated.parse(await send(agentApiPaths.agentPauses, agentPauseCreate.parse({ scope: 'owner' })));
    },
    async resume(pauseId) { await send(agentApiPaths.agentPause(id(pauseId)), undefined, 'DELETE'); },
  },
  async templates() { return agentTemplateList.parse(await send('/api/agent-templates')).items; },
  async groups() { return groupList.parse(await send(agentApiPaths.groups)).items; },
  async staffMessages(before, agentId) {
    const query = staffMessageListQuery.parse({ limit: 50, ...(before && { before }) });
    const search = new URLSearchParams({ limit: String(query.limit), ...(query.before && { before: query.before }) });
    return staffMessagePage.parse(await send(`${agentId ? agentApiPaths.agentDm(id(agentId)) : agentApiPaths.staffMessages}?${search.toString()}`));
  },
  async notifications(after) {
    return notificationPage.parse(await send('/api/notifications' + (after ? '?' + new URLSearchParams({ after }).toString() : '')));
  },
  async staffRequest(input, agentId) {
    return staffRequestResult.parse(await send(agentId ? agentApiPaths.agentDm(id(agentId)) : agentApiPaths.staffRequests, staffRequest.parse(input)));
  },
  // Home lists only my open tasks; state=open keeps old finished ones from pushing them out of the limit.
  async tasks() {
    const query = taskListQuery.parse({ state: 'open', limit: 100 });
    const search = new URLSearchParams({ state: query.state ?? 'open', limit: String(query.limit) });
    return taskList.parse(await send(`${agentApiPaths.tasks}?${search.toString()}`)).items;
  },
  async recentTasks() {
    const query = taskListQuery.parse({ limit: 100 });
    return taskList.parse(await send(`${agentApiPaths.tasks}?${new URLSearchParams({ limit: String(query.limit) }).toString()}`)).items;
  },
  async requestTasks(requestId) {
    const query = taskListQuery.parse({ request_id: requestId, limit: 100 });
    const search = new URLSearchParams({ request_id: query.request_id ?? requestId, limit: String(query.limit) });
    return taskList.parse(await send(`${agentApiPaths.tasks}?${search.toString()}`)).items;
  },
  async task(taskId) { return taskRecord.parse(await send(agentApiPaths.task(id(taskId)))); },
  async cancelTask(taskId) {
    return taskRecord.parse(await request(agentApiPaths.cancelTask(id(taskId)), undefined, 'POST', {
      ...messages, 409: '這個工作已經結束，無法取消。',
    }));
  },
  removeWork: httpRemoveWork,
  async taskTimeline(taskId) { return taskTimeline.parse(await send(agentApiPaths.taskTimeline(id(taskId)))); },
  async approvals() { return approvalList.parse(await send(`${agentApiPaths.approvals}?status=pending`)).items; },
  async decide(approvalId, decision, via = 'button', proof, scope) {
    return approvalRecord.parse(await request(agentApiPaths.decideApproval(id(approvalId)), approvalDecision.parse({ decision, via, scope, desktop_proof: proof }),
      'POST', {
        ...messages, 404: '找不到這張核准卡，或你不能決定它。', 409: '這張核准卡已經處理過或過期了。',
        ...(via === 'reaction' && { 400: reactionRefused }),
      }, approveRefusals));
  },
  async stop(scope) { return stopResult.parse(await send(agentApiPaths.stop, stopRequest.parse({ scope }))); },
  async stopCount() { return stopCount.parse(await send(agentApiPaths.stopCount)).count; },
  async bridges() { return bridgeList.parse(await send(bridgePaths.pair)).items; },
  async askPairing(deviceName, desktopKey) {
    return bridgePairAsked.parse(await send(bridgePaths.confirmations, bridgePairAsk.parse({ device_name: deviceName, desktop_key: desktopKey })));
  },
  async pairingState(pairId) { return bridgePairState.parse(await send(bridgePaths.confirmation(id(pairId)))).state; },
  async pairBridge(deviceName, desktopKey, confirmation) {
    return bridgePairResult.parse(await send(bridgePaths.pair,
      bridgePair.parse({ device_name: deviceName, desktop_key: desktopKey, confirmation })));
  },
  async seenBridge(bridgeId) { await send(bridgePaths.seen(id(bridgeId)), {}); },
  async revokeBridge(bridgeId) { await send(`${bridgePaths.pair}/${id(bridgeId)}`, undefined, 'DELETE'); },
};
