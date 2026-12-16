import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { NotificationKind } from '@brain-ripple/contracts/notifications';
import { errorCode } from './attachment-retention.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import { withSystemTenant } from './db.ts';
import type { DbTransaction, openDb } from './db.ts';
import { sendNotification } from './notifications.ts';
import type { StaffWriter } from './notifications.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;

export const dispatchOverdueQueue = 'dispatch-overdue';
/** Every 5 minutes. */
export const dispatchOverdueCron = '*/5 * * * *';
/** Reminders per company per run: br_dispatch_overdue never returns more. */
export const dispatchOverdueLimit = 200;

export interface OverdueResult { tenants: number; notified: number; failed: number }

const notPartyMessage = 'recipient is not a party';

export class DispatchOverdue {
  private readonly db: Db;
  private readonly staff: StaffWriter;
  private readonly audit: Audit;
  private readonly log: Log;

  constructor(db: Db, staff: StaffWriter, audit: Audit, options: { log?: Log } = {}) {
    this.db = db;
    this.staff = staff;
    this.audit = audit;
    this.log = options.log ?? ((message) => { console.warn(message); });
  }

  async start(scheduler: SweepScheduler) {
    await scheduler.work(dispatchOverdueQueue, async () => {
      const { failed } = await this.overdueAll();
      if (failed > 0) throw new Error('dispatch overdue reminders failed in ' + String(failed) + ' workspace(s)');
    });
    await scheduler.schedule(dispatchOverdueQueue, dispatchOverdueCron, {}, 'overdue');
  }

  /** One run: every company. */
  async overdueAll(): Promise<OverdueResult> {
    // Every company (the app reads "organization" ids; ids only, nothing else leaves the row).
    const tenants = (await sql<{ id: string }>`select id from "organization" order by id`.execute(this.db)).rows;
    const result: OverdueResult = { tenants: tenants.length, notified: 0, failed: 0 };
    for (const { id: tenantId } of tenants) {
      try {
        result.notified += await this.overdueTenant(tenantId);
      } catch (error) {
        result.failed += 1;
        this.log('[dispatch] overdue reminders failed in a workspace (' + errorCode(error) + ')');
      }
    }
    return result;
  }

  /** One company in one transaction, as the system. Returns how many reminders it wrote. */
  overdueTenant(tenantId: string) {
    return withSystemTenant(this.db, tenantId, (tx) => this.remind(tx, tenantId));
  }

  private async remind(tx: DbTransaction, tenantId: string) {
    const owed = (await sql<{ card_id: string; recipient_id: string; kind: NotificationKind; occurrence: string }>`
      select card_id, recipient_id, kind, occurrence from br_dispatch_overdue(${dispatchOverdueLimit})`.execute(tx)).rows;
    const perCard = new Map<string, number>();
    for (const row of owed) {
      // One savepoint per reminder: a recipient who stopped being a party since the query (moved below the card's level)
      // is skipped, the rest of the company's reminders still go. Any other refusal fails the company (a program error).
      const savepoint = sql.raw('dispatch_overdue_' + randomUUID().replaceAll('-', ''));
      await sql`savepoint ${savepoint}`.execute(tx);
      try {
        const written = await sendNotification(tx, { tenantId, userId: null }, this.staff, {
          kind: row.kind, object_type: 'dispatch_card', object_id: row.card_id, occurrence: row.occurrence,
          recipients: [row.recipient_id],
        });
        await sql`release savepoint ${savepoint}`.execute(tx);
        if (written.length > 0) perCard.set(row.card_id, (perCard.get(row.card_id) ?? 0) + written.length);
      } catch (error) {
        const refused = error instanceof Error && 'code' in error && error.code === '42501' && error.message.includes(notPartyMessage);
        if (!refused) throw error;
        await sql`rollback to savepoint ${savepoint}`.execute(tx);
        await sql`release savepoint ${savepoint}`.execute(tx);
      }
    }
    let notified = 0;
    for (const [cardId, recipients] of perCard) {
      await this.audit.record(tx, { tenantId, actorId: null, action: 'dispatch.overdue_notified', objectId: cardId,
        metadata: { recipients } });
      notified += recipients;
    }
    return notified;
  }
}
