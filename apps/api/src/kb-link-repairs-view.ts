import { sql } from 'kysely';

import type { KbLinkRepairDoc, KbLinkRepairSource, KbLinkRepairStatus } from '@brain-ripple/contracts/kb';

import { withSession } from './db.ts';
import type { DbSession } from './db.ts';
import { withKb } from './kb.ts';
import type { KbService } from './kb.ts';

// What a person is told about the documents that a rename passed over, or whose search index failed (193). The database
// decides who may know what; OpenFGA (fail closed) is asked as well, as for every other reading of a document.

interface Detail {
  source_id: string; doc: string; kind: 'link' | 'index'; status: 'failed' | KbLinkRepairStatus; target: string | null;
  archived: boolean; can_retry: boolean; rev: number; seen_at: Date | null;
}
interface Named { id: string; path: string; title: string }

const readableIds = async (kb: KbService, session: DbSession) =>
  new Set(await kb.sync.authz.listReadableKbDocs(session.tenantId, session.userId));

export const mayRead = async (kb: KbService, session: DbSession, docId: string) =>
  (await readableIds(kb, session)).has(docId);

/** Puts the search index of a document back in the queue. False for one this person may not repair. */
export const retryIndex = (kb: KbService, session: DbSession, docId: string) => withSession(kb.db, session, async (tx) =>
  (await sql<{ queued: boolean }>`select br_kb_index_retry(${docId}) as queued`.execute(tx)).rows[0].queued);

/** Every source this person has something to be told about; the others are left out, whatever the reason. */
export async function linkRepairsFor(kb: KbService, session: DbSession): Promise<KbLinkRepairSource[]> {
  const readable = await readableIds(kb, session);
  const { sources, reads } = await withKb(kb.db, session, async (tx) => ({
    sources: (await sql<{ id: string }>`select id from kb_sources where tenant_id = ${session.tenantId}
      order by created_at, id`.execute(tx)).rows.map((row) => row.id),
    reads: new Set((await sql<{ source_id: string }>`select distinct source_id from kb_docs where tenant_id = ${session.tenantId}
      and id = any(${[...readable]}::text[]) and trashed_at is null`.execute(tx)).rows.map((row) => row.source_id)),
  }));
  if (sources.length === 0) return [];
  const { outdated, counts, details } = await withSession(kb.db, session, async (tx) => ({
    outdated: new Set((await sql<{ id: string }>`select s.id from unnest(${sources}::text[]) s(id)
      where br_kb_links_outdated(s.id)`.execute(tx)).rows.map((row) => row.id)),
    counts: (await sql<{ source_id: string; kind: 'link' | 'index'; documents: number; elsewhere: number }>`
      select s.id as source_id, c.kind, c.documents::int, c.elsewhere::int
      from unnest(${sources}::text[]) s(id), br_kb_link_counts(s.id) c`.execute(tx)).rows,
    details: (await sql<Detail>`select s.id as source_id, d.*
      from unnest(${sources}::text[]) s(id), br_kb_link_details(s.id) d`.execute(tx)).rows,
  }));
  const shown = [...new Set(details.flatMap((row) => [row.doc, ...(row.target === null ? [] : [row.target])]))]
    .filter((id) => readable.has(id));
  const names = shown.length === 0 ? new Map<string, Named>() : await withKb(kb.db, session, async (tx) =>
    new Map((await sql<Named>`select id, path, title from kb_docs where tenant_id = ${session.tenantId}
      and id = any(${shown}::text[]) and trashed_at is null`.execute(tx)).rows.map((row) => [row.id, row])));
  return sources.map((source) => {
    const count = (kind: 'link' | 'index') => {
      const row = counts.find((one) => one.source_id === source && one.kind === kind);
      return row && { documents: row.documents, elsewhere: row.elsewhere };
    };
    const link = count('link');
    const index = count('index');
    const counted = link !== undefined || index !== undefined;
    return {
      source_id: source,
      // Only the core has a number, and needs to read no document of the source. Anybody else does, also for OpenFGA.
      outdated: outdated.has(source) && (counted || reads.has(source)),
      ...(counted && { counts: { ...(link && { link }), ...(index && { index }) } }),
      docs: docsOf(details.filter((row) => row.source_id === source), names),
    };
  }).filter((source) => source.outdated || source.counts !== undefined || source.docs.length > 0);
}

/** One entry for each document, by path. The rows that say the same are one, and those without a target come last: neither
 *  how many there are nor their order tells apart what happened to a target this person may not read. */
function docsOf(rows: readonly Detail[], names: ReadonlyMap<string, Named>): KbLinkRepairDoc[] {
  const docs = new Map<string, KbLinkRepairDoc>();
  for (const row of rows) {
    const named = names.get(row.doc);
    if (!named) continue;
    let doc = docs.get(row.doc);
    if (!doc) {
      docs.set(row.doc, doc = { id: row.doc, path: named.path, title: named.title, archived: row.archived,
        can_retry: row.can_retry, rev: row.rev, seen_at: row.seen_at?.toISOString() ?? null, link_failed: false,
        index_failed: false, repairs: [] });
    }
    if (row.status === 'failed') {
      if (row.kind === 'link') doc.link_failed = true;
      else doc.index_failed = true;
      continue;
    }
    const target = row.target === null ? undefined : names.get(row.target);
    const repair = target ? { status: row.status, target: { id: target.id, path: target.path, title: target.title } }
      : { status: 'manual' as const, target: null };
    if (!doc.repairs.some((one) => one.status === repair.status && one.target?.id === repair.target?.id)) doc.repairs.push(repair);
  }
  for (const doc of docs.values()) {
    doc.repairs.sort((a, b) => Number(a.target === null) - Number(b.target === null)
      || (a.target?.path ?? '').localeCompare(b.target?.path ?? '') || a.status.localeCompare(b.status));
  }
  return [...docs.values()].sort((a, b) => a.path.localeCompare(b.path));
}
