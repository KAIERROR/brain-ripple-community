import { sql } from 'kysely';
import { errorCode } from './attachment-retention.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import { withSystemTenant } from './db.ts';
import type { openDb } from './db.ts';
import { sendNotification } from './notifications.ts';
import type { StaffWriter } from './notifications.ts';

type Db = ReturnType<typeof openDb>;

export const dispatchAutoAcceptQueue = 'dispatch-auto-accept';
/** Every 5 minutes. */
export const dispatchAutoAcceptCron = '*/5 * * * *';
/** Cards per company per run: br_dispatch_auto_accept_due never returns more. */
export const dispatchAutoAcceptLimit = 200;

export interface AutoAcceptResult { accepted: number; failed: number }

export class DispatchAutoAccept {
  private readonly db: Db;
  private readonly staff: StaffWriter;
  private readonly audit: Audit;
  private readonly log: (message: string) => void;

  constructor(db: Db, staff: StaffWriter, audit: Audit, options: { log?: (message: string) => void } = {}) {
    this.db = db;
    this.staff = staff;
    this.audit = audit;
    this.log = options.log ?? ((message) => { console.warn(message); });
  }

  async start(scheduler: SweepScheduler) {
    await scheduler.work(dispatchAutoAcceptQueue, async () => {
      const { failed } = await this.acceptAll();
      if (failed > 0) throw new Error('dispatch auto accept failed ' + String(failed) + ' time(s)');
    });
    await scheduler.schedule(dispatchAutoAcceptQueue, dispatchAutoAcceptCron, {}, 'auto-accept');
  }

  /** One run: every company. */
  async acceptAll(): Promise<AutoAcceptResult> {
    // Every company (the app reads "organization" ids; ids only, nothing else leaves the row).
    const tenants = (await sql<{ id: string }>`select id from "organization" order by id`.execute(this.db)).rows;
    const result: AutoAcceptResult = { accepted: 0, failed: 0 };
    for (const { id } of tenants) {
      const { accepted, failed } = await this.acceptTenant(id);
      result.accepted += accepted;
      result.failed += failed;
    }
    return result;
  }

  /** One company's due cards, each in its own transaction. */
  async acceptTenant(tenantId: string): Promise<AutoAcceptResult> {
    const result: AutoAcceptResult = { accepted: 0, failed: 0 };
    const attempt = async <T>(work: () => Promise<T>) => {
      try {
        return await work();
      } catch (error) {
        result.failed += 1;
        this.log('[dispatch] auto accept failed in a workspace (' + errorCode(error) + ')');
        return undefined;
      }
    };
    const due = await attempt(() => withSystemTenant(this.db, tenantId, async (tx) => (await sql<{ id: string }>`
      select br_dispatch_auto_accept_due(${dispatchAutoAcceptLimit}) as id`.execute(tx)).rows.map((row) => row.id)));
    for (const cardId of due ?? []) if (await attempt(() => this.acceptCard(tenantId, cardId))) result.accepted += 1;
    return result;
  }

  /** False when there was nothing left to do: someone accepted, sent back or stopped the card since it was listed. */
  acceptCard(tenantId: string, cardId: string) {
    return withSystemTenant(this.db, tenantId, async (tx) => {
      const done = (await sql<{ done: boolean }>`select br_dispatch_auto_accept(${cardId}) as done`.execute(tx)).rows.at(0)?.done;
      if (done !== true) return false;
      const people = (await sql<{ id: string }>`select br_dispatch_auto_accepted_people(${cardId}) as id`.execute(tx)).rows;
      await sendNotification(tx, { tenantId, userId: null }, this.staff, { kind: 'dispatch.auto_accepted',
        object_type: 'dispatch_card', object_id: cardId, recipients: people.map((person) => person.id) });
      await this.audit.record(tx, { tenantId, actorId: null, action: 'dispatch.auto_accepted', objectId: cardId,
        metadata: { status: 'submitted' } });
      await this.audit.record(tx, { tenantId, actorId: null, action: 'dispatch.archived', objectId: cardId,
        metadata: { status: 'done' } });
      return true;
    });
  }
}
