import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';
import { attachmentMaxBytes, attachmentRejectionMessages, dmMaxRaise } from '@brain-ripple/contracts/dm';
import type { DmLimits, LevelRaise, TaskStreamEvent } from '@brain-ripple/contracts/dm';
import { actionLevelRank, dataLevelRank } from '@brain-ripple/contracts/policy';
import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { StaffMessage } from '../agents-api.ts';
import { taskLevel } from '../personal-ai-notice.tsx';

export type Screen =
  | 'A1' // empty conversation
  | 'A2' // running (queued / running)
  | 'A3' // done
  | 'A4' // waiting for my approval
  | 'decide'
  | 'A5-failed' | 'A5-waiting' | 'blocked'
  | 'held' // approval kept as a draft (保留草稿)
  | 'A6'; // cancelled or stopped

export function screenFor(status: TaskStatus | undefined, hasMessages: boolean): Screen {
  if (!status) return hasMessages ? 'A3' : 'A1';
  switch (status) {
    case 'queued': case 'running': return 'A2';
    case 'awaiting_approval': return 'A4';
    case 'awaiting_decision': return 'decide';
    case 'waiting_bridge': case 'waiting_quota': return 'A5-waiting';
    case 'succeeded': return 'A3';
    case 'failed': return 'A5-failed';
    case 'blocked_policy': return 'blocked';
    case 'on_hold': return 'held';
    case 'cancelled': case 'stopped': return 'A6';
  }
}

export function answeredIn(task: Pick<AgentTask, 'id' | 'status' | 'updated_at'>,
  shown: readonly Pick<StaffMessage, 'role' | 'task_id' | 'approval_id' | 'created_at'>[]) {
  if (!finalTaskStatuses.includes(task.status)) return false;
  const ended = Date.parse(task.updated_at);
  return shown.some(entry => entry.role === 'staff' && entry.task_id === task.id && entry.approval_id === null
    && Date.parse(entry.created_at) >= ended);
}

// While a task is open the composer queues extra instructions instead of starting a new task.
export const busyScreens: ReadonlySet<Screen> = new Set(['A2', 'A4', 'decide', 'A5-waiting']);

export function actionPromise(level: ActionLevel | 'ask'): string {
  switch (level) {
    case 'ask': return '只能問：不寫入、不對外';
    case 'A0': return '只會讀和回答，不寫入、不對外';
    case 'A1': return '只會讀和寫草稿，不會改動或對外';
    case 'A2': return '可能改動公司內部資料，不會對外';
    case 'A3': return '可能改動公司內部資料，也可能對外';
  }
}

// Levels 「進階」 may offer: only the automatic limit or lower (dm.ts: advanced only lowers). Ask-only → none (A9).
export function offeredActionLevels(limits: Pick<DmLimits, 'mode' | 'action_level'>): ActionLevel[] {
  if (limits.mode === 'ask') return [];
  return (['A0', 'A1', 'A2'] as const).filter(level => actionLevelRank[level] <= actionLevelRank[limits.action_level]);
}
export function offeredDataLevels(automatic: DataLevel): DataLevel[] {
  return (['public', 'internal', 'confidential', 'secret'] as const).filter(level => dataLevelRank[level] <= dataLevelRank[automatic]);
}

/** apps/api dm.ts dmHistoryTurns, dmHistoryChars: how much of the conversation a new message carries. */
export const historyTurns = 20;
export const historyChars = 20_000;

export function historyLevels(
  asked: readonly { task_id: string | null; context_start?: boolean | undefined }[],
  tasks: ReadonlyMap<string, Pick<AgentTask, 'handoff' | 'data_level' | 'status' | 'result'>>, maxLevel: DataLevel,
): DataLevel[] {
  const context: string[] = [];
  for (let at = asked.length - 1; at >= 0 && context.length < historyTurns; at -= 1) {
    const item = asked[at];
    if (!item) continue;
    if (item.task_id && !context.includes(item.task_id)) context.push(item.task_id);
    if (item.context_start) break;
  }
  const levels: DataLevel[] = [];
  let used = 0;
  for (const id of context) {
    const task = tasks.get(id);
    if (!task) continue;
    const level = taskLevel(task);
    if (dataLevelRank[level] > dataLevelRank[maxLevel]) continue;
    used += task.handoff.task.instructions.length + (task.status === 'succeeded' ? task.result?.length ?? 0 : 0);
    if (used > historyChars) break;
    levels.push(level);
  }
  return levels;
}

