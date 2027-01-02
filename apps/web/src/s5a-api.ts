import { createContext } from 'react';
import {
  agentApiPaths, approvalDecision, approvalList, approvalRecord, decisionCardAnswer, decisionCardList, decisionCardRecord,
  decisionCardRelease, decisionCardReleaseResult, taskRecord,
} from '@brain-ripple/contracts/a2a';
import type { AgentTask, Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import { decisionApiPaths, decisionDetail, decisionListQuery, decisionViewPage } from '@brain-ripple/contracts/decisions';
import type { DecisionDetail, DecisionView } from '@brain-ripple/contracts/decisions';
import { dmApiPaths, taskStreamPage, taskStreamQuery } from '@brain-ripple/contracts/dm';
import type { TaskStreamEvent } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import {
  scheduleApiPaths, scheduleCreate, scheduleList, scheduleRecord, scheduleRun, scheduleRunList, scheduleUpdate,
  webhookTokenResult,
} from '@brain-ripple/contracts/schedules';
import type { Schedule } from '@brain-ripple/contracts/schedules';
import {
  parseSkillMd, skillApiPaths, skillCreate, skillInstall, skillList, skillRecord, skillRefusal, skillRefusalMessages, skillRestore,
  skillVersionList,
} from '@brain-ripple/contracts/skills';
import type { Skill } from '@brain-ripple/contracts/skills';
import { graphViewPage } from '@brain-ripple/contracts/work-graph';
import { TakeoverId, takeoverCard, takeoverDesktopOnlyText, takeoverList, takeoverPaths, takeoverResolve } from '@brain-ripple/contracts/takeover-payment';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';
import { z } from 'zod';

import type { ApprovalRevision, EditableDraft } from './approval-edit.ts';
import { ApiFailure, apiFailure, approveRefusals, fetchWithLimits, refusalMessages, request, toolNotAllowed } from './api.ts';
import { heldChannelArchivedWords } from './cards/card-rules.ts';
import { graphPath, graphSearch } from './graph-api.ts';
import type { GraphApi } from './graph-api.ts';
import type { SignedScope } from './human-press.ts';

export type ScheduleRun = z.infer<typeof scheduleRun>;
export type ScheduleCreateInput = z.input<typeof scheduleCreate>;
export type ScheduleUpdateInput = z.input<typeof scheduleUpdate>;
export type SkillVersion = z.infer<typeof skillVersionList>['items'][number];
export type WebhookToken = z.infer<typeof webhookTokenResult>;
export type ApprovalChoice = z.infer<typeof approvalDecision>['decision'];
export type { DecisionCard, DecisionDetail, DecisionView, Schedule, Skill, TaskStreamEvent };

/** The steps of a task that were read so far, and the number of the last event that was read. */
export interface TaskStepsRead { after: number; steps: Extract<TaskStreamEvent, { type: 'step' }>[] }

export interface S5aApi {
  graph?: GraphApi;
  /** Pending decision cards whose original asker is me. */
  decisionCards(): Promise<DecisionCard[]>;
  /** `proof` here and below: the desktop app's signature of this answer (human-press.ts signedByHuman). */
  answerDecisionCard(cardId: string, optionId: string, proof?: string): Promise<DecisionCard>;
  /** 核准 on the card of a held reply or a held question. refused: the server's recheck said not now (the card stays);
   *  a reason that this page does not know yet is still a refusal, never an error. */
  releaseHeldReply(cardId: string, body: string): Promise<{ card: DecisionCard; refused?: string | undefined }>;
  /** My A3 cards kept as drafts (status kept): resubmit once, or cancel the task. */
  keptApprovals(): Promise<Approval[]>;
  decideApproval(approvalId: string, decision: ApprovalChoice, proof?: string, scope?: SignedScope): Promise<Approval>;
  resubmitApproval(approvalId: string): Promise<Approval>;
  takeovers(): Promise<TakeoverCard[]>;
  resolveTakeover(cardId: string, result: 'done' | 'cancel', proof?: string): Promise<TakeoverCard>;
  reopenTakeover(cardId: string): Promise<TakeoverCard>;
  approvalDraft?(approvalId: string): Promise<EditableDraft | null>;
  reviseApproval?(approvalId: string, revision: ApprovalRevision): Promise<Approval>;
  cancelTask(taskId: string): Promise<AgentTask>;
  /** Reads on in the task's steps (task_events), asker only: page by page to the end, or until nobody wants it. It adds
   *  each page to `read` as it comes, so what was read stays there when a later page cannot be read. */
  taskSteps(taskId: string, read: TaskStepsRead, wanted: () => boolean): Promise<void>;
  decisions(view: 'current' | 'history'): Promise<DecisionView[]>;
  decision(id: string): Promise<DecisionDetail>;
  skills(): Promise<Skill[]>;
  createSkill(skillMd: string): Promise<Skill>;
  updateSkill(skillId: string, skillMd: string): Promise<Skill>;
  deleteSkill(skillId: string): Promise<void>;
  skillVersions(skillId: string): Promise<SkillVersion[]>;
  restoreSkill(skillId: string, version: number): Promise<Skill>;
  installSkill(skillId: string, agentIds: readonly string[]): Promise<Skill>;
  schedules(): Promise<Schedule[]>;
  createSchedule(input: ScheduleCreateInput): Promise<Schedule>;
  updateSchedule(scheduleId: string, patch: ScheduleUpdateInput): Promise<Schedule>;
  deleteSchedule(scheduleId: string): Promise<void>;
  testRun(scheduleId: string): Promise<ScheduleRun>;
  /** Newest first, test runs included. */
  scheduleRuns(scheduleId: string): Promise<ScheduleRun[]>;
  /** Creates or rotates the webhook token. The only place the token is ever returned. */
  rotateWebhookToken(scheduleId: string): Promise<WebhookToken>;
  /** Only the fake API pushes its own events; the real ones arrive on the chat WebSocket. */
  listen?(onEvent: (event: ServerEvent) => void): () => void;
}

export const S5aContext = createContext<{ api: S5aApi; me: string } | null>(null);

/** A list path that answers 404 has no server yet (the screens say so); any other failure is a real error. */
export function notOpenYet(problem: unknown) {
  return problem instanceof ApiFailure && problem.status === 404;
}

// The ApiError body (contracts errors.ts, not exported to the web).
const errorBody = z.object({ error: z.object({ code: z.string().max(80).optional(), message: z.string().max(500) }) });
export function skillRefusalText(body: unknown): string | null {
  const parsed = errorBody.safeParse(body);
  if (!parsed.success) return null;
  const said = parsed.data.error.message.trim();
  const byCode = skillRefusal.safeParse(parsed.data.error.code);
  if (byCode.success) return said && !skillRefusal.safeParse(said).success ? said : skillRefusalMessages[byCode.data];
  const code = skillRefusal.safeParse(said);
  if (code.success) return skillRefusalMessages[code.data];
  return Object.values(skillRefusalMessages).find(sentence => sentence === said) ?? null;
}

/** parseSkillMd, plus double-quoted values read as JSON strings (what skillMarkdown writes and the server reads). */
export function readSkillMd(text: string) {
  const parsed = parseSkillMd(text);
  if (!parsed) return null;
  const raw = /^\uFEFF?---\r?\n[\s\S]*?^description:[ \t]*(".*")[ \t]*$/m.exec(text)?.[1];
  if (raw) {
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value === 'string' && value.trim()) return { ...parsed, description: value.trim().slice(0, 1024) };
    } catch { /* not JSON: keep parseSkillMd's reading */ }
  }
  return parsed;
}

