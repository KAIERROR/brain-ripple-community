import { sql } from 'kysely';
import type { SyncedType } from './authz.ts';
import { withSystemTenant } from './db.ts';
import type { openDb } from './db.ts';

/** A permission change that waits for the permission service for longer than this is late. */
export const lateAfterMs = 5 * 60 * 1000;
export const lateLookMs = 30_000;

interface Waiting { type: SyncedType; confirmed: string; since: number }
type Rows = { object_type: SyncedType; object_id: string; synced_version: string; age_ms: number }[];

/**
 * Which permission changes the permission service has not confirmed for a long time. It only reads Postgres, so it also
 * answers while the permission service does not. A row's own time is the time of its newest change, so a channel that
 * changes often would never look late: `look` remembers since when nothing of an object was confirmed.
 */
export class LateChanges {
  private readonly waiting = new Map<string, Map<string, Waiting>>();
  private readonly told = new Set<string>();
  private known: boolean | undefined;
  private readonly syncDb: () => ReturnType<typeof openDb>;
  private readonly log: (message: string) => void;
  private readonly now: () => number;

  constructor(syncDb: () => ReturnType<typeof openDb>, log: (message: string) => void, now: () => number) {
    this.syncDb = syncDb;
    this.log = log;
    this.now = now;
  }

  /** Reads what waits. Never throws: a read that fails leaves the last answer, and `health` says that it is not known. */
  async look(tenantId: string) {
    let rows: Rows;
    try {
      rows = await withSystemTenant(this.syncDb(), tenantId, async (tx) => (await sql<Rows[number]>`
        select object_type, object_id, synced_version,
          (extract(epoch from clock_timestamp() - updated_at) * 1000)::float8 as age_ms
        from authz_sync where tenant_id = ${tenantId} and synced_version < version`.execute(tx)).rows);
    } catch {
      this.known = false;
      this.log('[authz] could not read which permission changes wait');
      return;
    }
    this.known = true;
    const now = this.now(), before = this.waiting.get(tenantId);
    this.waiting.set(tenantId, new Map(rows.map((row) => {
      const key = row.object_type + ' ' + row.object_id, since = now - Math.max(0, row.age_ms), last = before?.get(key);
      return [key, { type: row.object_type, confirmed: row.synced_version,
        since: last?.confirmed === row.synced_version ? Math.min(last.since, since) : since }];
    })));
    this.tell(tenantId);
  }

  /** How many changes are late, and since when the oldest of them waits. */
  late(tenantId: string) {
    const late = this.lateOf(tenantId);
    if (late.length === 0) return { count: 0, since: null };
    const oldest = Math.min(...late.map((change) => change.since));
    return { count: late.length, since: new Date(Date.now() - (this.now() - oldest)) };
  }

  /** For the operator's check on the server itself, which asks for no sign-in: no numbers and no names. */
  health(): 'ok' | 'late' | 'unknown' {
    if (!this.known) return 'unknown';
    return [...this.waiting.keys()].some((tenantId) => this.lateOf(tenantId).length > 0) ? 'late' : 'ok';
  }

  private lateOf(tenantId: string) {
    return [...this.waiting.get(tenantId)?.values() ?? []].filter((change) => this.now() - change.since >= lateAfterMs);
  }

  /** One line when changes become late and one when none is any more. */
  private tell(tenantId: string) {
    const late = this.lateOf(tenantId), isLate = late.length > 0;
    if (isLate === this.told.has(tenantId)) return;
    if (!isLate) {
      this.told.delete(tenantId);
      this.log('[authz] no permission change is late any more');
      return;
    }
    this.told.add(tenantId);
    this.log('[authz] permission changes wait for more than 5 minutes: ' + countsOf(late));
  }
}

/** 「channel 1, kb_doc 3」: how many of each type, no ids. */
export function countsOf(objects: readonly { type: SyncedType }[]) {
  const counts = new Map<SyncedType, number>();
  for (const { type } of objects) counts.set(type, (counts.get(type) ?? 0) + 1);
  return [...counts].map(([type, count]) => type + ' ' + String(count)).join(', ');
}