// Checked before uploading; the server decides the type from the bytes (attachments.ts attachmentTypeOf).
export function attachmentProblem(file: { size: number }): string | null {
  if (file.size === 0) return attachmentRejectionMessages.empty;
  if (file.size > attachmentMaxBytes) return attachmentRejectionMessages.too_large;
  return null;
}

/** One step as it is drawn: the step event of the contract, with the latest state that is known of it. */
export type LiveStep = Omit<Extract<TaskStreamEvent, { type: 'step' }>, 'type'>;
type StepNews = Pick<LiveStep, 'state' | 'reason' | 'waiting_for' | 'approval_id' | 'state_at' | 'state_seq'>;

// Live state of one task, built from the stream (realtime task.step / task.step_state / task.text_delta) and from reading
// its events (step-reads.ts); `seq` drops repeats. Engines without streaming send none: the final message alone is shown.
export interface Live {
  steps: readonly LiveStep[];
  /** The pieces that arrived, joined in the order of their numbers. */
  text: string;
  pieces: readonly { seq: number; text: string }[];
  /** States that arrived before their step, by step id. */
  early: ReadonlyMap<string, StepNews>;
  raises: LevelRaise[];
}
export const emptyLive: Live = { steps: [], text: '', pieces: [], early: new Map(), raises: [] };

const isNewer = (news: StepNews, than: StepNews | undefined) => (news.state_seq ?? 0) > (than?.state_seq ?? 0);
function newsOf(step: LiveStep): StepNews {
  const { state, reason, waiting_for, approval_id, state_at, state_seq } = step;
  return { state, reason, waiting_for, approval_id, state_at, state_seq };
}
const bySeq = (a: { seq: number }, b: { seq: number }) => a.seq - b.seq;

/** Adds a step, or gives the one that is there a newer state. `read`: it comes from the server's list, which knows its time. */
function withStep(current: Live, step: LiveStep, read: boolean): Live {
  const held = current.steps.find(item => item.seq === step.seq);
  if (!held) {
    const early = step.step_id === undefined ? undefined : current.early.get(step.step_id);
    const joined = early && isNewer(early, step) ? { ...step, ...early } : step;
    return { ...current, steps: [...current.steps, joined].sort(bySeq) };
  }
  if (!read) return current;
  const next = { ...step, ...(isNewer(held, step) ? newsOf(held) : {}) };
  return { ...current, steps: current.steps.map(item => item === held ? next : item) };
}

function withStepState(current: Live, stepId: string, news: StepNews): Live {
  const held = current.steps.find(item => item.step_id === stepId);
  if (!isNewer(news, held ?? current.early.get(stepId))) return current;
  if (!held) return { ...current, early: new Map(current.early).set(stepId, news) };
  return { ...current, steps: current.steps.map(item => item === held ? { ...held, ...news } : item) };
}

function withPiece(current: Live, piece: { seq: number; text: string }): Live {
  if (current.pieces.some(item => item.seq === piece.seq)) return current;
  const last = current.pieces.at(-1);
  if (!last || last.seq < piece.seq) return { ...current, pieces: [...current.pieces, piece], text: current.text + piece.text };
  const pieces = [...current.pieces, piece].sort(bySeq);
  return { ...current, pieces, text: pieces.map(item => item.text).join('') };
}

function withLiveEvent(current: Live, event: Extract<ServerEvent, { type: 'task.step' | 'task.step_state' | 'task.text_delta' }>, now: string): Live {
  if (event.type === 'task.text_delta') return withPiece(current, { seq: event.seq, text: event.text });
  if (event.type === 'task.step_state') {
    const { step_id, state, reason, waiting_for, approval_id, at, seq } = event;
    return withStepState(current, step_id, { state, reason, waiting_for, approval_id, state_at: at, state_seq: seq });
  }
  // A step with an id has begun and its next state follows; one without comes from a Bridge that reports no states.
  const begun = event.step_id === undefined ? {} : { step_id: event.step_id, state: 'running' as const, state_seq: event.seq };
  return withStep(current, { seq: event.seq, label: event.label, at: now, ...begun }, false);
}