const messages = {
  403: '你沒有執行這項操作的權限。',
  404: '找不到這一筆，或你沒有權限。',
  409: '這一筆剛被變更或已經處理過，請重新整理。',
};
const send = (path: string, body?: object, method?: string) => request(path, body, method, messages);
const id = (value: string) => encodeURIComponent(value);

async function skillWrite(path: string, body: object, method: string) {
  const response = await fetchWithLimits(path, {
    credentials: 'include', cache: 'no-store', method,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.status === 400) {
    const said = skillRefusalText(await response.clone().json().catch(() => null));
    throw new ApiFailure(400, said ? { 400: said } : await refusalMessages(response));
  }
  if (!response.ok) throw apiFailure(response.status, { ...messages, 404: '找不到這個技能或 Agent，或那不是你的 Agent。' });
  return skillRecord.parse(await response.json());
}

const releaseAnswer = decisionCardReleaseResult.extend({ refused: z.string().optional() });

export const httpS5aApi: S5aApi = {
  async decisionCards() {
    return decisionCardList.parse(await send(`${agentApiPaths.decisionCards}?status=pending`)).items;
  },
  async answerDecisionCard(cardId, optionId, proof) {
    return decisionCardRecord.parse(await request(agentApiPaths.answerDecisionCard(id(cardId)),
      decisionCardAnswer.parse({ option_id: optionId, desktop_proof: proof }), 'POST',
      { ...messages, 404: '找不到這張決定卡，或只有提問的人可以回答。', 409: '這張決定卡已經回答過或過期了。' }, approveRefusals));
  },
  async releaseHeldReply(cardId, body) {
    try {
      return releaseAnswer.parse(await request(agentApiPaths.releaseDecisionCard(id(cardId)),
        decisionCardRelease.parse({ body }), 'POST',
        { ...messages, 404: '找不到這張卡，或只有這個 Agent 的主人可以核准。', 409: '這張卡已經處理過或過期了。' }));
    } catch (problem) {
      if (!(problem instanceof ApiFailure) || problem.code !== 'CHANNEL_ARCHIVED') throw problem;
      throw new ApiFailure(problem.status, { [problem.status]: heldChannelArchivedWords }, problem.code);
    }
  },
  async keptApprovals() {
    return approvalList.parse(await send(`${agentApiPaths.approvals}?status=kept`)).items;
  },
  async decideApproval(approvalId, decision, proof, scope) {
    return approvalRecord.parse(await request(agentApiPaths.decideApproval(id(approvalId)), approvalDecision.parse({ decision, scope, desktop_proof: proof }),
      'POST', { ...messages, 404: '找不到這張核准卡，或你不能決定它。', 409: '這張核准卡已經處理過或過期了。', ...toolNotAllowed(scope) }, approveRefusals));
  },
  async resubmitApproval(approvalId) {
    return approvalRecord.parse(await request(agentApiPaths.resubmitApproval(id(approvalId)), undefined, 'POST',
      { ...messages, 409: '這份草稿已經重新送出過，或工作已經結束。' }));
  },
  async takeovers() {
    return takeoverList.parse(await send(takeoverPaths.list)).items;
  },
  async resolveTakeover(cardId, result, proof) {
    return takeoverCard.parse(await request(takeoverPaths.resolve(TakeoverId.parse(cardId)),
      takeoverResolve.parse({ result, desktop_proof: proof }), 'POST', { ...messages, 400: takeoverDesktopOnlyText, 409: '這張接手卡已處理或逾時。' }));
  },
  async reopenTakeover(cardId) {
    return takeoverCard.parse(await request(takeoverPaths.reopen(TakeoverId.parse(cardId)), undefined,
      'POST', { ...messages, 409: '這件工作現在無法重新開始。' }));
  },
  async cancelTask(taskId) {
    return taskRecord.parse(await request(agentApiPaths.cancelTask(id(taskId)), undefined, 'POST',
      { ...messages, 409: '這個工作已經結束，無法取消。' }));
  },
  async taskSteps(taskId, read, wanted) {
    let more = true;
    while (more && wanted()) {
      const asked = taskStreamQuery.parse({ after: read.after, limit: 500 });
      const search = new URLSearchParams({ after: String(asked.after), limit: String(asked.limit) });
      const page = taskStreamPage.parse(await send(`${dmApiPaths.events(id(taskId))}?${search.toString()}`));
      const last = page.items.at(-1)?.seq ?? asked.after;
      if (last <= asked.after) return;
      // Another reading of the same task may have added some of these in the meantime.
      read.steps.push(...page.items.flatMap(item => item.type === 'step' && item.seq > read.after ? [item] : []));
      read.after = Math.max(read.after, last);
      more = page.has_more;
    }
  },
  async decisions(view) {
    const query = decisionListQuery.parse({ view, limit: 100 });
    const items: DecisionView[] = [];
    let after: string | null = null;
    do {
      const search = new URLSearchParams({ view: query.view, limit: String(query.limit), ...(after && { after }) });
      const page = decisionViewPage.parse(await send(`${decisionApiPaths.list}?${search.toString()}`));
      if (after && page.next_after === after) break;
      items.push(...page.items);
      after = page.next_after;
    } while (after && items.length < 1000);
    return items;
  },
  async decision(decisionId) { return decisionDetail.parse(await send(decisionApiPaths.detail(id(decisionId)))); },
  graph: async query => graphViewPage.parse(await send(`${graphPath}?${graphSearch(query)}`)),
  async skills() { return skillList.parse(await send(skillApiPaths.list)).items; },
  createSkill: skillMd => skillWrite(skillApiPaths.list, skillCreate.parse({ skill_md: skillMd }), 'POST'),
  updateSkill: (skillId, skillMd) => skillWrite(skillApiPaths.skill(id(skillId)), skillCreate.parse({ skill_md: skillMd }), 'PUT'),
  async deleteSkill(skillId) { await send(skillApiPaths.skill(id(skillId)), undefined, 'DELETE'); },
  async skillVersions(skillId) { return skillVersionList.parse(await send(skillApiPaths.versions(id(skillId)))).items; },
  async restoreSkill(skillId, version) {
    return skillRecord.parse(await send(skillApiPaths.restore(id(skillId)), skillRestore.parse({ version })));
  },
  installSkill: (skillId, agentIds) => skillWrite(skillApiPaths.install(id(skillId)), skillInstall.parse({ agent_ids: agentIds }), 'PUT'),
  async schedules() { return scheduleList.parse(await send(scheduleApiPaths.list)).items; },
  async createSchedule(input) { return scheduleRecord.parse(await send(scheduleApiPaths.list, scheduleCreate.parse(input))); },
  async updateSchedule(scheduleId, patch) {
    return scheduleRecord.parse(await send(scheduleApiPaths.schedule(id(scheduleId)), scheduleUpdate.parse(patch), 'PATCH'));
  },
  async deleteSchedule(scheduleId) { await send(scheduleApiPaths.schedule(id(scheduleId)), undefined, 'DELETE'); },
  async testRun(scheduleId) { return scheduleRun.parse(await send(scheduleApiPaths.testRun(id(scheduleId)), undefined, 'POST')); },
  async scheduleRuns(scheduleId) { return scheduleRunList.parse(await send(scheduleApiPaths.runs(id(scheduleId)))).items; },
  async rotateWebhookToken(scheduleId) {
    return webhookTokenResult.parse(await send(scheduleApiPaths.webhookToken(id(scheduleId)), undefined, 'POST'));
  },
};
