import { createHash, createHmac, randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import type { DbTransaction } from './db.ts';

/** Emails are the same whatever their case and the spaces around them. */
const normalEmail = (email: string) => email.trim().toLowerCase();

/** The part after the last @, for comparing with a domain the source shared to. Empty when there is none. */
export const emailDomain = (email: string) => normalEmail(email).split('@').slice(1).at(-1) ?? '';

/** How an email of a source's sharing list is stored: keyed, per workspace, so that the database alone cannot be used to
 *  try out whose it is. Neither the key nor this value goes into a log, an error or the audit. */
export const sourceEmailHmac = (key: string, tenantId: string, email: string) =>
  createHmac('sha256', key).update(tenantId + '\n' + normalEmail(email)).digest('hex');

export type SourceAclEntry = { type: 'user'; email: string; role: string } | { type: 'domain'; domain: string }
  | { type: 'group'; email: string } | { type: 'anyone' };

/** One sharing list as the source gave it, and the documents it is the list of. */
export interface SourceAcl {
  /** false: only a part of the list could be read. */
  complete: boolean;
  entries: readonly SourceAclEntry[];
  docIds: readonly string[];
}

/** Replaces every sharing list of one source, in the transaction of the sync that read them (withKbSync): the old ones go
 *  first, so no older version stays. */
export async function replaceSourceAcls(tx: DbTransaction, tenantId: string, sourceId: string, acls: readonly SourceAcl[],
  key: string) {
  await sql`delete from kb_source_acls where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(tx);
  for (const { complete, entries, docIds } of acls) {
    if (docIds.length === 0) continue;
    const stored = JSON.stringify(entries.map((entry) => entry.type === 'user'
      ? { type: entry.type, email_hmac: sourceEmailHmac(key, tenantId, entry.email), role: entry.role }
      : entry.type === 'group' ? { type: entry.type, email_hmac: sourceEmailHmac(key, tenantId, entry.email) }
      : entry.type === 'domain' ? { type: entry.type, domain: entry.domain.trim().toLowerCase() } : { type: entry.type })
      .map((entry) => JSON.stringify(entry)).sort().map((entry): unknown => JSON.parse(entry)));
    const id = 'kba_' + randomUUID().replaceAll('-', '');
    await sql`insert into kb_source_acls (tenant_id, id, source_id, complete, entries, acl_hash)
      values (${tenantId}, ${id}, ${sourceId}, ${complete}, ${stored}::jsonb,
        ${createHash('sha256').update(String(complete) + '\n' + stored).digest('hex')})`.execute(tx);
    await sql`insert into kb_doc_source_acls (tenant_id, doc_id, acl_id)
      select ${tenantId}, doc_id, ${id} from unnest(${[...docIds]}::text[]) as doc_id`.execute(tx);
  }
}

