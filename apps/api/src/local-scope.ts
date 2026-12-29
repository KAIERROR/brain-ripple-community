import { createHmac } from 'node:crypto';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { DbSession, DbTransaction } from './db.ts';

export const localKeyDomain = 'brain-ripple/local-key/v1:';
const localTiers = new Set(['core', 'inner', 'outer']);

export function localKey(pepper: string, tenantId: string, userId: string) {
  return 'lk_' + createHmac('sha256', pepper).update(localKeyDomain + tenantId + ':' + userId).digest('hex').slice(0, 32);
}

interface LocalTask {
  id: string; agent_id: string; origin_user_id: string; request_id: string; origin?: string;
  kb_level?: DataLevel | null; drive_touched?: boolean;
  handoff: { entry?: { kind: string; agent_id?: string } | undefined };
}

interface LocalOptions {
  pepper: string; attachmentRetentionDays: number | null;
  /** This claim's final data level (the task's level after its context and knowledge). */
  dataLevel: DataLevel;
  /** Whether the asker may read a level right now (Orchestrator.mayRead). */
  mayRead: (level: DataLevel) => Promise<boolean>;
}

export async function localClaim(tx: DbTransaction, session: DbSession, task: LocalTask,
  agent: { kind: string; owner_id: string }, options: LocalOptions) {
  const entryAgent = task.handoff.entry?.agent_id;
  if (!entryAgent || !await isLocal(tx, session, task, agent)) return { local: false as const };
  // The asker's own message that started this request, in this DM. None (e.g. unreadable) = not local.
  const asked = (await sql<{ id: string }>`select m.id from staff_messages m
    where m.tenant_id = ${session.tenantId} and m.owner_id = ${session.userId} and m.agent_id = ${entryAgent}
      and m.request_id = ${task.request_id} and m.role = 'user' order by m.created_at, m.id limit 1`.execute(tx)).rows.at(0);
  if (!asked) return { local: false as const };
  // The current context of the DM: its latest 「＋ 新對話」 up to this request, else the agent.
  // Timestamps are compared in SQL (a JS Date drops the microseconds).
  const at = (id: string) => sql`(select s.created_at from staff_messages s where s.tenant_id = ${session.tenantId} and s.id = ${id})`;
  const start = (await sql<{ id: string }>`select m.id from staff_messages m
    where m.tenant_id = ${session.tenantId} and m.owner_id = ${session.userId} and m.agent_id = ${entryAgent}
      and m.role = 'user' and m.context_start and m.created_at <= ${at(asked.id)}
    order by m.created_at desc, m.id desc limit 1`.execute(tx)).rows.at(0);
  const fresh = await belowConversation(tx, session, task, entryAgent, start ? at(start.id) : null, at(asked.id), options);
  return {
    local: true as const,
    local_key: localKey(options.pepper, session.tenantId, session.userId),
    local_agent: agent.kind === 'staff' ? 'staff' as const : 'personal' as const,
    conversation_id: fresh ? asked.id : start?.id ?? entryAgent,
    attachment_retention_days: options.attachmentRetentionDays,
  };
}

/** K-2 + K-3. Fail closed: any missing piece is false. */
async function isLocal(tx: DbTransaction, session: DbSession, task: LocalTask, agent: { kind: string; owner_id: string }) {
  // A schedule's run is not local, also after its owner adds an instruction: a message of theirs under its request.
  if (task.origin !== 'person') return false;
  if (task.origin_user_id !== session.userId || task.handoff.entry?.kind !== 'agent_dm') return false;
  if ((agent.kind !== 'personal' && agent.kind !== 'staff') || agent.owner_id !== session.userId) return false;
  return localTierNow(tx);
}

async function tierNow(tx: DbTransaction) {
  return (await sql<{ tier: string | null }>`select br_tier() as tier`.execute(tx)).rows.at(0)?.tier ?? null;
}

async function localTierNow(tx: DbTransaction) {
  const tier = await tierNow(tx);
  return tier !== null && localTiers.has(tier);
}

/** One of the two keys, from one read of the tier; neither for somebody who is no longer a member. */
export async function heartbeatLocalKey(tx: DbTransaction, session: DbSession, pepper: string) {
  const tier = await tierNow(tx);
  if (tier === null) return {};
  const key = localKey(pepper, session.tenantId, session.userId);
  return localTiers.has(tier) ? { local_key: key } : { local_key_off: key };
}

const levelsUp: readonly DataLevel[] = ['public', 'internal', 'confidential', 'secret'];
const above = (level: DataLevel, than: DataLevel | null) => than === null || dataLevelRank[level] > dataLevelRank[than];

async function belowConversation(tx: DbTransaction, session: DbSession, task: LocalTask, entryAgent: string,
  from: RawBuilder<unknown> | null, until: RawBuilder<unknown>, options: LocalOptions) {
  const read = (await sql<{ data_level: DataLevel; kb_level: DataLevel | null; drive_touched: boolean }>`
    select distinct t.data_level, t.kb_level, t.drive_touched from agent_tasks t
    where t.tenant_id = ${session.tenantId} and t.id <> ${task.id} and t.request_id in (select m.request_id from staff_messages m
      where m.tenant_id = ${session.tenantId} and m.owner_id = ${session.userId} and m.agent_id = ${entryAgent}
        and m.role = 'user' and m.request_id is not null and m.created_at <= ${until}
        ${from ? sql`and m.created_at >= ${from}` : sql``})`.execute(tx)).rows;
  const top = (values: (DataLevel | null)[]) => levelsUp.findLast((level) => values.includes(level)) ?? null;
  const data = top(read.map((row) => row.data_level));
  const kb = top(read.map((row) => row.kb_level));
  const drive = read.some((row) => row.drive_touched);
  if (data && above(data, options.dataLevel)) return true;
  if (kb && above(kb, task.kb_level ?? null)) return true;
  if (drive && !task.drive_touched) return true;
  for (const level of [data, kb, drive ? 'confidential' as const : null]) {
    if (level && !await options.mayRead(level)) return true;
  }
  return false;
}

