import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';
import type { Channel } from '@brain-ripple/contracts/chat';
import { attachmentRecord } from '@brain-ripple/contracts/dm';
import type { Attachment, DmSend, DmThreadMessage } from '@brain-ripple/contracts/dm';
import { actionLevel, dataLevel } from '@brain-ripple/contracts/policy';
import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';
import { z } from 'zod';

import type { StaffMessage } from '../agents-api.ts';
import { numbered } from '../sent-once.ts';
import { queueOutcome } from './thread-model.ts';

export const actionWords: Record<ActionLevel, string> = { A0: 'A0 只回答', A1: 'A1 讀與草稿', A2: 'A2 內部變更', A3: 'A3 對外動作' };
export const dataWords: Record<DataLevel, string> = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' };

export const queueWords = {
  held: '不會自動送出',
  heldHelp: '標「不會自動送出」的，按「編輯」放回輸入框再送。',
  uploading: '附檔還在上傳，傳完再按「排入」。',
  rejected: '有附檔不能附，請移除後再排入。',
  stoppedBack: (count: number) => `停止前排入的 ${String(count)} 則指示已放回輸入框，不會自動送出。已做完的動作不會復原。`,
  stoppedKept: (count: number) => `停止前排入的 ${String(count)} 則指示留在清單裡，不會自動送出。已做完的動作不會復原。`,
  failedBack: '排入的指示沒有送出，已放回輸入框。',
  failedKept: '排入的指示沒有送出，留在清單裡。',
  failedNow: '剛才那則沒有送出，已放到排入清單。',
  occupied: '輸入框還有字、附檔或選好的設定，先送出或清掉。',
  occupiedAgain: '輸入框還有字、附檔或選好的設定，先送出或清掉，再按一次。',
  unavailable: '原本選的設定現在不能用，請重新選再送出。',
  unavailableOption: (words: string) => words + '（現在不能選）',
  hiddenChannel: '看不到的頻道',
  noChannel: '讀不到背景頻道，這則沒有送出。請移除背景或換一個頻道。',
};

const note = z.enum(['files', 'skill', 'unknown', 'data', 'restarted', 'unsure', 'unstarted', 'channel']);
/** What the person has to look at before the text is sent again. */
export type Note = z.infer<typeof note>;
export const noteWords: Record<Note, string> = {
  files: '附檔沒有帶回來，請重新附上再送出。',
  skill: '技能沒有帶回來，請用 /skill 重新指定。',
  unknown: '讀不到原本的設定和附檔，請確認後再送出。',
  data: '現在不能用原本的資料等級，請重新選再送出。',
  restarted: '之後開過新對話，這則會接到新的那段，請確認後再送出。',
  unsure: '之後可能開過新對話，這則會接到最新的那段，請確認後再送出。',
  unstarted: '這則原本要接著前面那則「新對話」問，但那則沒有先送出。直接送不會開新對話，請確認後再送出。',
  channel: queueWords.noChannel,
};
/** Each sentence once. 「讀不到原本的設定和附檔」 already speaks of the attachments. */
export function noteTexts(notes: readonly Note[]): string[] {
  return [...new Set(notes)].filter(item => item !== 'files' || !notes.includes('unknown')).map(item => noteWords[item]);
}

// ---- What is chosen for one message ----

const settings = z.object({
  action: actionLevel.or(z.literal('')), data: dataLevel.or(z.literal('')), channel: z.string(), fresh: z.boolean(),
});
/** '' and false: not chosen. A level that was not chosen is never written as the automatic one. */
export type Settings = z.infer<typeof settings>;
export const noSettings: Settings = { action: '', data: '', channel: '', fresh: false };
const settingsOf = ({ action, data, channel, fresh }: Settings): Settings => ({ action, data, channel, fresh });

const boxState = settings.extend({ notes: note.array(), attached: z.boolean() });
/** What the message box keeps next to its text. `attached`: it had attachments; the files themselves are not kept here. */
export type BoxState = z.infer<typeof boxState>;
export const emptyBox: BoxState = { ...noSettings, notes: [], attached: false };

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
export function readBox(text: string): BoxState {
  return boxState.safeParse(text ? parsed(text) : undefined).data ?? emptyBox;
}
export function writeBox(box: BoxState): string {
  return hasContent('', box) || box.notes.length > 0 ? JSON.stringify(box) : '';
}

