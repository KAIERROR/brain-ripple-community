import type { staffRequestResult } from '@brain-ripple/contracts/a2a';
import type { Agent } from '@brain-ripple/contracts/agents';
import type { ActionLevel, DataLevel, UseLevel } from '@brain-ripple/contracts/policy';
import type { Tier } from '@brain-ripple/contracts/members';
import { actionLevelRank, defaultDataLevel, entryCeiling, maxFanOut, useAllows } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { z } from 'zod';
import { agentIdMention, agentMentionPattern, hiddenAgentMention } from './agents.ts';
import { lockChannels } from './chat.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { agentMentionIds, levelWords } from './orchestration.ts';
import type { Orchestrator, TaskRow } from './orchestration.ts';

type Context = Parameters<Orchestrator['resolveContext']>[2];
type Entry = Parameters<Orchestrator['createHandoff']>[2]['entry'];
export type StaffRouting = NonNullable<z.infer<typeof staffRequestResult>['routing']>;

export interface StaffInput {
  body: string; context: Context; requestId: string;
  actionLevel?: ActionLevel | undefined;
  dataLevel?: DataLevel | undefined;
  /** Set for a channel @ of the author's own 幕僚: tasks carry this entry, and only company agents take work. */
  channel?: { channel_id: string; topic: string; message_id: string };
  thread?: { channel_id: string; topic: string; message_ids: string[] } | undefined;
}

export interface StaffOutcome {
  routing: StaffRouting;
  tasks: TaskRow[];
  /** What the 幕僚 said, in order (also written to the 幕僚 conversation). thread: a channel request posts it back to
   *  the topic; a mention dispatch does not, because its thread summary already says so. */
  replies: { body: string; thread: boolean }[];
  cloudStarts: string[];
}

export const titleOf = (body: string) => cutText(body.replace(/@\[([^\]\n]{1,80})\]\((?:agt|usr)_[A-Za-z0-9_-]{1,64}\)/g, '$1')
  .split('\n').map((line) => line.trim()).find(Boolean) ?? '交辦', 200);

export const staffBodyMax = 8000;
const tooLongReply = '內容超過 8,000 字，請拆小一點再 @ 我。';

const selfReply = '幕僚已收到你的訊息。要交辦給其他 Agent，請在訊息裡 @ 那個 Agent。';
const token = (agent: { id: string }) => agentIdMention(agent.id);

export const fitThreshold = 2;
export const fitMargin = 2;
export const autoMaxLevel: ActionLevel = 'A1';

export const actionFor = (asked: ActionLevel | undefined, use: UseLevel): ActionLevel => asked ?? entryCeiling('staff', use);

const stopWords = new Set(['a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'for', 'in', 'on', 'at', 'by', 'with',
  'from', 'into', 'about', 'as', 'is', 'are', 'was', 'be', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'me',
  'my', 'we', 'us', 'our', 'you', 'your', 'he', 'she', 'they', 'them', 'please', 'pls', 'can', 'could', 'would',
  'will', 'should', 'do', 'does', 'help', 'just', 'some', 'any', 'all', 'up', 'out', 'so', 'if', 'then', 'thanks',
  'thank', 'hi', 'hello', 'hey', 'get', 'make', 'need', 'want', 'let', 'what', 'how', 'why', 'when', 'where', 'who']);
const stopPairs = new Set(['幫我', '一下', '請幫', '麻煩', '可以', '我們', '你們', '一個', '這個', '那個', '什麼', '怎麼',
  '如何', '請問', '給我', '謝謝', '需要', '想要', '是否', '有沒', '沒有', '這份', '那份', '一些', '的話', '然後']);
const han = /\p{Script=Han}/u;

