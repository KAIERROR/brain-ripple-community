import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { kbMaxFileBytes } from '@brain-ripple/contracts/kb';

import { errorCode } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import { withSession } from './db.ts';
import type { Database, DbSession, DbTransaction } from './db.ts';
import { type KbLockedDoc, type KbService, rebuildLinks, rewriteLinksTo, withKbSync } from './kb.ts';
import { fileKey } from './kb-links.ts';
import { retryDeadlockOnce } from './message-removal.ts';

// What a person decides about a document that a rename passed over (193).

/** The version and the time that br_kb_link_details gave for the document: what the person was looking at. */
export interface SeenRepairs { rev: number; seenAt: Date }
/** `closed` repairs are off the list; or the person has to look again; or the document is not one they may repair, which
 *  is the same answer as for one that is not there. */
export type ConfirmedRepairs = { status: 'confirmed'; closed: number } | { status: 'changed' | 'behind' | 'not_found' };

/** The person says that the text is right as it is. The repairs they saw are closed and the record of it is written in one
 *  transaction, so neither is there without the other. Changes no text. */
export function confirmLinkRepairs(db: Kysely<Database>, audit: Audit, session: DbSession, docId: string,
  { rev, seenAt }: SeenRepairs): Promise<ConfirmedRepairs> {
  return retryDeadlockOnce(() => withSession(db, session, async (tx): Promise<ConfirmedRepairs> => {
    const said = (await sql<{ answer: 'confirmed' | 'changed' | 'behind'; closed: number }>`select answer, closed
      from br_kb_link_confirm(${docId}, ${rev}, ${seenAt})`.execute(tx)).rows.at(0);
    if (!said) return { status: 'not_found' };
    if (said.answer !== 'confirmed') return { status: said.answer };
    if (said.closed > 0) await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId,
      action: 'kb.link_repairs_confirmed', objectId: docId, metadata: { closed_repair_count: said.closed } });
    return { status: 'confirmed', closed: said.closed };
  }));
}

// ---- Trying again --------------------------------------------------------------------------------------------------
/** What came of trying again. `rev` is the version the document has now, `changed` whether its text was written. Whoever
 *  may not repair the document is told `not_found`, whether it is there or not; `manual` never says why. */
export type RetriedLinks =
  | { status: 'not_found' }
  | { status: 'busy' }
  | { status: 'done' | 'behind' | 'too_large' | 'manual'; rev: number; changed: boolean };

interface Repair { action: 'rebuild' | 'rename' | 'manual'; target: string | null; rev_before: number | null }
/** A rename that this person may carry out in the document: they may read what was renamed. */
interface Rename { target: string; rev: number }

const isLocked = (error: unknown) => errorCode(error) === '55P03';

/** A transaction of the person that waits two seconds at most for each lock, and that runs once more after a deadlock. */
const inTurn = <T>(kb: KbService, session: DbSession, operation: (tx: DbTransaction) => Promise<T>) =>
  retryDeadlockOnce(() => withSession(kb.db, session, async (tx) => {
    await sql`set local lock_timeout = '2s'`.execute(tx);
    return operation(tx);
  }));

/** Locks the source and the documents, and lists the repairs of the document; null when it is not theirs to repair. */
async function repairsOf(tx: DbTransaction, docId: string) {
  const { rows } = await sql<Repair>`select action, target, rev_before from br_kb_link_retry(${docId})`.execute(tx);
  return rows.length === 0 ? null : rows.filter((row) => row.action !== 'rebuild');
}
const renamesIn = (repairs: readonly Repair[], readable: ReadonlySet<string>): Rename[] => repairs.flatMap(({ target, rev_before: rev }) =>
  target !== null && rev !== null && readable.has(target) ? [{ target, rev }] : []);

/** The path each target had before it was renamed; undefined when another document of the source has or ever had that file
 *  name, because nobody can tell then which one a link meant. The system reads it: who may read a document now may not read
 *  a version of it that was in another folder or at a higher level, nor every document that shared its name. Nothing of it
 *  is given to anybody. The versions of a document that was deleted for good are gone, so its name is not seen here. */
async function pathsBefore(kb: KbService, tenantId: string, renames: readonly Rename[]) {
  const { before, others } = await withKbSync(kb.db, tenantId, async (tx) => {
    const before = (await sql<Rename & { path: string }>`select v.doc_id as target, v.rev, v.path
      from kb_revisions v join unnest(${renames.map((one) => one.target)}::text[], ${renames.map((one) => one.rev)}::int[]) r (target, rev)
        on r.target = v.doc_id and r.rev = v.rev where v.tenant_id = ${tenantId}`.execute(tx)).rows;
    // More than are meant: the database only looks for the name somewhere in the path, and fileKey says whether it is the same.
    const others = (await sql<{ target: string; path: string }>`select distinct n.target, o.path
      from unnest(${before.map((one) => one.target)}::text[], ${before.map((one) => fileKey(one.path))}::text[]) n (target, key)
      join kb_docs t on t.tenant_id = ${tenantId} and t.id = n.target
      join kb_docs d on d.tenant_id = t.tenant_id and d.source_id = t.source_id and d.id <> t.id
      cross join lateral (select d.path union select v.path from kb_revisions v where v.tenant_id = d.tenant_id and v.doc_id = d.id) o
      where strpos(translate(lower(o.path collate "und-x-icu"), 'ς', 'σ'), translate(lower(n.key collate "und-x-icu"), 'ς', 'σ')) > 0`
      .execute(tx)).rows;
    return { before, others };
  });
  return (one: Rename) => {
    const path = before.find((row) => row.target === one.target && row.rev === one.rev)?.path;
    return path !== undefined && others.some((other) => other.target === one.target && fileKey(other.path) === fileKey(path)) ? undefined : path;
  };
}