export type LocalTarget =
  | { kind: 'agent'; agent: { kind: string; owner_id: string } }
  | { kind: 'person'; userId: string };
export type LocalRefusal = 'handoff_other_agent' | 'handoff_other_agent_notes' | 'channel' | 'other_person';

/**
 * Which Agent or person a local_touched task's result may not go to. Null = allowed (the asker's own agents, the asker). A
 * task that looked people up (people_touched) is stricter: its result goes to the asker alone, not to another of their
 * Agents either. It does not read local_notes_read, so it stays in this file: elsewhere use localHandoffRefusal,
 * localChannelRefusal or touchedLocal.
 */
function localTouchedRefusal(task: { local_touched?: boolean; people_touched?: boolean; origin_user_id: string },
  target: LocalTarget): LocalRefusal | null {
  if (!task.local_touched && !task.people_touched) return null;
  if (target.kind === 'person') return target.userId === task.origin_user_id ? null : 'other_person';
  const own = (target.agent.kind === 'personal' || target.agent.kind === 'staff') && target.agent.owner_id === task.origin_user_id;
  return own && !task.people_touched ? null : 'handoff_other_agent';
}

/**
 * May this task be handed to this Agent? As for a local_touched task, only to the asker's own, also when it was given words
 * of such a task: a note, a table, an earlier message or a card (local_notes_read). With that mark, a task also shows a general
 * status only in a channel (channelSummary) and writes to the asker's personal tables only (tables-agent refuseWider). It
 * writes no note on a parent work item, and the work item of a card it makes has a fixed title (dispatch-bridge).
 */
export function localHandoffRefusal(task: { local_touched?: boolean; people_touched?: boolean; local_notes_read?: boolean;
  origin_user_id: string }, agent: { kind: string; owner_id: string }): LocalRefusal | null {
  const refused = localTouchedRefusal(task, { kind: 'agent', agent });
  if (refused || !task.local_notes_read) return refused;
  const run = { local_touched: true, origin_user_id: task.origin_user_id };
  return localTouchedRefusal(run, { kind: 'agent', agent }) === null ? null : 'handoff_other_agent_notes';
}

/** Is this reader (`user:…` or `agent:…`) the asker, or an Agent of theirs alone? An Agent the session cannot see is not. */
export async function askersOwn(tx: DbTransaction, tenantId: string, asker: string, reader: string) {
  const [kind, id] = [reader.slice(0, reader.indexOf(':')), reader.slice(reader.indexOf(':') + 1)];
  const run = { local_touched: true, origin_user_id: asker };
  if (kind === 'user') return localTouchedRefusal(run, { kind: 'person', userId: id }) === null;
  const agent = (await sql<{ kind: string; owner_id: string }>`select kind, owner_id from agents where tenant_id = ${tenantId}
    and id = ${id}`.execute(tx)).rows.at(0);
  return agent !== undefined && localTouchedRefusal(run, { kind: 'agent', agent }) === null;
}

/** The two marks of what a task had from the asker's own computer (agent_tasks). */
interface LocalMarks { local_touched?: boolean; local_notes_read?: boolean }

/**
 * Did this task use files on the asker's computer (local_touched), or was it given words of a run that did: a note, a
 * table, an earlier message or a card (local_notes_read)? Either way, its own words go to the asker and the asker's own
 * Agents only.
 * Code outside this file decides on the marks with this, not with local_touched alone: ESLint br/local-marks reports a
 * decision on local_touched alone there. Other decisions on these marks are made in this file, each saying what it does
 * with both.
 */
export function touchedLocal(task: LocalMarks) {
  return (task.local_touched ?? false) || (task.local_notes_read ?? false);
}

/**
 * May this task put something in a channel? 'channel' = no.
 * - 'words', the task's own words (a question, an answer, a title, a result): refused after either mark (touchedLocal).
 *   This is the question to ask before any of a task's own words go to a channel.
 * - 'status', a line of fixed words (waiting, done, where to look): refused only after files on the asker's computer. A
 *   task given words of such a run shows such a line, and the caller shows it nothing else (Orchestrator.channelSummary).
 * A task that looked people up (people_touched) puts neither in a channel.
 */
export function localChannelRefusal(task: LocalMarks & { people_touched?: boolean }, what: 'words' | 'status'): 'channel' | null {
  if (task.people_touched) return 'channel';
  if (what === 'status') return task.local_touched ? 'channel' : null;
  return touchedLocal(task) ? 'channel' : null;
}

/**
 * Does this task make no dispatch card at all (dispatch-bridge)? Only after files on the asker's computer. A task given
 * words of such a run (local_notes_read) makes one, but only when the card's readers are the asker and the asker's own
 * Agents (dispatch-bridge asks onlyAskers for it); the card keeps the mark for a run given these words later, and the work
 * item, listed to more people, has a fixed title. Writing on a card is decided on both marks (touchedLocal).
 */
export function localCardLimit(task: LocalMarks) {
  return task.local_touched ?? false;
}