/** The terms of a text: whole English or number words and Chinese character pairs, filler removed. */
export function fitTerms(text: string): Set<string> {
  const cleaned = text.replace(agentMentionPattern, ' ').replace(/https?:\/\/\S+/g, ' ').toLowerCase().normalize('NFKC');
  const terms = new Set<string>();
  for (const [word] of cleaned.matchAll(/[a-z0-9][a-z0-9'_-]*/g)) {
    const plain = word.replace(/'s$/, '').replace(/[-_']+$/, '');
    if (plain.length < 2 || stopWords.has(plain)) continue;
    // A light plural fold, so "documents" meets "document".
    terms.add(plain.length > 3 && plain.endsWith('s') && !plain.endsWith('ss') ? plain.slice(0, -1) : plain);
  }
  for (const [run] of cleaned.matchAll(/\p{Script=Han}+/gu)) {
    const chars = Array.from(run);
    for (let index = 0; index + 1 < chars.length; index += 1) {
      const pair = chars[index] + chars[index + 1];
      if (!stopPairs.has(pair)) terms.add(pair);
    }
  }
  return terms;
}

/** A skill named in the text: Chinese anywhere (no spaces between words), English as whole words only. */
function namesSkill(text: string, skill: string) {
  const wanted = skill.trim().toLowerCase().normalize('NFKC');
  if (Array.from(wanted).length < 2) return false;
  if (han.test(wanted)) return text.includes(wanted);
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^a-z0-9])' + escaped + '($|[^a-z0-9])').test(text);
}

export function capabilityScore(body: string, agent: Pick<Agent, 'name' | 'capability'>) {
  const text = body.replace(agentMentionPattern, ' ').toLowerCase().normalize('NFKC');
  const { summary, skills, examples } = agent.capability;
  let score = 0;
  for (const skill of skills) if (namesSkill(text, skill)) score += 3;
  const card = fitTerms([agent.name, summary, ...skills, ...examples].join('\n'));
  for (const term of fitTerms(body)) if (card.has(term)) score += 1;
  return score;
}

/** Every agent the asker may hand this work to that shares anything with it, best fit first. Ties keep the
 *  usable() order (kind, name). */
