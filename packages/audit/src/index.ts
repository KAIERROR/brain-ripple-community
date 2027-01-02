// Copyright (c) 2026 貝爾科技有限公司
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { QueryExecutorProvider, Transaction } from 'kysely';
import { assertNoCredentialPatterns } from './credentials.ts';
import { parseAuditInput } from './schema.ts';
import type { AuditRow } from './schema.ts';

export { auditSystemActions, tenantIdSchema } from './schema.ts';
export { auditOutcome, auditParts, auditShownRule, shownAuditActions } from './visibility.ts';
export type { AuditMetadata, AuditReadableKind, AuditShownKey, AuditShownKind, AuditValue } from './visibility.ts';
export {
  holdsSecret, maskForCard, maskRuleCodes, maskSecrets, masked, maskedText, maxScanChars, maxStreamHold, minExactLength, privateKeyOpen, privateKeyRest,
  streamHoldStart,
} from './secret-mask.ts';
export type { CardText, MaskOptions, MaskResult, MaskRule } from './secret-mask.ts';
export { cutOutsideKeys, partOutsideKeys } from './cut-outside-keys.ts';
export { maskHandedOver } from './handover-mask.ts';
export { StreamTails } from './stream-mask.ts';
export type { StreamStep } from './stream-mask.ts';

export function credentialFree(text: string) {
  try { assertNoCredentialPatterns(text); return true; } catch { return false; }
}
const genesis = '0'.repeat(64);

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => JSON.stringify(key) + ':' + canonicalJson(entry)).join(',') + '}';
}

function recordHash(row: Omit<AuditRow, 'hash'>) {
  const { prev_hash, recorded_at, ...content } = row;
  return createHash('sha256').update(canonicalJson({ ...content, recorded_at: recorded_at.toISOString() }))
    .update(prev_hash).digest('hex');
}

async function lockTenant(tx: QueryExecutorProvider, tenantId: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + tenantId}, 0))`.execute(tx);
}

export const audit = {
  async record(tx: QueryExecutorProvider & { readonly isTransaction: boolean }, raw: unknown) {
    if (!tx.isTransaction) throw new Error('Audit write must share the business transaction');
    const input = parseAuditInput(raw);
    // Two statements, the lock first: the second one then reads what the transaction that held the lock before has committed.
    await lockTenant(tx, input.tenantId);
    const previous = (await sql<Pick<AuditRow, 'seq' | 'hash'>>`select seq, hash from br_audit_last_record()`.execute(tx)).rows.at(0);
    const row: Omit<AuditRow, 'hash'> = {
      id: 'aud_' + randomUUID(),
      tenant_id: input.tenantId,
      seq: (BigInt(previous?.seq ?? '0') + 1n).toString(),
      actor_id: input.actorId,
      action: input.action,
      object_id: input.objectId ?? null,
      metadata: input.metadata ?? {},
      recorded_at: new Date(),
      prev_hash: previous?.hash ?? genesis,
    };
    await sql`insert into audit_records
      (id, tenant_id, seq, actor_id, action, object_id, metadata, recorded_at, prev_hash, hash)
      values (${row.id}, ${row.tenant_id}, ${row.seq}, ${row.actor_id}, ${row.action}, ${row.object_id},
        ${JSON.stringify(row.metadata)}::jsonb, ${row.recorded_at}, ${row.prev_hash}, ${recordHash(row)})`.execute(tx);
  },
};

interface Digest { cutoff: string; count: number; sha256: string }

function digestBefore(rows: readonly AuditRow[], cutoff: string): Digest {
  const ids = rows.filter((row) => row.recorded_at.toISOString() < cutoff).map((row) => row.id).sort();
  return { cutoff, count: ids.length, sha256: createHash('sha256').update(ids.join('\n')).digest('hex') };
}

async function readRows(db: QueryExecutorProvider, tenantId: string) {
  return (await sql<AuditRow>`select * from audit_records where tenant_id = ${tenantId} order by seq`.execute(db)).rows;
}

export async function verifyAudit(db: QueryExecutorProvider, tenantId: string) {
  const rows = await readRows(db, tenantId);
  let previous = genesis;
  let sequence = 1n;
  for (const { hash, ...row } of rows) {
    if (row.seq !== sequence.toString() || row.prev_hash !== previous || recordHash(row) !== hash) {
      return { count: rows.length, firstBreak: { id: row.id, expectedSequence: sequence.toString() } };
    }
    sequence++;
    previous = hash;
  }
  const { rows: digests } = await sql<Digest>`select cutoff, count, sha256 from audit_daily_digests
    where tenant_id = ${tenantId} order by cutoff`.execute(db);
  for (const baseline of digests) {
    const actual = digestBefore(rows, baseline.cutoff);
    if (actual.count !== baseline.count || actual.sha256 !== baseline.sha256) {
      return { count: rows.length, firstBreak: { cutoff: baseline.cutoff } };
    }
  }
  return { count: rows.length, firstBreak: null };
}

export async function snapshotDailyDigest<DB>(tx: Transaction<DB>, tenantId: string) {
  await lockTenant(tx, tenantId);
  const result = await verifyAudit(tx, tenantId);
  if (result.firstBreak) return result;
  const cutoff = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
  const digest = digestBefore(await readRows(tx, tenantId), cutoff);
  await sql`insert into audit_daily_digests (tenant_id, cutoff, count, sha256)
    values (${tenantId}, ${cutoff}, ${digest.count}, ${digest.sha256}) on conflict do nothing`.execute(tx);
  return { ...result, cutoff };
}

