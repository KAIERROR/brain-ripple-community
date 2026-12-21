import { sql } from 'kysely';
import { errorCode } from './attachment-retention.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import { sharedSyncDb, withSystemTenant } from './db.ts';
import type { openDb } from './db.ts';
import { lockSources } from './kb.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;

export const kbPersonalRetentionQueue = 'kb-personal-retention';
export const kbPersonalRetentionCron = '53 3 * * *';

/** Publishes deleted documents to OpenFGA (KbService.pushSettings). */
export type KbPush = (tenantId: string, objects: readonly { type: 'kb_doc'; id: string }[]) => Promise<void>;

export class KbPersonalRetention {
  private readonly db: Db;
  private readonly audit: Audit;
  private readonly push: KbPush;
  private readonly log: Log;
  private readonly ownSyncDb: Db | undefined;

  constructor(db: Db, audit: Audit, push: KbPush, log: Log = (message) => { console.warn(message); }, syncDb?: Db) {
    this.db = db;
    this.audit = audit;
    this.push = push;
    this.log = log;
    this.ownSyncDb = syncDb;
  }

  private get syncDb(): Db {
    return this.ownSyncDb ?? sharedSyncDb();
  }

  async start(scheduler: SweepScheduler) {
    // A run with a failed workspace ends as failed, so pg-boss shows it.
    await scheduler.work(kbPersonalRetentionQueue, async () => {
      const { failed } = await this.sweep();
      if (failed > 0) throw new Error('personal space purge failed in ' + String(failed) + ' workspace(s)');
    });
    await scheduler.schedule(kbPersonalRetentionQueue, kbPersonalRetentionCron, {}, 'sweep');
  }

  /** One pass over every workspace with a frozen personal space past the keep time. */
  async sweep(): Promise<{ tenants: number; spaces: number; docs: number; failed: number }> {
    const tenants = (await sql<{ tenant_id: string }>`select br_kb_personal_purge_tenants() as tenant_id`.execute(this.syncDb)).rows;
    const result = { tenants: tenants.length, spaces: 0, docs: 0, failed: 0 };
    for (const { tenant_id: tenantId } of tenants) {
      try {
        const deleted = await withSystemTenant(this.db, tenantId, async (tx) => {
          await lockSources(tx, tenantId);
          const due = (await sql<{ space_id: string; doc_count: string }>`select space_id, doc_count
            from br_kb_due_personal_spaces()`.execute(tx)).rows;
          const ids: string[] = [];
          for (const space of due) {
            await this.audit.record(tx, {
              tenantId, actorId: null, action: 'kb.personal_space_purged',
              metadata: { space_id: space.space_id, doc_count: Number(space.doc_count) },
            });
            const rows = (await sql<{ doc_id: string }>`select doc_id from br_kb_purge_personal_space(${space.space_id})`
              .execute(tx)).rows;
            ids.push(...rows.map((row) => row.doc_id));
          }
          return { spaces: due.length, ids };
        });
        result.spaces += deleted.spaces;
        result.docs += deleted.ids.length;
        if (deleted.ids.length > 0) await this.push(tenantId, deleted.ids.map((id) => ({ type: 'kb_doc' as const, id })));
      } catch (error) {
        result.failed += 1;
        this.log('[kb] personal space purge failed in ' + tenantId + ' (' + errorCode(error) + '); kept for the next run');
      }
    }
    if (result.docs > 0) this.log('[kb] emptied ' + String(result.spaces) + ' frozen personal spaces (' + String(result.docs) + ' documents)');
    return result;
  }
}
