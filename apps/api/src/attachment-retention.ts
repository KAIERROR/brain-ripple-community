import { sql } from 'kysely';
import { attachmentRetentionDefaultDays, attachmentRetentionMaxDays } from '@brain-ripple/contracts/attachments';
import type { Audit } from './audit-port.ts';
import { sharedSyncDb, withSession, withSystemTenant } from './db.ts';
import type { DbSession, openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;

export const attachmentSweepQueue = 'attachment-sweep';
/** Hourly; minute 17 keeps it away from the on-the-hour jobs. */
export const attachmentSweepCron = '17 * * * *';
export const departedDmFileQueue = 'departed-dm-files';
/** Daily at 03:41, away from the hourly sweep's minute 17. */
export const departedDmFileCron = '41 3 * * *';
export function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unknown';
}
export type MemberPurgeReason = 'member_left' | 'member_request';
const userIdPattern = /^[a-z]+_[A-Za-z0-9_-]{4,64}$/;

/** The scheduler (scheduler.ts) as far as the sweep needs it. */
export interface SweepScheduler {
  work(queue: string, handler: () => Promise<unknown>): Promise<unknown>;
  schedule(queue: string, cron: string, data: object, key: string): Promise<void>;
}

export function attachmentRetentionDays(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return attachmentRetentionDefaultDays;
  const days = /^\d{1,4}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!(days >= 1 && days <= attachmentRetentionMaxDays)) {
    throw new Error('ATTACHMENT_RETENTION_DAYS must be a whole number of days from 1 to ' + String(attachmentRetentionMaxDays));
  }
  return days;
}

export interface SweepResult { tenants: number; unsent: number; retention: number; failed: number }

export class AttachmentRetention {
  private readonly db: Db;
  private readonly audit: Audit;
  private readonly retentionDays: number;
  private readonly log: Log;
  private readonly ownSyncDb: Db | undefined;

  constructor(db: Db, audit: Audit, options: { retentionDays: number; log?: Log; syncDb?: Db }) {
    this.db = db;
    this.audit = audit;
    this.ownSyncDb = options.syncDb;
    this.retentionDays = options.retentionDays;
    this.log = options.log ?? ((message) => { console.warn(message); });
  }

  private get syncDb(): Db {
    return this.ownSyncDb ?? sharedSyncDb();
  }

  async start(scheduler: SweepScheduler) {
    await scheduler.work(attachmentSweepQueue, () => this.sweepHourly());
    await scheduler.schedule(attachmentSweepQueue, attachmentSweepCron, {}, 'sweep');
    // A run with a failed workspace ends as failed, so pg-boss shows it (not a success with a log line only).
    await scheduler.work(departedDmFileQueue, async () => {
      const { failed } = await this.sweepDeparted();
      if (failed > 0) throw new Error('departed DM file sweep failed in ' + String(failed) + ' workspace(s)');
    });
    await scheduler.schedule(departedDmFileQueue, departedDmFileCron, {}, 'sweep');
  }

  async sweepHourly() {
    const failures: string[] = [];
    try {
      const { failed } = await this.sweep();
      if (failed > 0) failures.push('Agent attachment sweep failed in ' + String(failed) + ' workspace(s)');
    } catch (error) {
      this.log('[attachments] Agent attachment sweep failed (' + errorCode(error) + '); DM files are still swept');
      failures.push('Agent attachment sweep failed (' + errorCode(error) + ')');
    }
    try {
      const { failed } = await this.sweepDmFiles();
      if (failed > 0) failures.push('DM file sweep failed in ' + String(failed) + ' workspace(s)');
    } catch (error) {
      this.log('[attachments] DM file sweep failed (' + errorCode(error) + ')');
      failures.push('DM file sweep failed (' + errorCode(error) + ')');
    }
    try {
      const { failed } = await this.sweepChannelFiles();
      if (failed > 0) failures.push('channel file sweep failed in ' + String(failed) + ' workspace(s)');
    } catch (error) {
      this.log('[attachments] channel file sweep failed (' + errorCode(error) + ')');
      failures.push('channel file sweep failed (' + errorCode(error) + ')');
    }
    if (failures.length > 0) throw new Error(failures.join('; '));
  }

  async sweepChannelFiles(): Promise<{ tenants: number; unsent: number; failed: number }> {
    const tenants = (await sql<{ tenant_id: string }>`select br_channel_file_sweep_tenants() as tenant_id`
      .execute(this.db)).rows;
    const result = { tenants: tenants.length, unsent: 0, failed: 0 };
    for (const { tenant_id: tenantId } of tenants) {
      try {
        result.unsent += await withSystemTenant(this.db, tenantId, async (tx) => {
          const files = Number((await sql<{ files: string }>`select br_purge_channel_files() as files`.execute(tx)).rows[0].files);
          if (files > 0) {
            await this.audit.record(tx, { tenantId, actorId: null, action: 'attachment.purged',
              metadata: { reason: 'unsent_expired', files } });
          }
          return files;
        });
      } catch (error) {
        result.failed += 1;
        this.log('[attachments] channel file sweep failed in ' + tenantId + ' (' + errorCode(error) + '); kept for the next run');
      }
    }
    if (result.unsent > 0) this.log('[attachments] swept ' + String(result.unsent) + ' unsent channel files');
    return result;
  }

