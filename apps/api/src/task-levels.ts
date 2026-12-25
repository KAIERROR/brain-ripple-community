import { sql } from 'kysely';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { DbSession, DbTransaction } from './db.ts';
import type { Audit } from './audit-port.ts';

export type ContextNote = 'agent_level' | 'asker_level';

export const contextNoteText: Record<ContextNote, string> = {
  agent_level: '這次只帶了你這一則訊息，沒有帶前面的討論（這個 Agent 不能讀機密資料）。',
  asker_level: '這次只帶了你這一則訊息，沒有帶前面的討論（你的身分讀不到機密資料）。',
};

const higher = (left: DataLevel, right: DataLevel) => dataLevelRank[right] > dataLevelRank[left] ? right : left;

/** The levels a new task is stored with: `other` from everything but the thread, `thread` the thread's own. */
export function initialLevels(other: DataLevel, thread?: DataLevel | null) {
  if (!thread) return { data_level: other, summary_level: null, thread_level: null };
  return { data_level: higher(other, thread), summary_level: other, thread_level: thread };
}

/** The level channelSummary goes by: summary_level when the task carries a thread, else data_level. */
export function summaryLevel(task: { data_level: DataLevel; summary_level?: DataLevel | null }) {
  return task.summary_level ?? task.data_level;
}

interface LevelRow {
  id: string; data_level: DataLevel; summary_level?: DataLevel | null; kb_level?: DataLevel | null; drive_touched?: boolean;
  kb_read?: boolean;
  limited_touched?: boolean;
  people_touched?: boolean;
  local_notes_read?: boolean;
}
/** What was read: the knowledge base, Google Drive or a shared table. */
export type LevelRaiseCause = 'kb' | 'drive' | 'table';
interface LevelRaiseAudit { audit: Audit; cause: LevelRaiseCause; actorId: string }

/**
 * Raises a task's levels (never lowers them). `level`: from any source but the task's own thread (the knowledge base,
 * Drive, a shared table, a claim's references and knowledge): data_level and summary_level both rise. `thread`: the
 * thread's level at a claim: data_level only. `kb` also raises kb_level by `level`; `kbRead` marks kb_read (what was read
 * is the knowledge base itself), `drive` marks drive_touched, and `limited` marks limited_touched, also when no level
 * changes. `people` (the task looked colleagues or channels up for a change draft) marks people_touched and
 * limited_touched. The caller holds the task's row lock (a claim's skip-locked pick, or readTaskRow with lock); the row object
 * is updated too. `localNotes` marks local_notes_read, also when nothing else changes.
 */
export async function raiseTaskLevel(tx: DbTransaction, session: DbSession, task: LevelRow, raise: {
  level?: DataLevel | undefined; thread?: DataLevel | null | undefined; kb?: boolean; kbRead?: boolean; drive?: boolean;
  limited?: boolean; people?: boolean; readAudit?: LevelRaiseAudit;
  localNotes?: boolean;
}) {
  const other = raise.level ?? 'public';
  const data = higher(higher(task.data_level, other), raise.thread ?? 'public');
  const summary = task.summary_level ? higher(task.summary_level, other) : null;
  const kbLevel = raise.kb && raise.level ? (task.kb_level ? higher(task.kb_level, raise.level) : raise.level) : task.kb_level ?? null;
  const drive = (task.drive_touched ?? false) || (raise.drive ?? false);
  const kbRead = (task.kb_read ?? false) || (raise.kbRead ?? false);
  const people = (task.people_touched ?? false) || (raise.people ?? false);
  const limited = (task.limited_touched ?? false) || (raise.limited ?? false) || people;
  const localNotes = (task.local_notes_read ?? false) || (raise.localNotes ?? false);
  if (data === task.data_level && summary === (task.summary_level ?? null) && kbLevel === (task.kb_level ?? null)
    && drive === (task.drive_touched ?? false) && kbRead === (task.kb_read ?? false)
    && limited === (task.limited_touched ?? false) && people === (task.people_touched ?? false)
    && localNotes === (task.local_notes_read ?? false)) return;
  await sql`update agent_tasks set data_level = ${data}, summary_level = ${summary}, kb_level = ${kbLevel},
      drive_touched = drive_touched or ${drive}, kb_read = kb_read or ${kbRead}, limited_touched = limited_touched or ${limited},
      people_touched = people_touched or ${people}, local_notes_read = local_notes_read or ${localNotes}
    where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx);
  if (raise.readAudit && data !== task.data_level) {
    await raise.readAudit.audit.record(tx, {
      tenantId: session.tenantId, actorId: raise.readAudit.actorId, action: 'task.level_raised', objectId: task.id,
      metadata: { from: task.data_level, to: data, cause: raise.readAudit.cause },
    });
  }
  task.data_level = data;
  task.summary_level = summary;
  task.kb_level = kbLevel;
  task.drive_touched = drive;
  task.kb_read = kbRead;
  task.limited_touched = limited;
  task.people_touched = people;
  task.local_notes_read = localNotes;
}