export function scoreCandidates(body: string, agents: readonly Agent[], input: { actionLevel?: ActionLevel | undefined; teamOnly: boolean }) {
  return agents
    .filter((agent) => agent.kind !== 'staff' && (!input.teamOnly || agent.kind === 'team'))
    .filter((agent) => agent.my_use !== 'ask' && useAllows(agent.my_use, actionFor(input.actionLevel, agent.my_use)))
    .map((agent) => ({ agent, score: capabilityScore(body, agent) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
}

/** The candidates that fit well enough to be picked (score ≥ fitThreshold). */
export function rankCandidates(body: string, agents: readonly Agent[], input: { actionLevel?: ActionLevel | undefined; teamOnly: boolean }) {
  return scoreCandidates(body, agents, input).filter((entry) => entry.score >= fitThreshold);
}

function autoPick(body: string, agents: readonly Agent[], input: { actionLevel?: ActionLevel | undefined; channel: boolean }) {
  const scored = scoreCandidates(body, agents, { actionLevel: input.actionLevel, teamOnly: input.channel });
  const best = scored.find((entry) => entry.score >= fitThreshold);
  // Sure only with a clear lead over the next agent, also one below the threshold (2 points against 1 is not sure):
  // a close second is asked back like a tie.
  const second = scored.at(1);
  const unique = Boolean(best && (!second || best.score - second.score >= fitMargin));
  // Automatic is min(A1, my use): within autoMaxLevel by construction.
  const autoAllowed = !input.actionLevel || actionLevelRank[input.actionLevel] <= actionLevelRank[autoMaxLevel];
  return { scored, best, unique, picked: best && unique && autoAllowed ? best.agent : undefined };
}

export async function staffTargets(o: Orchestrator, tx: DbTransaction, session: DbSession,
  input: { body: string; actionLevel?: ActionLevel | undefined; channel: boolean }) {
  if (input.body.length > staffBodyMax) return [];
  const staffId = await o.ownStaffId(tx, session);
  const mentioned = agentMentionIds(input.body).filter((id) => id !== staffId);
  if (mentioned.length > 0) return mentioned.slice(0, maxFanOut);
  const { best, picked } = autoPick(input.body, await o.access.usable(tx, session), input);
  if (picked) return [picked.id];
  return best || (input.actionLevel ?? 'A0') !== 'A0' ? [] : [staffId];
}

// ---- Routing -------------------------------------------------------------------------------------------------

export interface DispatchAgent { id: string; name: string; runtime: 'bridge' | 'cloud'; position?: Tier | null | undefined }

export async function dispatchTo(o: Orchestrator, tx: DbTransaction, session: DbSession, input: {
  staffId: string; requestId: string; agent: DispatchAgent; body: string; actionLevel: ActionLevel;
  resolved: Pick<Awaited<ReturnType<Orchestrator['resolveContext']>>, 'context' | 'references' | 'level'>;
  dataLevel: DataLevel | undefined; entry?: Entry | undefined; thread?: StaffInput['thread'];
}) {
  const { agent, resolved } = input;
  const thread = await o.threadFor(tx, session, agent.id, input.thread);
  const carried = thread.context ? await o.resolveContext(tx, session, thread.context) : undefined;
  const dataLevel = o.dataLevelFor(input.dataLevel ?? defaultDataLevel(agent.position), resolved.references, resolved.level);
  const { task, placement } = await o.createHandoff(tx, session, {
    chain: [{ kind: 'user', id: session.userId }, { kind: 'agent', id: input.staffId }, { kind: 'agent', id: agent.id }],
    hop: 2, toAgentId: agent.id, actionLevel: input.actionLevel,
    ...o.levelsOf(dataLevel, carried ? o.contextLevels('public', carried, true).thread : null, thread.note),
    task: { title: titleOf(input.body), instructions: input.body, expected_output: '' },
    context: carried?.context ?? resolved.context, parentTaskId: null, runtime: agent.runtime, requestId: input.requestId,
    entry: input.entry, statusLater: true, workOrigin: 'staff',
  });
  await o.channelSummary(tx, session, task, 'dispatch');
  await o.statusMessage(tx, session, task);
  return { task, placement, cloudStart: task.runtime === 'cloud' && placement.status === 'queued' };
}

export async function routeStaffRequest(o: Orchestrator, tx: DbTransaction, session: DbSession, input: StaffInput): Promise<StaffOutcome> {
  const { requestId } = input;
  const replies: StaffOutcome['replies'] = [];
  const say = async (body: string, taskId?: string, thread = !taskId) => {
    replies.push({ body, thread });
    await o.staffSay(tx, session, 'staff', body, { request_id: requestId, ...(taskId ? { task_id: taskId } : {}) });
  };
  const channelId = input.channel?.channel_id ?? input.context.channel_id;
  if (channelId) await lockChannels(tx, session, [channelId]);
  await o.lockDependents(tx, session, [], await staffTargets(o, tx, session,
    { body: input.body, actionLevel: input.actionLevel, channel: Boolean(input.channel) }));
  const staffId = await o.ownStaffId(tx, session);
  const entry = input.channel ? { kind: 'channel' as const, ...input.channel } : undefined;
  const { context, references, level: sourceLevel } = await o.resolveContext(tx, session, input.context);
  const dataLevelOf = (position: Tier | null | undefined) =>
    o.dataLevelFor(input.dataLevel ?? defaultDataLevel(position), references, sourceLevel);
  const tasks: TaskRow[] = [];
  const cloudStarts: string[] = [];

  const resolved = { context, references, level: sourceLevel };
  const handTo = async (agent: DispatchAgent, body: string, auto: boolean, actionLevel: ActionLevel) => {
    const { task, placement, cloudStart } = await dispatchTo(o, tx, session, {
      staffId, requestId, agent, body, actionLevel, resolved, dataLevel: input.dataLevel, entry, thread: input.thread,
    });
    const given = '已交給 ' + token(agent) + (auto ? '（依能力卡）' : '');
    await say(placement.status === 'waiting_bridge'
      ? given + '。你的 Brain Bridge 目前離線，工作會在 Bridge 上線後自動開始（等待中）。'
      : input.channel ? given + ' 處理。'
        : given + (auto ? '：「' : ' 處理：「') + task.handoff.task.title + '」。', task.id, auto);
    if (cloudStart) cloudStarts.push(task.id);
    tasks.push(task);
  };

  if (input.body.length > staffBodyMax) {
    await say(tooLongReply);
    return { routing: 'asked_back', tasks, replies, cloudStarts };
  }
  const mentioned = agentMentionIds(input.body).filter((id) => id !== staffId);
  if (mentioned.length === 0) {
    const { scored, best, unique, picked } = autoPick(input.body, await o.access.usable(tx, session),
      { actionLevel: input.actionLevel, channel: Boolean(input.channel) });
    if (picked) {
      await handTo(picked, input.body, true, actionFor(input.actionLevel, picked.my_use));
      return { routing: 'auto', tasks, replies, cloudStarts };
    }
    if (best || (input.actionLevel ?? 'A0') !== 'A0') {
      const tied = scored.filter((entry) => best && best.score - entry.score < fitMargin).slice(0, maxFanOut);
      await say(best && unique
        ? '這件工作需要 ' + (input.actionLevel ?? autoMaxLevel) + '，我不會自己挑 Agent 去做。要交給 ' + token(best.agent) + ' 嗎？要的話請在訊息裡 @ 它。'
        : tied.length > 1
          ? '有幾個 Agent 都適合：' + tied.map((entry) => token(entry.agent)).join('、') + '。請在訊息裡 @ 你要交辦的那一個。'
          : '找不到適合這件工作、你又能交辦的 Agent。請在訊息裡 @ 你要交辦的 Agent。');
      return { routing: 'asked_back', tasks, replies, cloudStarts };
    }
    const fromChannel = input.channel !== undefined;
    const { task } = await o.createHandoff(tx, session, {
      chain: [{ kind: 'user', id: session.userId }, { kind: 'agent', id: staffId }],
      hop: 1, toAgentId: staffId, actionLevel: 'A0', dataLevel: dataLevelOf(null),
      task: fromChannel
        ? { title: '頻道訊息', instructions: '（頻道訊息，內容不留）', expected_output: '' }
        : { title: titleOf(input.body), instructions: input.body, expected_output: '' },
      context, parentTaskId: null, runtime: 'cloud', requestId, workOrigin: 'staff',
    });
    await o.finish(tx, session, task, {
      status: 'succeeded', engine: 'mock', account: 'company', model_used: 'mock-1', text: selfReply, summary: selfReply,
    });
    replies.push({ body: selfReply, thread: true });
    return { routing: 'self', tasks, replies, cloudStarts };
  }

  const considered = mentioned.slice(0, maxFanOut);
  const overLimit = mentioned.length - considered.length;
  const usable = new Map<string, NonNullable<Awaited<ReturnType<typeof o.access.levelOf>>>>();
  let personal = 0;
  for (const agentId of considered) {
    const found = await o.access.levelOf(tx, session, agentId);
    if (!found || found.row.kind === 'staff') continue;
    if (input.channel && found.row.kind !== 'team') personal += 1;
    else usable.set(agentId, found);
  }
  // Agents the asker cannot use are never named back to them (counted only), nor carried in the task's
  // title and instructions; the same goes for mentions past the breadth limit.
  const body = input.body.replace(agentMentionPattern, (mention, _name, id: string) =>
    usable.has(id) || id === staffId ? mention : hiddenAgentMention);
  let hidden = 0;
  for (const agentId of considered) {
    const found = usable.get(agentId);
    if (!found) {
      hidden += 1;
      continue;
    }
    const action = actionFor(input.actionLevel, found.level);
    if (!useAllows(found.level, action)) {
      await say('無法交辦：你在這個 Agent ' + levelWords[found.level] + '，這項工作需要 ' + action + '。');
      continue;
    }
    await handTo({ ...found.row, position: found.row.position_tier }, body, false, action);
  }
  hidden -= personal;
  if (personal > 0) await say('個人 Agent 不在頻道裡接工作，請到幕僚或那個 Agent 的私訊交辦。');
  if (hidden > 0) {
    await say(hidden === 1 && tasks.length === 0 && considered.length === 1
      ? '無法交辦：找不到這個 Agent，或你沒有使用權限。'
      : '有 ' + String(hidden) + ' 個 Agent 找不到或你沒有使用權限，沒有分派。');
  }
  if (overLimit > 0) {
    await say('一次最多交給 ' + String(maxFanOut) + ' 個 Agent，後面 ' + String(overLimit) + ' 個沒有分派（fanout_limit）。');
  }
  return { routing: 'mention', tasks, replies, cloudStarts };
}