  async sweepDmFiles(): Promise<{ tenants: number; unsent: number; retention: number; failed: number }> {
    const tenants = (await sql<{ tenant_id: string }>`select br_dm_file_sweep_tenants() as tenant_id`.execute(this.syncDb)).rows;
    const result = { tenants: tenants.length, unsent: 0, retention: 0, failed: 0 };
    for (const { tenant_id: tenantId } of tenants) {
      try {
        const done = await withSystemTenant(this.db, tenantId, async (tx) => {
          const rows = (await sql<{ reason: 'unsent_expired' | 'retention'; files: string }>`select reason, files
            from br_purge_dm_files()`.execute(tx)).rows;
          const counts = { unsent: 0, retention: 0 };
          for (const row of rows) {
            const files = Number(row.files);
            if (files === 0) continue;
            counts[row.reason === 'retention' ? 'retention' : 'unsent'] += files;
            await this.audit.record(tx, { tenantId, actorId: null, action: 'attachment.purged', metadata: { reason: row.reason, files } });
          }
          return counts;
        });
        result.unsent += done.unsent;
        result.retention += done.retention;
      } catch (error) {
        result.failed += 1;
        this.log('[attachments] DM file sweep failed in ' + tenantId + ' (' + errorCode(error) + '); kept for the next run');
      }
    }
    if (result.unsent + result.retention > 0) {
      this.log('[attachments] swept ' + String(result.unsent) + ' unsent and ' + String(result.retention) + ' expired DM files');
    }
    return result;
  }

  async sweepDeparted(): Promise<{ tenants: number; people: number; files: number; failed: number }> {
    const tenants = (await sql<{ tenant_id: string }>`select br_departed_dm_file_tenants() as tenant_id`.execute(this.syncDb)).rows;
    const result = { tenants: tenants.length, people: 0, files: 0, failed: 0 };
    for (const { tenant_id: tenantId } of tenants) {
      try {
        const done = await withSystemTenant(this.db, tenantId, async (tx) => {
          const [row] = (await sql<{ people: string; files: string }>`select people, files from br_purge_departed_dm_files()`
            .execute(tx)).rows;
          const counts = { people: Number(row.people), files: Number(row.files) };
          if (counts.files > 0) {
            await this.audit.record(tx, {
              tenantId, actorId: null, action: 'attachment.purged',
              metadata: { reason: 'member_left', files: counts.files, kept_sent: 0 },
            });
          }
          return counts;
        });
        result.people += done.people;
        result.files += done.files;
      } catch (error) {
        result.failed += 1;
        this.log('[attachments] departed DM file sweep failed in ' + tenantId + ' (' + errorCode(error) + '); kept for the next run');
      }
    }
    if (result.files > 0) this.log('[attachments] deleted ' + String(result.files) + ' DM files of people who left');
    return result;
  }

  /** One pass over every workspace: unsent files older than 24 hours, and sent files past the retention. */
  async sweep(): Promise<SweepResult> {
    const days = this.retentionDays;
    const tenants = (await sql<{ tenant_id: string }>`select br_attachment_sweep_tenants(${days}::integer) as tenant_id`
      .execute(this.syncDb)).rows;
    const result: SweepResult = { tenants: tenants.length, unsent: 0, retention: 0, failed: 0 };
    for (const { tenant_id: tenantId } of tenants) {
      try {
        const done = await withSystemTenant(this.db, tenantId, async (tx) => {
          const rows = (await sql<{ reason: 'unsent_expired' | 'retention'; owner_id: string; files: string }>`
            select reason, owner_id, files from br_purge_attachments(${days}::integer)`.execute(tx)).rows;
          const counts = { unsent: 0, retention: 0 };
          for (const row of rows) {
            const files = Number(row.files);
            counts[row.reason === 'retention' ? 'retention' : 'unsent'] += files;
            // An uploader id that does not fit the audit id format is still deleted; the record leaves the id out.
            await this.audit.record(tx, {
              tenantId, actorId: null, action: 'attachment.purged',
              ...(userIdPattern.test(row.owner_id) && { objectId: row.owner_id }),
              metadata: { reason: row.reason, files },
            });
          }
          return counts;
        });
        result.unsent += done.unsent;
        result.retention += done.retention;
      } catch (error) {
        result.failed += 1;
        this.log('[attachments] Agent attachment sweep failed in ' + tenantId + ' (' + errorCode(error) + '); kept for the next run');
      }
    }
    if (result.unsent + result.retention > 0) {
      this.log('[attachments] swept ' + String(result.unsent) + ' unsent, ' + String(result.retention) + ' past retention');
    }
    return result;
  }
}

/** Not applied: the transaction rolled back after counting. */
class DryRun extends Error {
  readonly files: number;
  readonly kept: number;
  constructor(files: number, kept: number) {
    super('dry run');
    this.files = files;
    this.kept = kept;
  }
}

/**
 * Deletes the attachments `memberId` uploaded and never sent, in the caller's workspace; sent ones stay (they belong to
 * the company) and are only counted as `kept`. The caller must be core (the database refuses otherwise, 42501).
 * Without `apply` it counts in a transaction that rolls back and writes nothing.
 */
export async function purgeMemberAttachments(db: Db, audit: Audit, session: DbSession, memberId: string,
  reason: MemberPurgeReason, apply: boolean): Promise<{ files: number; kept: number; applied: boolean }> {
  if (!userIdPattern.test(memberId)) throw new Error('--member must be a user id');
  try {
    const counts = await withSession(db, session, async (tx) => {
      const row = (await sql<{ files: string; kept: string }>`select files, kept
        from br_purge_member_attachments(${memberId})`.execute(tx)).rows.at(0);
      const result = { files: Number(row?.files ?? 0), kept: Number(row?.kept ?? 0) };
      if (!apply) throw new DryRun(result.files, result.kept);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'attachment.purged', objectId: memberId,
        metadata: { reason, files: result.files, kept_sent: result.kept },
      });
      return result;
    });
    return { ...counts, applied: true };
  } catch (error) {
    if (error instanceof DryRun) return { files: error.files, kept: error.kept, applied: false };
    throw error;
  }
}