/** `now`: a live step says no time, so the time it arrived stands in until the step is read from the server. */
export function applyEvent(state: ReadonlyMap<string, Live>, event: ServerEvent, now = new Date().toISOString()): ReadonlyMap<string, Live> {
  switch (event.type) {
    case 'task.step':
    case 'task.step_state':
    case 'task.text_delta': {
      const current = state.get(event.task_id) ?? emptyLive;
      const next = withLiveEvent(current, event, now);
      return next === current ? state : new Map(state).set(event.task_id, next);
    }
    case 'task.level_raise_requested':
    case 'task.level_raise_decided': {
      const current = state.get(event.task_id) ?? emptyLive;
      const raise = event.level_raise;
      const raises = current.raises.some(item => item.id === raise.id)
        ? current.raises.map(item => item.id === raise.id ? raise : item) : [...current.raises, raise];
      return new Map(state).set(event.task_id, { ...current, raises });
    }
    default:
      return state;
  }
}

/** Merges a page of a task's events (dmApiPaths.events) into the live state. `stepsOnly`: leave the pieces of the reply out. */
export function applyCatchUp(state: ReadonlyMap<string, Live>, taskId: string, events: readonly TaskStreamEvent[], stepsOnly = false): ReadonlyMap<string, Live> {
  const current = state.get(taskId) ?? emptyLive;
  const next = events.reduce((found, event) => {
    if (event.type === 'text_delta') return stepsOnly ? found : withPiece(found, { seq: event.seq, text: event.text });
    return withStep(found, event, true);
  }, current);
  return next === current ? state : new Map(state).set(taskId, next);
}

// Extra instructions typed while a task runs. Finished → send them as the next message; stopped, cancelled or kept
// as a draft → back into the input box, never sent on their own.
export function queueOutcome(status: TaskStatus): 'send' | 'restore' | 'keep' {
  if (status === 'succeeded' || status === 'failed' || status === 'blocked_policy') return 'send';
  if (status === 'cancelled' || status === 'stopped' || status === 'on_hold') return 'restore';
  return 'keep';
}

// Typing 「好」 is never an approval: approvals only come from the card's buttons.
export function isApprovalWord(text: string) {
  return /^(好|好的|可以|同意|ok|yes|y|核准|✅)$/i.test(text.trim());
}

// What the asker reads after a stop. Only a stop pressed on this screen says the asker did it; work that had started is
// 「停止」, work still waiting is 「取消」. An emergency stop by anyone else never reads 「你停止」. It carries an error kind;
// `stopped` without one comes from the person's own computer, for example because the app was closed or the person gave
// up the step they had taken over. The screen cannot tell which, so the sentence says where the work stopped, not why.
export function stoppedLine(status: TaskStatus, stoppedHere: boolean, started: boolean, errorKind: AgentTask['error_kind']) {
  if (stoppedHere) return started ? '你停止了這項工作。' : '你取消了這項工作。';
  if (status === 'stopped' && errorKind === null) return '這項工作在你電腦上停了，沒有做完。';
  return status === 'cancelled' ? '這項工作已取消。' : '這項工作已被停止。';
}

export function mergeRaises(state: ReadonlyMap<string, LevelRaise[]>, rows: readonly LevelRaise[]): ReadonlyMap<string, LevelRaise[]> {
  const next = new Map(state);
  for (const row of rows) {
    const cards = next.get(row.task_id) ?? [];
    const known = cards.find(card => card.id === row.id);
    if (known && known.status !== 'pending' && row.status === 'pending') continue;
    next.set(row.task_id, (known ? cards.map(card => card.id === row.id ? row : card) : [...cards, row])
      .sort((a, b) => a.created_at.localeCompare(b.created_at)));
  }
  return next;
}

/** A raise card can be answered only by the original asker, only while pending, and never above A2. */
export function canDecideRaise(raise: LevelRaise, me: string) {
  return raise.status === 'pending' && raise.origin_user_id === me && actionLevelRank[raise.to_level] <= actionLevelRank[dmMaxRaise];
}
