import { sql } from 'kysely';
import { errorCode } from './attachment-retention.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import { sharedSyncDb, withSystemTenant } from './db.ts';
import type { openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;

export const kbImportPreviewRetentionQueue = 'kb-import-preview-retention';
export const kbImportPreviewRetentionCron = '59 3 * * *';

/** Deletes import previews that were closed, or ran out, more than 7 days ago. What was confirmed stays in the audit. */
export class KbImportPreviewRetention {
  private readonly db: Db;
  private readonly log: Log;
  private readonly ownSyncDb: Db | undefined;

  constructor(db: Db, log: Log = (message) => { console.warn(message); }, syncDb?: Db) {
    this.db = db;
    this.log = log;
    this.ownSyncDb = syncDb;
  }

  async start(scheduler: SweepScheduler) {
    // A run with a failed workspace ends as failed, so pg-boss shows it.
    await scheduler.work(kbImportPreviewRetentionQueue, async () => {
      const { failed } = await this.sweep();
      if (failed > 0) throw new Error('import preview purge failed in ' + String(failed) + ' workspace(s)');
    });
    await scheduler.schedule(kbImportPreviewRetentionQueue, kbImportPreviewRetentionCron, {}, 'sweep');
  }

  /** One pass over every workspace that has a preview past the keep time. */
  async sweep(): Promise<{ deleted: number; failed: number }> {
    const tenants = (await sql<{ tenant_id: string }>`select br_kb_import_preview_tenants() as tenant_id`
      .execute(this.ownSyncDb ?? sharedSyncDb())).rows;
    const result = { deleted: 0, failed: 0 };
    for (const { tenant_id: tenantId } of tenants) {
      try {
        result.deleted += await withSystemTenant(this.db, tenantId, async (tx) => Number((await sql<{ deleted: string }>`
          select br_kb_delete_closed_import_previews() as deleted`.execute(tx)).rows[0].deleted));
      } catch (error) {
        result.failed += 1;
        this.log('[kb] import preview purge failed in ' + tenantId + ' (' + errorCode(error) + '); kept for the next run');
      }
    }
    return result;
  }
}