/** The one meaning of 「the box has something」: text, an attachment, or any setting that was chosen. */
export function hasContent(text: string, box: Omit<BoxState, 'notes'>): boolean {
  return text.trim() !== '' || box.attached || box.action !== '' || box.data !== '' || box.channel !== '' || box.fresh;
}

export const filledBox = (chosen: Settings, notes: readonly Note[]): BoxState => ({ ...settingsOf(chosen), notes: [...new Set(notes)], attached: false });

/** The box after the person chose something; a sentence that asked for that choice goes. */
export function choose(box: BoxState, change: Partial<Settings>): BoxState {
  return {
    ...box, ...change,
    notes: box.notes.filter(item => item !== 'unknown' && !(item === 'data' && change.data !== undefined)
      && !(item === 'channel' && change.channel !== undefined)
      && !(change.fresh === true && (item === 'restarted' || item === 'unsure' || item === 'unstarted'))),
  };
}

export const channelUsable = (channels: readonly Channel[], id: string) =>
  channels.some(channel => channel.id === id && channel.my_role !== null && !channel.archived);

/** The server leaves out a background it cannot read without saying so: such a message is not sent at all. */
export class ChannelGone extends Error {
  constructor() { super(queueWords.noChannel); }
}

// ---- What is sent ----

export interface Skill { id: string; name: string | null }
/** One message with everything it is sent with; nothing is read from the menus after this was made. */
export interface Outgoing extends Settings {
  body: string;
  files: readonly Pick<Attachment, 'id'>[];
  skill: Skill | null;
}
export function requestOf(message: Outgoing): DmSend {
  const advanced = {
    ...(message.action && { action_level: message.action }), ...(message.data && { data_level: message.data }),
    ...(message.channel && { context: { message_ids: [], source_ids: [], channel_id: message.channel } }),
  };
  return {
    body: message.body, attachment_ids: message.files.map(file => file.id), conversation: message.fresh ? 'new' : 'continue',
    ...(Object.keys(advanced).length > 0 && { advanced }),
    ...(message.skill && { skill_id: message.skill.id }),
  };
}

/** The text that, sent from the box, gives this body and skill again. A body that starts with 「/」 is no command. */
export function boxText({ body, skill }: Pick<Outgoing, 'body' | 'skill'>): string {
  if (skill?.name) return `/skill ${skill.name} ${body}`;
  return body.startsWith('/') ? '/' + body : body;
}

// ---- The queue ----

const queueItem = settings.extend({
  id: z.string(),
  /** As typed, and what is sent for it. */
  typed: z.string(), body: z.string(),
  files: attachmentRecord.array(),
  skill: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
  /** The task that has to end first. */
  waits: z.string().nullable(),
  /** The last message that was read when it was queued. */
  after: z.string().nullable(),
  /** held: only the person sends it, from the box. */
  state: z.enum(['waiting', 'sending', 'held']),
  notes: note.array(),
  /** What it is sent as when it goes out by itself. */
  number: numbered.optional(),
});
export type QueueItem = z.infer<typeof queueItem>;

const heldText = (text: string, at: number): QueueItem => ({
  ...noSettings, id: 'text-' + String(at), typed: text, body: text, files: [], skill: null, waits: null, after: null,
  state: 'held', notes: ['unknown'],
});
/** Text without its settings, or something that cannot be read, stays in sight as a held item. */
export function readQueue(text: string): QueueItem[] {
  if (!text) return [];
  const list = parsed(text);
  if (!Array.isArray(list)) return [heldText(text, 0)];
  return list.map((item: unknown, at) => queueItem.safeParse(item).data ?? heldText(typeof item === 'string' ? item : JSON.stringify(item), at));
}
export const writeQueue = (items: readonly QueueItem[]) => items.length > 0 ? JSON.stringify(items) : '';

export const holdAll = (items: readonly QueueItem[]): QueueItem[] =>
  items.map(item => item.state === 'held' ? item : { ...item, state: 'held' });
