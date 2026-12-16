import { sql } from 'kysely';
import type { NotificationKind } from '@brain-ripple/contracts/notifications';
import { errorCode } from './attachment-retention.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import { withSystemTenant } from './db.ts';
import type { DbTransaction, openDb } from './db.ts';
import type { StaffWriter } from './notifications.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;

export const notificationDigestQueue = 'notification-digest';
/** Daily at 09:00 (the scheduler's zone, Asia/Taipei). */
export const notificationDigestCron = '0 9 * * *';
/** Records per company per run: br_notification_due never returns more. */
export const notificationDigestLimit = 1000;

/** One line per kind (初稿; product design polishes). Only kinds that reach a digest have their own words. */
const digestLines: Partial<Record<NotificationKind, string>> = {
  'dispatch.transfer_asked_origin': '你申請的轉交在等決定',
  'dispatch.transfer_decided': '你申請的轉交有結果了',
  'dispatch.transfer_approved': '派工卡已轉交給別人',
  'dispatch.overdue_origin': '你在等的派工卡逾期了',
};

/** The digest message of one person: counts by kind and where to look; `more` records wait for the next digest. */
export function digestText(counts: ReadonlyMap<string, number>, more: number) {
  const lines = [...counts].map(([kind, count]) =>
    '・' + (digestLines[kind as NotificationKind] ?? '其他通知') + '：' + String(count) + ' 則');
  return ['今天的通知摘要：', ...lines, '到「我在等」查看。', ...(more > 0 ? ['還有 ' + String(more) + ' 筆，下次摘要再列。'] : [])]
    .join('\n');
}

export interface DigestResult { tenants: number; people: number; records: number; failed: number }

export class NotificationDigest {
  private readonly db: Db;
  private readonly staff: StaffWriter;
  private readonly log: Log;
  private readonly now: () => Date;

  constructor(db: Db, staff: StaffWriter, options: { log?: Log; now?: () => Date } = {}) {
    this.db = db;
    this.staff = staff;
    this.log = options.log ?? ((message) => { console.warn(message); });
    this.now = options.now ?? (() => new Date());
  }

  async start(scheduler: SweepScheduler) {
    await scheduler.work(notificationDigestQueue, async () => {
      const { failed } = await this.digestAll();
      if (failed > 0) throw new Error('notification digest failed in ' + String(failed) + ' workspace(s)');
    });
    await scheduler.schedule(notificationDigestQueue, notificationDigestCron, {}, 'digest');
  }

  /** One run: every company, records created before the run started (a record made during the run waits a day). */
  async digestAll(): Promise<DigestResult> {
    const before = this.now();
    // Every company (the app reads "organization" ids; ids only, nothing else leaves the row).
    const tenants = (await sql<{ id: string }>`select id from "organization" order by id`.execute(this.db)).rows;
    const result: DigestResult = { tenants: tenants.length, people: 0, records: 0, failed: 0 };
    for (const { id: tenantId } of tenants) {
      try {
        const done = await this.digestTenant(tenantId, before);
        result.people += done.people;
        result.records += done.records;
      } catch (error) {
        result.failed += 1;
        this.log('[notifications] digest failed in a workspace (' + errorCode(error) + ')');
      }
    }
    return result;
  }

  /** One company in one transaction, as the system: what was due before `before`. */
  digestTenant(tenantId: string, before: Date) {
    return withSystemTenant(this.db, tenantId, (tx) => this.digest(tx, tenantId, before));
  }

  /** Lock what is due, tell each person still a member once, mark it all sent. */
  private async digest(tx: DbTransaction, tenantId: string, before: Date) {
    const due = (await sql<{ id: string; recipient_id: string; kind: string }>`select id, recipient_id, kind
      from br_notification_due(${before}, ${notificationDigestLimit})`.execute(tx)).rows;
    if (due.length === 0) return { people: 0, records: 0 };
    const byPerson = new Map<string, Map<string, number>>();
    for (const row of due) {
      const counts = byPerson.get(row.recipient_id) ?? new Map<string, number>();
      counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
      byPerson.set(row.recipient_id, counts);
    }
    const marked = (await sql<{ count: number }>`select br_mark_digested(${due.map((row) => row.id)}::text[]) as count`
      .execute(tx)).rows[0]?.count ?? 0;
    // What is still due after this run's 1,000, per person: the message says how many wait (still as the system).
    const waiting = new Map<string, number>();
    if (due.length >= notificationDigestLimit) {
      const rest = (await sql<{ recipient_id: string }>`select recipient_id
        from br_notification_due(${before}, ${notificationDigestLimit})`.execute(tx)).rows;
      for (const row of rest) waiting.set(row.recipient_id, (waiting.get(row.recipient_id) ?? 0) + 1);
    }
    // Someone who left the workspace gets no message; their records are marked all the same, so they do not pile up.
    const members = new Set((await sql<{ user_id: string }>`select "userId" as user_id from "member"
      where "organizationId" = ${tenantId} and "userId" = any(${[...byPerson.keys()]}::text[])`.execute(tx)).rows
      .map((row) => row.user_id));
    let people = 0;
    for (const [recipient, counts] of byPerson) {
      if (!members.has(recipient)) continue;
      // staff_messages are the owner's (RLS): write as the recipient, then back to the system (schedules.ts tell).
      await sql`select set_config('app.user_id', ${recipient}, true)`.execute(tx);
      try {
        const more = waiting.get(recipient) ?? 0;
        await this.staff.staffSay(tx, { tenantId, userId: recipient }, 'staff', digestText(counts, more), {},
          { digest: { counts: [...counts].map(([kind, count]) => ({ kind: kind as NotificationKind, count })), more } });
      } finally {
        await sql`select set_config('app.user_id', '', true)`.execute(tx);
      }
      people += 1;
    }
    return { people, records: marked };
  }
}
