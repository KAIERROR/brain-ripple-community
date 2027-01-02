import type { Approval } from '@brain-ripple/contracts/a2a';
import { staffMessageListQuery } from '@brain-ripple/contracts/a2a';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import {
  attachmentRecord, dmApiPaths, dmLimits, dmPastAgentList, dmRefusalMessages, dmSend, dmSendResult, dmThreadPage, levelRaiseDecision,
  levelRaiseList, levelRaiseRecord, taskStreamPage, taskStreamQuery,
} from '@brain-ripple/contracts/dm';
import type { Attachment, DmLimits, DmPastAgent, DmSend, DmSendResult, DmThreadMessage, LevelRaise, TaskStreamEvent } from '@brain-ripple/contracts/dm';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { skillApiPaths, skillList } from '@brain-ripple/contracts/skills';

import type { AgentsApi } from '../agents-api.ts';
import { apiFailure, approveRefusals, errorCode, fetchWithLimits, knownSentence, refusalMessages, request, uploadFailure } from '../api.ts';
import type { SignedScope } from '../human-press.ts';

export interface DmApi {
  limits(agentId: string): Promise<DmLimits>;
  thread(agentId: string): Promise<{ items: DmThreadMessage[]; has_more: boolean }>;
  send(agentId: string, input: DmSend): Promise<DmSendResult>;
  upload(agentId: string, file: File, dataLevel?: DataLevel): Promise<Attachment>;
  events(taskId: string, after: number): Promise<{ items: TaskStreamEvent[]; has_more: boolean }>;
  /** My own level raise cards, newest 100, ended ones too: the live events are not repeated after a reload. */
  levelRaises(): Promise<LevelRaise[]>;
  /** `proof`: the desktop app's signature (human-press.ts signedByHuman); a reaction has none. */
  decideLevelRaise(raiseId: string, decision: 'approve' | 'reject', proof?: string): Promise<LevelRaise>;
  skills?(agentId: string): Promise<{ id: string; name: string }[]>;
  pastAgents?(): Promise<DmPastAgent[]>;
  /** Always as a button press: an approval card has no ✅ / ❌. `proof`: the desktop app's signature of an approve. */
  decideApproval(approvalId: string, decision: 'approve' | 'reject' | 'keep_draft', proof?: string, scope?: SignedScope): Promise<Approval>;
  /** Stream and card events (task.step, task.text_delta, task.level_raise_*). */
  listen(onEvent: (event: ServerEvent) => void): () => void;
}

const dmMessages = {
  400: '這則訊息沒有送出，請檢查內容、附檔和進階選項後再試。',
  403: '你不能使用這個 Agent。',
  404: '找不到這個 Agent 或工作，或你沒有權限。',
  409: '這一筆剛被變更，已重新載入。',
  413: '檔案超過單檔上限。',
  429: '發太快了，請稍等幾秒。',
  503: '服務暫時忙碌，請稍後再試。',
};
const id = (value: string) => encodeURIComponent(value);

/** apps/api dm.ts dmSkillRefusal (not in the contract; if it changes there, a skill refusal reads as dmMessages). */
const skillRefusal = '這個技能不是你的，或還沒有安裝在這個 Agent 上。';
const knownRefusals: ReadonlySet<string> = new Set([...Object.values(dmRefusalMessages), keyRefusalMessages.sent, skillRefusal]);

/**
 * A 400 on a send says why (dmRefusalMessages: the level, the 「進階」 limit, an attachment; or the skill). Only those
 * fixed sentences are shown: anything else the server might put in a 400 (a parse error, a name) reads as dmMessages.
 */
const refusal = (response: Response) => knownSentence(response, knownRefusals);

async function post(path: string, body: object | FormData): Promise<unknown> {
  const form = body instanceof FormData;
  const response = await fetchWithLimits(path, {
    credentials: 'include', cache: 'no-store', method: 'POST',
    ...(form ? { body } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (response.ok) return response.json();
  const code = await errorCode(response);
  const reason = response.status === 400 ? await refusal(form ? response.clone() : response) : undefined;
  const words = response.status === 409 ? await refusalMessages(response, dmMessages) ?? dmMessages : dmMessages;
  const messages = reason ? { ...words, 400: reason } : words;
  throw form ? await uploadFailure(response, messages) : apiFailure(response.status, messages, code);
}

export function httpDmApi(api: Pick<AgentsApi, 'decide'>, subscribe: (onEvent: (event: ServerEvent) => void) => () => void): DmApi {
  return {
    async limits(agentId) { return dmLimits.parse(await request(dmApiPaths.limits(id(agentId)), undefined, 'GET', dmMessages)); },
    async thread(agentId) {
      const query = staffMessageListQuery.parse({ limit: 50 });
      return dmThreadPage.parse(await request(dmApiPaths.messages(id(agentId)) + '?limit=' + String(query.limit), undefined, 'GET', dmMessages));
    },
    async pastAgents() {
      return dmPastAgentList.parse(await request(dmApiPaths.pastAgents, undefined, 'GET', dmMessages)).items;
    },
    async send(agentId, input) {
      return dmSendResult.parse(await post(dmApiPaths.messages(id(agentId)), dmSend.parse(input)));
    },
    async upload(agentId, file, dataLevel) {
      const form = new FormData();
      form.set('file', file);
      if (dataLevel) form.set('data_level', dataLevel);
      return attachmentRecord.parse(await post(dmApiPaths.attachments(id(agentId)), form));
    },
    async events(taskId, after) {
      const query = taskStreamQuery.parse({ after, limit: 500 });
      const search = new URLSearchParams({ after: String(query.after), limit: String(query.limit) });
      return taskStreamPage.parse(await request(dmApiPaths.events(id(taskId)) + '?' + search.toString(), undefined, 'GET', dmMessages));
    },
    async levelRaises() { return levelRaiseList.parse(await request(dmApiPaths.levelRaises, undefined, 'GET', dmMessages)).items; },
    async decideLevelRaise(raiseId, decision, proof) {
      return levelRaiseRecord.parse(await request(dmApiPaths.decideLevelRaise(id(raiseId)), levelRaiseDecision.parse({ decision, desktop_proof: proof }), 'POST', {
        ...dmMessages, 409: '這張提高上限的卡已經處理過、過期，或工作已經不在執行中。',
      }, approveRefusals));
    },
    async skills(agentId) {
      const page = skillList.parse(await request(skillApiPaths.list));
      return page.items.filter(skill => skill.installed_agent_ids.includes(agentId)).map(({ id: skillId, name }) => ({ id: skillId, name }));
    },
    decideApproval: (approvalId, decision, proof, scope) => api.decide(approvalId, decision, 'button', proof, scope),
    listen: subscribe,
  };
}