export const withNote = (items: readonly QueueItem[], id: string | undefined, added: Note): QueueItem[] =>
  items.map(item => item.id === id ? { ...item, notes: [...item.notes, added] } : item);

/** The queued message whose new conversation this one goes on with. As long as it is in the list it was not sent. */
export function conversationStart(items: readonly QueueItem[], id: string): QueueItem | undefined {
  const at = items.findIndex(item => item.id === id);
  return items[at]?.fresh === false ? items.slice(0, at).findLast(item => item.fresh) : undefined;
}
/** The list after the person took out an item that was not sent. What goes on with its new conversation stays, and says so. */
export const takeOut = (items: readonly QueueItem[], id: string): QueueItem[] =>
  items.filter(item => item.id !== id).map(item => item.state === 'sending' || conversationStart(items, item.id)?.id !== id ? item
    : { ...item, state: 'held', notes: [...item.notes, 'unstarted'] });

/** An upload that waited too long is gone on the server. */
export const dropFiles = (item: QueueItem): QueueItem => ({ ...item, files: [], notes: [...item.notes, 'files'] });

/** The longest message the server takes (dmSend). */
const maxBody = 8000;
/** Another attempt at a task is that task's words and nothing else. */
const alone = (item: QueueItem) => item.fresh || item.files.length > 0 || item.skill !== null || item.number?.again !== undefined;
const sameSettings = (a: Settings, b: Settings) => a.action === b.action && a.data === b.data && a.channel === b.channel;

/** The next items that go out as one message: neighbours with the same settings, as long as they fit. Held ones are passed over. */
export function firstGroup(items: readonly QueueItem[]): QueueItem[] {
  const at = items.findIndex(item => item.state === 'waiting');
  const first = items[at];
  if (!first) return [];
  const group = [first];
  let length = first.body.length;
  for (const item of items.slice(at + 1)) {
    length += 1 + item.body.length;
    if (item.state !== 'waiting' || alone(first) || alone(item) || !sameSettings(first, item) || length > maxBody) break;
    group.push(item);
  }
  return group;
}
export function joinGroup(first: QueueItem, group: readonly QueueItem[] = [first]): Outgoing & { text: string; files: Attachment[] } {
  const rest = group.slice(1);
  return {
    ...settingsOf(first), files: first.files, skill: first.skill, body: group.map(item => item.body).join('\n'),
    text: [first.skill ? boxText(first) : first.typed, ...rest.map(item => item.body)].join('\n'),
  };
}

export type QueueStep = 'wait' | 'send' | 'stopped' | 'gone';
/** What the queue does now. It looks at the tasks its items wait for, not at the newest one. */
export function queueStep(items: readonly QueueItem[], work: {
  status: (taskId: string) => TaskStatus | undefined; gone: ReadonlySet<string>; running: boolean;
}): QueueStep {
  const waiting = items.filter(item => item.state === 'waiting');
  if (waiting.length === 0 || items.some(item => item.state === 'sending')) return 'wait';
  const outcomes = waiting.map(({ waits }) => {
    const status = waits === null ? undefined : work.status(waits);
    if (status) return queueOutcome(status);
    return waits === null || work.gone.has(waits) ? 'gone' : 'keep';
  });
  if (outcomes.includes('restore')) return 'stopped';
  if (outcomes.includes('gone')) return 'gone';
  return outcomes.includes('keep') || work.running ? 'wait' : 'send';
}

/** After a group went out: the rest waits for its task, and what it started itself is not a new conversation to them. */
export function afterSent(items: readonly QueueItem[], sent: ReadonlySet<string>, result: { task: string; message: string; fresh: boolean }): QueueItem[] {
  return items.filter(item => !sent.has(item.id)).map(item => item.state === 'held' ? item
    : { ...item, waits: result.task, after: result.fresh ? result.message : item.after });
}

/** The settings of a queued message in words; only what was chosen. */
export function settingsLine(item: QueueItem, channels: readonly Channel[]): string {
  const channel = channels.find(entry => entry.id === item.channel && channelUsable(channels, entry.id));
  return [
    ...(item.action ? ['動作上限 ' + actionWords[item.action]] : []),
    ...(item.data ? ['資料等級 ' + dataWords[item.data]] : []),
    ...(item.channel ? [channel ? '背景頻道 # ' + channel.name : '背景頻道：' + queueWords.hiddenChannel] : []),
    ...(item.fresh ? ['新對話'] : []),
    ...(item.files.length > 0 ? [`附檔 ${String(item.files.length)} 個`] : []),
  ].join(' · ');
}

