import { sql } from 'kysely';

import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { DbTransaction } from './db.ts';
import type { ParsedDoc } from './kb.ts';
import { takeTurn, turnDue } from './turns.ts';

// Writes of an import that go to the database many rows at a time. All of them run in the caller's
// transaction and role, so the policies and row triggers of every table hold for each row as they do for one.

/** A document that was there when the import started. */
export interface StoredDoc {
  id: string; space_id: string; unresolved_share: string[]; rev: number; declared_level: DataLevel; data_level: DataLevel;
}
export interface ResolvedShare { entry: string; subject: string; subject_id: string }
/** A file of an import that waits to be written. `rev` is the version it becomes: 1 for a new document. */
export interface ImportedDoc {
  id: string; isNew: boolean; rev: number; path: string; space: string; level: DataLevel;
  parsed: Pick<ParsedDoc, 'title' | 'body' | 'declared' | 'archived' | 'share' | 'headings'>;
  missing: readonly string[]; shares: readonly ResolvedShare[]; author: string | null; authoredAt: string | null;
}
export interface ImportRun { tenantId: string; sourceId: string; runId: string; headCommit: string }

/** Every document of the source, by path. */
export async function storedDocs(tx: DbTransaction, tenantId: string, sourceId: string) {
  return new Map((await sql<StoredDoc & { path: string }>`select id, path, space_id, unresolved_share, rev, declared_level, data_level
    from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(tx)).rows.map((row) => [row.path, row]));
}

/** Who the names in these files' share lists are: one question for all of them. */
export async function shareNames(tx: DbTransaction, files: Iterable<Pick<ParsedDoc, 'share'>>) {
  const names = new Set<string>();
  for (const file of files) {
    if (turnDue()) await takeTurn();
    for (const name of file.share) names.add(name);
  }
  if (names.size === 0) return new Map<string, ResolvedShare>();
  return new Map((await sql<ResolvedShare>`select entry, subject, subject_id from br_kb_resolve_share(${[...names]}::text[])`
    .execute(tx)).rows.map((row) => [row.entry, row]));
}

/** What br_kb_resolve_share answers for this list alone. A name that a file gives twice stands for nobody there. */
export function sharesOf(share: readonly string[], names: ReadonlyMap<string, ResolvedShare>) {
  const times = new Map<string, number>();
  for (const name of share) times.set(name, (times.get(name) ?? 0) + 1);
  return [...times].flatMap(([name, count]) => {
    const found = count === 1 ? names.get(name) : undefined;
    return found ? [found] : [];
  });
}

/**
 * Writes these files of an import with their versions, folders and shares, and takes away the links that were in them. The
 * new links come later (LinkBackfill), so links_rev stays behind.
 * No path may be there twice. A document is written before its version, which takes its level and space from it; the
 * version number of one that was there follows by itself, because a document that changes its space together with its
 * version number is a move (098).
 */
export async function writeImported(tx: DbTransaction, run: ImportRun, docs: readonly ImportedDoc[],
  folders: readonly { id: string; space: string; path: string }[]) {
  const ids = docs.map((doc) => doc.id), paths = docs.map((doc) => doc.path);
  const titles = docs.map((doc) => doc.parsed.title), bodies = docs.map((doc) => doc.parsed.body);
  // A list in a row goes as JSON text: an array of arrays would be taken apart to its single values.
  // br-allow-summary-details: body here is the imported file text passed in as parameters, not agent summary details
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, archived,
      headings, share, commit, seen_run, unresolved_share, rev, links_rev)
    select d.id, ${run.tenantId}, ${run.sourceId}, d.space_id, d.path, d.title, d.body, d.declared_level, d.data_level, d.archived,
      d.headings::jsonb, d.share::jsonb, ${run.headCommit}, ${run.runId},
      array(select jsonb_array_elements_text(d.missing::jsonb)), 1, 0
    from unnest(${ids}::text[], ${docs.map((doc) => doc.space)}::text[], ${paths}::text[], ${titles}::text[], ${bodies}::text[],
      ${docs.map((doc) => doc.parsed.declared)}::text[], ${docs.map((doc) => doc.level)}::text[],
      ${docs.map((doc) => doc.parsed.archived)}::boolean[], ${docs.map((doc) => JSON.stringify(doc.parsed.headings))}::text[],
      ${docs.map((doc) => JSON.stringify(doc.parsed.share))}::text[], ${docs.map((doc) => JSON.stringify(doc.missing))}::text[])
      as d(id, space_id, path, title, body, declared_level, data_level, archived, headings, share, missing)
    on conflict (tenant_id, source_id, path) do update set space_id = excluded.space_id, title = excluded.title,
      body = excluded.body, declared_level = excluded.declared_level, data_level = excluded.data_level,
      archived = excluded.archived, headings = excluded.headings, share = excluded.share,
      commit = excluded.commit, seen_run = excluded.seen_run, unresolved_share = excluded.unresolved_share,
      updated_at = now()`.execute(tx);
  // br-allow-summary-details: body here is the imported file text passed in as parameters, not agent summary details
  await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_name, authored_at, commit)
    select ${run.tenantId}, v.doc_id, v.rev, v.path, v.title, v.body, 'import', v.author, coalesce(v.authored_at, now()), ${run.headCommit}
    from unnest(${ids}::text[], ${docs.map((doc) => doc.rev)}::int[], ${paths}::text[], ${titles}::text[], ${bodies}::text[],
      ${docs.map((doc) => doc.author)}::text[], ${docs.map((doc) => doc.authoredAt)}::timestamptz[])
      as v(doc_id, rev, path, title, body, author, authored_at)`.execute(tx);
  const kept = docs.filter((doc) => !doc.isNew), keptIds = kept.map((doc) => doc.id);
  if (kept.length > 0) {
    await sql`update kb_docs d set rev = v.rev
      from unnest(${keptIds}::text[], ${kept.map((doc) => doc.rev)}::int[]) as v(id, rev)
      where d.tenant_id = ${run.tenantId} and d.id = v.id`.execute(tx);
  }
  if (folders.length > 0) {
    await sql`insert into kb_folders (id, tenant_id, source_id, space_id, path)
      select f.id, ${run.tenantId}, ${run.sourceId}, f.space_id, f.path
      from unnest(${folders.map((folder) => folder.id)}::text[], ${folders.map((folder) => folder.space)}::text[],
        ${folders.map((folder) => folder.path)}::text[]) as f(id, space_id, path)
      on conflict (tenant_id, source_id, path) do nothing`.execute(tx);
  }
  if (kept.length > 0) {
    await sql`delete from kb_doc_shares where tenant_id = ${run.tenantId} and doc_id = any(${keptIds}::text[]) and via = 'sync'`.execute(tx);
  }
  const shares = docs.flatMap((doc) => doc.shares.map((share) => ({ doc: doc.id, ...share })));
  if (shares.length > 0) {
    await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
      select ${run.tenantId}, s.doc_id, s.subject, s.subject_id
      from unnest(${shares.map((share) => share.doc)}::text[], ${shares.map((share) => share.subject)}::text[],
        ${shares.map((share) => share.subject_id)}::text[]) as s(doc_id, subject, subject_id)
      on conflict do nothing`.execute(tx);
  }
  if (kept.length > 0) {
    await sql`delete from kb_links where tenant_id = ${run.tenantId} and from_doc_id = any(${keptIds}::text[])`.execute(tx);
  }
}
