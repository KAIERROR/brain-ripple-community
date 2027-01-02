import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { AgentTask } from '@brain-ripple/contracts/a2a';

import { ApiFailure } from './api.ts';
import type { AgentsApi } from './agents-api.ts';
import { createMockAgents } from './mock-agents.ts';
import { createMockGraph } from './mock-graph.ts';
import { createMockS5aLists } from './mock-s5a.ts';
import type { S5aApi } from './s5a-api.ts';

export const homeSeeds = ['[決定] 週報要用哪個版本？', '[A3] 寄出本週進度給客戶', '[慢] 整理本月會議紀錄'];

export function createMockWorkspace(me: { id: string; name: string }, options: { stepMs?: number } = {}) {
  const agentsMock = createMockAgents(me, { stepMs: options.stepMs ?? 1000, notices: true });
  const dm = agentsMock.s5a;
  const s5aTasks = new Map<string, AgentTask>();
  const s5aApprovals = new Set<string>();
  dm.listen(event => {
    if (event.type === 'task.updated') s5aTasks.set(event.task.id, event.task);
    if (event.type === 'approval.requested') s5aApprovals.add(event.approval.id);
  });

  const ready = agentsMock.agents().then(list => {
    const own = list.filter(agent => agent.owner_id === me.id && agent.kind !== 'team');
    const seeded = own.find(agent => agent.name === '週報助理');
    const lists = createMockS5aLists(me, own.map(agent => agent.id));
    if (seeded) for (const body of homeSeeds) void dm.send(seeded.id, { body });
    return { dm, lists };
  });
  const open = (task: AgentTask) => !finalTaskStatuses.includes(task.status);

  const agents: AgentsApi = {
    ...agentsMock,
    async tasks() {
      const [mine] = await Promise.all([agentsMock.tasks(), ready]);
      return [...[...s5aTasks.values()].filter(open).reverse(), ...mine];
    },
    async recentTasks() {
      const [mine] = await Promise.all([agentsMock.recentTasks?.() ?? agentsMock.tasks(), ready]);
      return [...[...s5aTasks.values()].reverse(), ...mine];
    },
    async agentTasks(agentId, state) {
      const [mine] = await Promise.all([agentsMock.agentTasks(agentId, state), ready]);
      return [...[...s5aTasks.values()].filter(task => task.agent_id === agentId && open(task) === (state === 'open')).reverse(), ...mine];
    },
    async requestTasks(requestId) {
      await ready;
      const fromDm = [...s5aTasks.values()].filter(task => task.request_id === requestId);
      return fromDm.length > 0 ? fromDm : agentsMock.requestTasks(requestId);
    },
    async task(taskId) {
      const { dm } = await ready;
      return s5aTasks.has(taskId) ? dm.task(taskId) : agentsMock.task(taskId);
    },
    async cancelTask(taskId) {
      const { dm } = await ready;
      return s5aTasks.has(taskId) ? dm.stop(taskId) : agentsMock.cancelTask(taskId);
    },
    async approvals() {
      const [mine, { dm }] = await Promise.all([agentsMock.approvals(), ready]);
      return [...(await dm.approvals()).items.filter(item => item.status === 'pending'), ...mine];
    },
    async decide(approvalId, decision) {
      const { dm } = await ready;
      return s5aApprovals.has(approvalId) ? dm.decideApproval(approvalId, decision) : agentsMock.decide(approvalId, decision);
    },
    async stop(scope) {
      const { dm } = await ready;
      const result = await agentsMock.stop(scope);
      const stopped = [...s5aTasks.values()].filter(open).map(task => task.id);
      await Promise.all(stopped.map(id => dm.stop(id).catch(() => undefined)));
      return { ...result, stopped_task_ids: [...result.stopped_task_ids, ...stopped] };
    },
    async stopCount() { return await agentsMock.stopCount() + [...s5aTasks.values()].filter(open).length; },
  };

  const s5a: S5aApi = {
    graph: createMockGraph(me),
    async decisionCards() { return (await (await ready).dm.decisionCards()).items; },
    async answerDecisionCard(cardId, optionId) { return (await ready).dm.answerDecisionCard(cardId, optionId); },
    async releaseHeldReply(cardId, body) { return (await ready).dm.releaseHeldReply(cardId, body); },
    async keptApprovals() { return (await (await ready).dm.approvals()).items.filter(item => item.status === 'kept'); },
    async decideApproval(approvalId, decision) {
      const { dm } = await ready;
      if (s5aApprovals.has(approvalId)) return dm.decideApproval(approvalId, decision);
      if (decision === 'keep_draft') throw new ApiFailure(409, { 409: '假資料：這張卡來自幕僚的假資料，不能保留草稿。' });
      return agentsMock.decide(approvalId, decision);
    },
    async resubmitApproval(approvalId) { return (await ready).dm.resubmitApproval(approvalId); },
    takeovers: () => Promise.resolve([]),
    resolveTakeover: () => Promise.reject(new ApiFailure(404, { 404: '找不到這張接手卡。' })),
    reopenTakeover: () => Promise.reject(new ApiFailure(404, { 404: '找不到這張接手卡。' })),
    async approvalDraft(approvalId) {
      const { dm } = await ready;
      return s5aApprovals.has(approvalId) ? dm.approvalDraft(approvalId) : null;
    },
    async reviseApproval(approvalId, revision) {
      const { dm } = await ready;
      if (!s5aApprovals.has(approvalId)) throw new ApiFailure(409, { 409: '假資料：這張卡不能在卡上編輯。' });
      return dm.reviseApproval(approvalId, revision);
    },
    cancelTask: taskId => agents.cancelTask(taskId),
    async taskSteps(taskId, read) {
      const { dm } = await ready;
      if (!s5aTasks.has(taskId)) return;
      const found: typeof read.steps = [];
      for (let after = 0, more = true; more;) {
        const page = await dm.events(taskId, after);
        found.push(...page.items.filter(item => item.type === 'step'));
        after = page.items.at(-1)?.seq ?? after;
        more = page.has_more && page.items.length > 0;
      }
      read.steps = found;
    },
    async decisions(view) { return (await (await ready).lists.decisions(view)).items; },
    async decision(id) { return (await ready).lists.decisionDetail(id); },
    async skills() { return (await (await ready).lists.skills()).items; },
    async createSkill(skillMd) { return (await ready).lists.createSkill(skillMd); },
    async updateSkill(skillId, skillMd) { return (await ready).lists.updateSkill(skillId, skillMd); },
    async deleteSkill(skillId) { await (await ready).lists.deleteSkill(skillId); },
    async skillVersions(skillId) { return (await (await ready).lists.skillVersions(skillId)).items; },
    async restoreSkill(skillId, version) { return (await ready).lists.restoreSkill(skillId, version); },
    async installSkill(skillId, agentIds) { return (await ready).lists.installSkill(skillId, agentIds); },
    async schedules() { return (await (await ready).lists.schedules()).items; },
    async createSchedule(input) { return (await ready).lists.createSchedule(input); },
    async updateSchedule(scheduleId, patch) { return (await ready).lists.updateSchedule(scheduleId, patch); },
    async deleteSchedule(scheduleId) { await (await ready).lists.deleteSchedule(scheduleId); },
    async testRun(scheduleId) { return (await ready).lists.testRun(scheduleId); },
    async scheduleRuns(scheduleId) { return (await (await ready).lists.scheduleRuns(scheduleId)).items; },
    async rotateWebhookToken(scheduleId) { return (await ready).lists.webhookToken(scheduleId); },
    listen: listener => dm.listen(listener),
  };

  return { agents, s5a, dm, called: agentsMock.called };
}
export type MockWorkspace = ReturnType<typeof createMockWorkspace>;