/** Points the links of `body` at the names that the targets have now. The links to a name without a path before stay as they
 *  are. Null when the text would get too long. */
async function withNewNames(tx: DbTransaction, tenantId: string, body: string, renames: readonly Rename[],
  pathBefore: (one: Rename) => string | undefined) {
  const now = new Map((await sql<{ id: string; path: string }>`select id, path from kb_docs where tenant_id = ${tenantId}
    and id = any(${renames.map((one) => one.target)}::text[])`.execute(tx)).rows.map((row) => [row.id, row.path]));
  // A rename that came after the first look has no path here either, and waits for the next try.
  const moves = renames.flatMap((one) => {
    const [from, to] = [pathBefore(one), now.get(one.target)];
    return from === undefined || to === undefined ? [] : [{ from, to }];
  });
  let text = body;
  for (const { from, to } of moves) {
    const next = rewriteLinksTo(text, from, to, kbMaxFileBytes);
    if (next.body === null) return null;
    text = next.body;
  }
  return text;
}

/** The person tries again to put the links of a document right. Every rename that passed it over is made up for in one new
 *  version signed by them, with its record in the same transaction; then its links are worked out again and the repairs
 *  that are done go off the list. `busy` changed nothing. */
export async function retryLinkRepairs(kb: KbService, audit: Audit, session: DbSession, docId: string): Promise<RetriedLinks> {
  const { tenantId, userId } = session;
  const readable = await kb.readableIds(session, 'person');
  if (!readable.has(docId)) return { status: 'not_found' };

  let written: { rev: number; sourceId: string; changed: boolean; tooLarge: boolean } | null;
  try {
    // Two looks at the list: no second connection is opened while the first one holds the locks.
    const first = await inTurn(kb, session, (tx) => repairsOf(tx, docId));
    if (!first) return { status: 'not_found' };
    const pathBefore = await pathsBefore(kb, tenantId, renamesIn(first, readable));
    written = await inTurn(kb, session, async (tx) => {
      const repairs = await repairsOf(tx, docId);
      if (!repairs) return null;
      const doc = (await sql<KbLockedDoc & { source_id: string }>`select id, source_id, space_id, path, rev, title, body
        from kb_docs where tenant_id = ${tenantId} and id = ${docId}`.execute(tx)).rows[0];
      const body = await withNewNames(tx, tenantId, doc.body, renamesIn(repairs, readable), pathBefore);
      const same = { rev: doc.rev, sourceId: doc.source_id, changed: false, tooLarge: body === null };
      if (body === null || body === doc.body) return same;
      const rev = await kb.writeRenamed(tx, session, doc, doc.path, body, 'rename',
        'kbo_' + randomUUID().replaceAll('-', '').slice(0, 24));
      // Last: it holds the tenant's audit lock until the commit.
      await audit.record(tx, { tenantId, actorId: userId, action: 'kb.link_repairs_written', objectId: docId, metadata: { rev } });
      return { ...same, rev, changed: true };
    });
  } catch (error) {
    if (isLocked(error)) return { status: 'busy' };
    throw error;
  }
  if (!written) return { status: 'not_found' };
  const { changed, sourceId, tooLarge } = written;
  if (changed) await kb.queueVectors(tenantId, sourceId);

  try {
    await withKbSync(kb.db, tenantId, async (tx) => {
      await sql`set local lock_timeout = '2s'`.execute(tx);
      await rebuildLinks(tx, tenantId, docId);
    });
  } catch {
    kb.log('[kb] rebuilding the links after trying again failed; the next read of this document rebuilds them');
  }
  try {
    return await inTurn(kb, session, async (tx): Promise<RetriedLinks> => {
      await sql`select br_kb_link_settle(${docId})`.execute(tx);
      const open = await repairsOf(tx, docId);
      if (!open) return { status: 'not_found' };
      const doc = (await sql<{ rev: number; behind: boolean }>`select rev, links_rev < rev as behind from kb_docs
        where tenant_id = ${tenantId} and id = ${docId}`.execute(tx)).rows[0];
      const status = tooLarge ? 'too_large' : doc.behind ? 'behind' : open.length > 0 ? 'manual' : 'done';
      return { status, rev: doc.rev, changed };
    });
  } catch (error) {
    // The text is written already, so this is not `busy`.
    if (isLocked(error)) return { status: tooLarge ? 'too_large' : 'behind', rev: written.rev, changed };
    throw error;
  }
}
