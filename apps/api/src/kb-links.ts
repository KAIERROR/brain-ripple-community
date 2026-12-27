import { sql } from 'kysely';

import type { DbTransaction } from './db.ts';
import type { KbLink } from './kb.ts';
import { takeTurn, turnDue } from './turns.ts';

// The links of knowledge documents, worked out and written many at a time. The writes run in the caller's transaction and
// role, so the policies of kb_links hold for each row as they do for one. A document can hold very many links, so other
// requests get their turn in between by time, not by document.

/** A link as kb_links keeps it: `doc` is the document it stands in, `to` the one it points at, if there is one. */
export interface LinkRow {
  doc: string; ord: number; raw: string; target: string; target_key: string; anchor: string | null; to: string | null;
}
/** The document that links to this file name point at, or null. */
export type LinkTarget = (key: string) => string | null;

/** Vault-relative file name without directories or .md, lower-cased: the link re-resolution key. */
export const fileKey = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '').toLowerCase();
export const linkRow = (link: KbLink, ord: number) => ({ ord, raw: link.raw, target: link.target,
  target_key: fileKey(link.target), anchor: link.anchor });

/** Quartz/Foam rule: a unique file-name match resolves; ambiguous or missing targets stay broken. `docs` is every document
 *  of the source. */
export async function linkTargets(docs: Iterable<{ id: string; path: string }>): Promise<LinkTarget> {
  const byKey = new Map<string, string | null>();
  for (const doc of docs) {
    if (turnDue()) await takeTurn();
    const key = fileKey(doc.path);
    byKey.set(key, byKey.has(key) ? null : doc.id);
  }
  return (key) => byKey.get(key) ?? null;
}

/** The rows of a document's links, in the order they stand in the text. Made one by one, as they are asked for. */
export function* linksFrom(doc: string, links: readonly KbLink[], targetOf: LinkTarget): Generator<LinkRow> {
  for (const [ord, link] of links.entries()) {
    const row = linkRow(link, ord);
    yield { ...row, doc, to: targetOf(row.target_key) };
  }
}

/** The rows in their order, in pieces that are short to send. A row that is too long for that is a piece by itself;
 *  undefined stands for one that was looked at and needs no writing. */
async function* pieces<T extends object>(rows: Iterable<T | undefined>, charsOf: (row: T) => number): AsyncGenerator<T[]> {
  let piece: T[] = [], held = 0;
  for (const row of rows) {
    if (turnDue()) await takeTurn();
    if (!row) continue;
    const chars = charsOf(row);
    if (piece.length > 0 && (piece.length >= 1000 || held + chars > 1_000_000)) {
      yield piece;
      [piece, held] = [[], 0];
    }
    piece.push(row);
    held += chars;
  }
  if (piece.length > 0) yield piece;
}

export async function insertLinks(tx: DbTransaction, tenantId: string, links: Iterable<LinkRow>) {
  for await (const rows of pieces(links, (link) => link.raw.length + 2 * link.target.length)) {
    await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, anchor, to_doc_id)
      select ${tenantId}, l.doc, l.ord, l.raw, l.target, l.target_key, l.anchor, l.target_doc
      from unnest(${rows.map((link) => link.doc)}::text[], ${rows.map((link) => link.ord)}::int[],
        ${rows.map((link) => link.raw)}::text[], ${rows.map((link) => link.target)}::text[],
        ${rows.map((link) => link.target_key)}::text[], ${rows.map((link) => link.anchor)}::text[],
        ${rows.map((link) => link.to)}::text[]) as l(doc, ord, raw, target, target_key, anchor, target_doc)`.execute(tx);
  }
}

/** Points links that are already written at what `targetOf` says now. One that points there already is not written. */
export async function retargetLinks(tx: DbTransaction, tenantId: string,
  links: Iterable<{ from_doc_id: string; ord: number; target_key: string; to_doc_id: string | null }>, targetOf: LinkTarget) {
  const moved = function* () {
    for (const link of links) {
      const to = targetOf(link.target_key);
      yield to === link.to_doc_id ? undefined : { doc: link.from_doc_id, ord: link.ord, to };
    }
  };
  for await (const rows of pieces(moved(), () => 0)) {
    await sql`update kb_links k set to_doc_id = l.target_doc
      from unnest(${rows.map((link) => link.doc)}::text[], ${rows.map((link) => link.ord)}::int[],
        ${rows.map((link) => link.to)}::text[]) as l(doc, ord, target_doc)
      where k.tenant_id = ${tenantId} and k.from_doc_id = l.doc and k.ord = l.ord`.execute(tx);
  }
}