// ---- What was read of the conversation ----

type ReadMessage = Pick<DmThreadMessage, 'id' | 'created_at' | 'attachments' | 'context_start'>;
export interface ThreadRead {
  /** Messages whose attachments and conversation start are known. A live event does not say them. */
  seen: ReadonlyMap<string, ReadMessage>;
  /** The newest stretch read without a gap. */
  paged: ReadonlySet<string>;
  /** Sent from here since the last page. */
  sent: ReadonlySet<string>;
}
export const nothingRead: ThreadRead = { seen: new Map(), paged: new Set(), sent: new Set() };

/** A page is the newest messages, without a gap. It joins what was read before only when they touch. */
export function readPage(read: ThreadRead, page: { items: readonly DmThreadMessage[]; has_more: boolean }): ThreadRead {
  const ids = page.items.map(item => item.id);
  const newest = page.items.at(-1)?.created_at ?? '';
  const touches = !page.has_more || ids.some(id => read.paged.has(id));
  return {
    seen: new Map([...read.seen, ...page.items.map(item => [item.id, item] as const)]),
    paged: new Set([...(touches ? read.paged : []), ...ids]),
    sent: new Set([...read.sent].filter(id => (read.seen.get(id)?.created_at ?? '') > newest)),
  };
}
export function readSent(read: ThreadRead, message: ReadMessage): ThreadRead {
  return { ...read, seen: new Map(read.seen).set(message.id, message), sent: new Set(read.sent).add(message.id) };
}

type Shown = readonly Pick<StaffMessage, 'id' | 'role'>[];
/** The newest message on the screen that was read: what a queued message comes after. */
export const lastRead = (read: ThreadRead, shown: Shown) =>
  (shown.findLast(item => read.seen.has(item.id)) ?? shown.findLast(item => item.role === 'user'))?.id ?? null;

/** What to say when a message goes on with the conversation and a new one started after it, or may have (not everything was read). */
export function startedSince(read: ThreadRead, id: string | null, shown: Shown): 'restarted' | 'unsure' | null {
  const order = [...read.seen.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const at = order.findIndex(item => item.id === id);
  if (id === null || at < 0) return 'unsure';
  if (order.slice(at + 1).some(item => item.context_start)) return 'restarted';
  const unread = shown.slice(shown.findIndex(item => item.id === id) + 1).some(item => item.role === 'user' && !read.seen.has(item.id));
  return unread || !(read.paged.has(id) || read.sent.has(id)) ? 'unsure' : null;
}

// ---- Sending a message again ----

export interface Recalled { body: string; settings: Settings; skill: Skill | null; notes: Note[] }
/**
 * What a message was sent with, from its own task and never from the menus. With notes it does not go out on its own.
 * `handoff` is what applied when it was sent; `action_ceiling` and `data_level` of the task may go up while it runs.
 */
export function recall(item: Pick<StaffMessage, 'id' | 'body'>, task: AgentTask, read: ThreadRead, shown: Shown): Recalled {
  const seen = read.seen.get(item.id);
  const { action_level_chosen: chosen, skill_id: skill } = task;
  const told = chosen !== undefined && skill !== undefined;
  const limit = task.handoff.action_level;
  const fresh = seen?.context_start === true;
  const since = fresh ? null : startedSince(read, item.id, shown);
  return {
    body: item.body,
    // Not chosen and A0: sent as A0, because the automatic limit may be higher now.
    settings: {
      action: !told || chosen || limit === 'A0' ? limit : '', data: task.handoff.data_level,
      channel: task.handoff.context.channel_id ?? '', fresh,
    },
    skill: skill ? { id: skill, name: null } : null,
    notes: [
      ...(told && seen ? [] : ['unknown' as const]), ...(seen?.attachments?.length ? ['files' as const] : []), ...(since ? [since] : []),
    ],
  };
}
