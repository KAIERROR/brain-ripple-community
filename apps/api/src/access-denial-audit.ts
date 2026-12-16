import type { Audit, AuditInput } from './audit-port.ts';
import { withSession } from './db.ts';
import type { DbSession, openDb } from './db.ts';
import { ApiError } from './http.ts';

type Target = { kind: 'attachment' | 'kb_doc'; id: string }
  | { kind: 'dm_file' | 'channel_file'; id: string; conversationId: string };
const dedupeMs = 10 * 60_000;
const capacity = 10_000;

export function accessDenialAudit(
  write: (session: DbSession, entry: AuditInput) => Promise<void>,
  now = Date.now,
  onWriteError = () => { console.warn('[audit] failed to record access denial'); },
) {
  const recent = new Map<string, number>();
  const pending = new Map<string, Promise<void>>();

  async function record(session: DbSession, target: Target) {
    const key = JSON.stringify([session.tenantId, session.userId, target.kind, target.id]);
    const until = recent.get(key);
    if (until !== undefined && now() < until) {
      recent.delete(key);
      recent.set(key, until);
      return;
    }
    recent.delete(key);
    const inProgress = pending.get(key);
    if (inProgress) return inProgress;

    const writing = Promise.resolve().then(() => write(session, {
      tenantId: session.tenantId, actorId: session.userId, action: 'access.denied', objectId: target.id,
      metadata: { kind: target.kind, result: 'not_accessible',
        ...('conversationId' in target && { conversation_id: target.conversationId }) },
    })).then(() => {
      recent.set(key, now() + dedupeMs);
      const oldest = recent.keys().next().value;
      if (recent.size > capacity && oldest !== undefined) recent.delete(oldest);
    }).catch(() => { onWriteError(); }).finally(() => { pending.delete(key); });
    pending.set(key, writing);
    await writing;
  }

  return async function withDenialAudit<T>(session: DbSession, target: Target, operation: () => Promise<T>) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'NOT_FOUND') await record(session, target);
      throw error;
    }
  };
}

export type WithDenialAudit = ReturnType<typeof accessDenialAudit>;

export function databaseDenialAudit(db: ReturnType<typeof openDb>, audit: Audit) {
  // The original read transaction has returned or rolled back before the wrapper calls this writer.
  return accessDenialAudit((session, entry) => withSession(db, session, tx => audit.record(tx, entry)));
}
