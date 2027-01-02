import { createHash } from 'node:crypto';
import { sql } from 'kysely';

import type { AuthzSync } from './authz-sync.ts';
import type { DbSession, openDb } from './db.ts';
import { parseHeading, withKb, withKbSync } from './kb.ts';
import type { KbService } from './kb.ts';

type Log = (message: string) => void;
type Db = ReturnType<typeof openDb>;

// ---- Ports -------------------------------------------------------------------------------------------------
export type EmbedKind = 'query' | 'passage';
export interface KbEmbedder {
  readonly model: { name: string; version: string; dims: number };
  embed(texts: readonly string[], kind?: EmbedKind): Promise<ArrayLike<number>[]>;
}

export interface KbExclusions {
  patterns(tenantId: string): Promise<readonly string[]>;
  excluded(path: string, patterns: readonly string[]): boolean;
}
export const noExclusions: KbExclusions = { patterns: () => Promise.resolve([]), excluded: () => false };

/** The pg-boss scheduler (scheduler.ts) as far as the index needs it. */
export interface KbJobQueue {
  work(queue: string, handler: (job: { data: object }) => Promise<unknown>,
    options?: { queue?: { policy?: 'stately' }; burstWhenReadyExceeds?: number }): Promise<unknown>;
  send(queue: string, data: object, options?: { expireInSeconds?: number }): Promise<unknown>;
  insert(queue: string, jobs: { data: object; singletonKey: string; expireInSeconds?: number; retryDelay?: number;
    retryBackoff?: boolean; retryDelayMax?: number }[]): Promise<unknown>;
}

export const kbVectorDims = 384;
export const kbEmbedQueue = 'kb-embed';
export const kbEmbedDocQueue = 'kb-embed-doc';
/** Documents per insert when the kb-embed job queues them. */
const queueBatch = 500;
/**
 * Retry of a failed kb-embed-doc job (pg-boss's default limit of 2 retries). With backoff, pg-boss waits
 * retryDelay × 2^(n-1) × (1 + random) seconds before retry n, so about 10–20 s, then 20–40 s. Without a delay, an
 * embedder that is down for a few seconds used up both retries at once.
 */
export const docJobRetry = { retryDelay: 10, retryBackoff: true, retryDelayMax: 300 } as const;
export const modelKey = (embedder: KbEmbedder) => embedder.model.name + '@' + embedder.model.version;

/** A query while stored vectors come from another model: refuse, and reindex() with the configured model. */
export class KbVectorModelMismatch extends Error {
  constructor() { super('Stored knowledge vectors were made by another model; re-embed before searching.'); }
}

/** The embedder could not answer (down, timed out, wrong count): the whole job fails and pg-boss retries it. */
export class KbEmbedderFailed extends Error {
  constructor(label: string) { super('The embedder failed: ' + label); }
}

export class KbDocumentUnindexable extends Error {
  constructor(label: string) { super('This document cannot be indexed: ' + label); }
}

export function isDocumentError(error: unknown): boolean {
  if (error instanceof KbDocumentUnindexable) return true;
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return /^(22|23|54)[0-9A-Z]{3}$/.test(code);
}

// ---- Chunks (pure; unit tested) ------------------------------------------------------------------------------
export const chunkMaxChars = 500;
const maxChunks = 2000;
const leadMaxChars = 150;

export interface KbChunk { ord: number; text: string; sha256: string }

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const chars = (text: string) => Array.from(text);

/** One chunk per heading section (the text before the first heading is its own), led by the title and heading;
 *  a long section is split at paragraphs, then hard at chunkMaxChars. Empty sections give no chunk. */
export function chunkDoc(title: string, body: string): KbChunk[] {
  const sections: { heading: string; lines: string[] }[] = [{ heading: '', lines: [] }];
  for (const line of body.split(/\r?\n/)) {
    const heading = parseHeading(line);
    if (heading) sections.push({ heading: heading.text, lines: [] });
    else sections[sections.length - 1]?.lines.push(line);
  }
  const texts: string[] = [];
  const titleText = title.trim();
  const titleChars = chars(titleText);
  for (const { heading, lines } of sections) {
    if (texts.length >= maxChunks) break;
    const content = lines.join('\n').trim();
    if (!content) continue;
    const full = titleChars.length > leadMaxChars ? titleChars.slice(0, leadMaxChars + 1)
      : titleChars.concat(chars(heading && heading !== titleText ? ' › ' + heading : ''));
    const lead = (full.length > leadMaxChars ? full.slice(0, leadMaxChars - 1).join('') + '…' : full.join('')) + '\n';
    const room = chunkMaxChars - chars(lead).length;
    let piece = '';
    let pieceLength = 0;
    const flush = () => {
      if (piece.trim()) texts.push(lead + piece.trim());
      piece = '';
      pieceLength = 0;
    };
    for (const paragraph of content.split(/\n\s*\n/)) {
      const rest = chars(paragraph.trim());
      let at = 0;
      if (pieceLength + rest.length + 2 > room) flush();
      while (rest.length - at > room) {
        flush();
        texts.push(lead + rest.slice(at, at + room).join(''));
        at += room;
      }
      const tail = rest.slice(at);
      pieceLength = piece ? pieceLength + 2 + tail.length : tail.length;
      piece = piece ? piece + '\n\n' + tail.join('') : tail.join('');
    }
    flush();
  }
  return texts.slice(0, maxChunks).map((text, ord) => ({ ord, text, sha256: sha256(text) }));
}

const vectorLiteral = (values: ArrayLike<number>) => {
  const list = Array.from(values);
  if (list.length !== kbVectorDims || !list.every(Number.isFinite)) throw new KbDocumentUnindexable('malformed vector');
  return '[' + list.join(',') + ']';
};

// ---- Index ---------------------------------------------------------------------------------------------------
export interface KbVectorHit { doc_id: string; title: string; path: string; ord: number; text: string; score: number }
export interface KbReindexResult { docs: number; embedded: number; reused: number; removed: number; failed: number }

const errorLabel = (error: unknown) => error && typeof error === 'object' && 'code' in error ? String(error.code)
  : error instanceof Error ? error.name : 'unknown';

interface StoredChunk { ord: number; content_sha256: string; model: string; embedding: string }

export class KbVectors {
  readonly db: Db;
  readonly sync: AuthzSync;
  readonly embedder: KbEmbedder;
  readonly exclusions: KbExclusions;
  private readonly log: Log;
  private readonly batch: number;
  /** Seconds a job may run before pg-boss expires it (its default, 15 minutes; tests use less). */
  private readonly jobExpireSeconds: number;
  private queue: KbJobQueue | undefined;

  constructor(db: Db, sync: AuthzSync, embedder: KbEmbedder,
    options: { exclusions?: KbExclusions; log?: Log; batch?: number; jobExpireSeconds?: number } = {}) {
    if (embedder.model.dims !== kbVectorDims) throw new Error('The knowledge index needs ' + String(kbVectorDims) + '-dimensional vectors');
    this.db = db;
    this.sync = sync;
    this.embedder = embedder;
    this.exclusions = options.exclusions ?? noExclusions;
    this.log = options.log ?? ((message) => { console.warn(message); });
    this.batch = options.batch ?? 32;
    this.jobExpireSeconds = options.jobExpireSeconds ?? 900;
  }

  get model() { return modelKey(this.embedder); }

  async reindex(tenantId: string, sourceId?: string, docId?: string): Promise<KbReindexResult> {
    const model = this.model;
    const patterns = await this.exclusions.patterns(tenantId);
    const docs = await withKbSync(this.db, tenantId, async (tx) => (await sql<{
      id: string; path: string; title: string; body: string; unindexed: boolean;
    }>`select d.id, d.path, d.title, d.body, d.archived or d.trashed_at is not null or d.held
          or s.awaiting_setup as unindexed
        from kb_docs d join kb_spaces s on s.tenant_id = d.tenant_id and s.id = d.space_id where d.tenant_id = ${tenantId}
        ${sourceId ? sql`and d.source_id = ${sourceId}` : sql``} ${docId ? sql`and d.id = ${docId}` : sql``}
        order by d.id`.execute(tx)).rows);
    const result: KbReindexResult = { docs: 0, embedded: 0, reused: 0, removed: 0, failed: 0 };
    for (const doc of docs) {
      try {
        await this.indexDoc(tenantId, model, patterns, doc, result);
      } catch (error) {
        if (!isDocumentError(error)) throw error;
        result.failed += 1;
        this.log('[kb-vectors] skipped one document: ' + errorLabel(error));
        await withKbSync(this.db, tenantId, async (tx) => sql`delete from kb_chunks where tenant_id = ${tenantId}
          and doc_id = ${doc.id} and model <> ${model}`.execute(tx));
      }
    }
    return result;
  }

  private async embedPart(texts: string[]): Promise<ArrayLike<number>[]> {
    let label = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const vectors = await this.embedder.embed(texts, 'passage');
        if (vectors.length === texts.length) return vectors;
        label = 'count';
      } catch (error) {
        label = errorLabel(error);
      }
      if (!(await this.embedderWorks())) throw new KbEmbedderFailed(label);
    }
    throw new KbDocumentUnindexable('embed ' + label);
  }

  /** One small text through the embedder: whether it is up and answers well-formed vectors. */
  private async embedderWorks() {
    try {
      const probe = await this.embedder.embed(['kb-vectors health check'], 'passage');
      return probe.length === 1 && Array.from(probe[0] ?? []).length === kbVectorDims && Array.from(probe[0] ?? []).every(Number.isFinite);
    } catch {
      return false;
    }
  }

  private async indexDoc(tenantId: string, model: string, patterns: readonly string[],
    doc: { id: string; path: string; title: string; body: string; unindexed: boolean }, result: KbReindexResult) {
    // Archived, trashed, held, excluded, or in a folder that is not set up: no text to the embedder and no stored vector.
    if (doc.unindexed || this.exclusions.excluded(doc.path, patterns)) {
      const gone = await withKbSync(this.db, tenantId, async (tx) => (await sql`delete from kb_chunks
        where tenant_id = ${tenantId} and doc_id = ${doc.id}`.execute(tx)).numAffectedRows ?? 0n);
      result.removed += Number(gone);
      return;
    }
    result.docs += 1;
    const chunks = chunkDoc(doc.title, doc.body);
    const stored = await withKbSync(this.db, tenantId, async (tx) => (await sql<StoredChunk>`select ord, content_sha256, model,
        embedding::text as embedding from kb_chunks where tenant_id = ${tenantId} and doc_id = ${doc.id} order by ord`.execute(tx)).rows);
    const same = stored.length === chunks.length && chunks.every((chunk, index) =>
      stored[index]?.content_sha256 === chunk.sha256 && stored[index].model === model);
    if (same) {
      result.reused += chunks.length;
      return;
    }
    // Protection 2: reuse any stored vector of the same text and model, whatever its old position.
    const known = new Map(stored.filter((row) => row.model === model).map((row) => [row.content_sha256, row.embedding]));
    const missing = chunks.filter((chunk) => !known.has(chunk.sha256));
    for (let start = 0; start < missing.length; start += this.batch) {
      const part = missing.slice(start, start + this.batch);
      const vectors = await this.embedPart(part.map((chunk) => chunk.text));
      part.forEach((chunk, index) => { known.set(chunk.sha256, vectorLiteral(vectors[index] ?? [])); });
    }
    try {
      // A document held meanwhile lost its vectors and takes no new ones. Nothing makes a set-up folder wait again. A
      // change that does must lock the folder's row here or delete its vectors.
      const written = await withKbSync(this.db, tenantId, async (tx) => {
        const now = (await sql<{ body: string; title: string }>`select d.body, d.title from kb_docs d
          join kb_spaces s on s.tenant_id = d.tenant_id and s.id = d.space_id
          where d.tenant_id = ${tenantId} and d.id = ${doc.id} and not s.awaiting_setup and not d.held for update of d`.execute(tx)).rows.at(0);
        if (now?.body !== doc.body || now.title !== doc.title) return false;
        await sql`delete from kb_chunks where tenant_id = ${tenantId} and doc_id = ${doc.id}`.execute(tx);
        for (const chunk of chunks) {
          await sql`insert into kb_chunks (tenant_id, doc_id, ord, text, content_sha256, model, embedding)
            values (${tenantId}, ${doc.id}, ${chunk.ord}, ${chunk.text}, ${chunk.sha256}, ${model},
              ${known.get(chunk.sha256) ?? ''}::vector)`.execute(tx);
        }
        return true;
      });
      if (!written) return;
    } catch (error) {
      // Deleted by a newer sync while embedding (foreign key), or written by a concurrent run: the next run settles it.
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code !== '23503' && code !== '23505') throw error;
      return;
    }
    result.embedded += missing.length;
    result.reused += chunks.length - missing.length;
  }

  /**
   * The asker's closest chunks. Refuses while any stored vector is from another model (protection 1). Readable
   * documents come from OpenFGA (fail closed: AuthzUnavailable propagates), excluded and archived ones are dropped,
   * and the rows are read in the knowledge role under the kb_read rule, so permissions apply on every query.
   */
  async search(session: DbSession, query: string, limit = 8): Promise<KbVectorHit[]> {
    const model = this.model;
    if (!query.trim()) return [];
    const stale = await withKbSync(this.db, session.tenantId, async (tx) => (await sql<{ stale: boolean }>`select exists (
        select from kb_chunks where tenant_id = ${session.tenantId} and model <> ${model}) as stale`.execute(tx)).rows[0]?.stale);
    if (stale) throw new KbVectorModelMismatch();
    const readable = await this.sync.authz.listReadableKbDocs(session.tenantId, session.userId);
    if (readable.length === 0) return [];
    const patterns = await this.exclusions.patterns(session.tenantId);
    const vectors = await this.embedder.embed([query], 'query');
    if (vectors.length !== 1) throw new Error('Embedder returned the wrong number of vectors');
    const literal = vectorLiteral(vectors[0]);
    const cap = Math.min(Math.max(1, limit), 50);
    return withKb(this.db, session, async (tx) => {
      const docs = (await sql<{ id: string; path: string }>`select id, path from kb_docs where tenant_id = ${session.tenantId}
        and not archived and trashed_at is null and id = any(${readable}::text[])`.execute(tx)).rows;
      const ids = docs.filter((doc) => !this.exclusions.excluded(doc.path, patterns)).map((doc) => doc.id);
      if (ids.length === 0) return [];
      const rows = (await sql<Omit<KbVectorHit, 'score'> & { score: string | number }>`select c.doc_id, d.title, d.path, c.ord, c.text,
          1 - (c.embedding <=> ${literal}::vector) as score
        from kb_chunks c join kb_docs d on d.tenant_id = c.tenant_id and d.id = c.doc_id
        where c.tenant_id = ${session.tenantId} and c.model = ${model} and c.doc_id = any(${ids}::text[])
        order by c.embedding <=> ${literal}::vector, c.doc_id, c.ord limit ${cap}`.execute(tx)).rows;
      return rows.map((row) => ({ ...row, score: Number(row.score) }));
    });
  }

  // ---- Background job --------------------------------------------------------------------------------------
  /** Registers the kb-embed and kb-embed-doc workers (one job at a time each); jobs carry ids only. */
  async start(queue: KbJobQueue) {
    this.queue = queue;
    await queue.work(kbEmbedDocQueue, async (job) => {
      const data = job.data as { tenant_id?: unknown; doc_id?: unknown };
      const tenantId = typeof data.tenant_id === 'string' && /^tnt_[A-Za-z0-9_-]{4,64}$/.test(data.tenant_id)
        ? data.tenant_id : null;
      const docId = typeof data.doc_id === 'string' && /^kbd_[A-Za-z0-9_-]{1,64}$/.test(data.doc_id) ? data.doc_id : null;
      if (!tenantId || !docId) return;
      let done: KbReindexResult;
      try {
        done = await this.reindex(tenantId, undefined, docId);
      } catch (error) {
        // pg-boss stores the error; keep it to a code so no row or text lands in pgboss.job (no `cause` on purpose).
        // eslint-disable-next-line preserve-caught-error
        throw new Error('kb-embed failed: ' + errorLabel(error));
      }
      this.log('[kb-vectors] indexed ' + String(done.docs) + ' docs: ' + String(done.embedded) + ' embedded, '
        + String(done.reused) + ' reused, ' + String(done.removed) + ' removed, ' + String(done.failed) + ' failed');
    }, { queue: { policy: 'stately' }, burstWhenReadyExceeds: 1 });
    await queue.work(kbEmbedQueue, async (job) => {
      const data = job.data as { tenant_id?: unknown; source_id?: unknown };
      const tenantId = typeof data.tenant_id === 'string' && /^tnt_[A-Za-z0-9_-]{4,64}$/.test(data.tenant_id)
        ? data.tenant_id : null;
      const sourceId = typeof data.source_id === 'string' && /^kbs_[A-Za-z0-9_-]{1,64}$/.test(data.source_id)
        ? data.source_id : undefined;
      if (!tenantId) return;
      // Held documents and those in a folder that is not set up are queued only when they still have vectors to remove.
      const ids = await withKbSync(this.db, tenantId, async (tx) => (await sql<{ id: string }>`select d.id from kb_docs d
        join kb_spaces s on s.tenant_id = d.tenant_id and s.id = d.space_id
        where d.tenant_id = ${tenantId} ${sourceId ? sql`and d.source_id = ${sourceId}` : sql``}
          and ((not s.awaiting_setup and not d.held) or exists (select from kb_chunks c where c.tenant_id = d.tenant_id and c.doc_id = d.id))
        order by d.id`.execute(tx)).rows);
      for (let start = 0; start < ids.length; start += queueBatch) {
        await queue.insert(kbEmbedDocQueue, ids.slice(start, start + queueBatch).map(({ id }) => ({
          data: { tenant_id: tenantId, doc_id: id }, singletonKey: tenantId + ':' + id, expireInSeconds: this.jobExpireSeconds,
          ...docJobRetry,
        })));
      }
      this.log('[kb-vectors] queued ' + String(ids.length) + ' docs');
    });
  }

  /**
   * Queues a reindex of one source (after its sync, or once one of its folders is set up) or of the whole workspace
   * (exclude list or model change).
   */
  async enqueue(tenantId: string, sourceId?: string) {
    if (!this.queue) return false;
    await this.queue.send(kbEmbedQueue, { tenant_id: tenantId, ...(sourceId ? { source_id: sourceId } : {}) },
      { expireInSeconds: this.jobExpireSeconds });
    return true;
  }
}

export async function startKbVectors(input: {
  db: Db; sync: AuthzSync; kb: KbService; queue: KbJobQueue; embedder: KbEmbedder; exclusions?: KbExclusions; log?: Log;
}) {
  const vectors = new KbVectors(input.db, input.sync, input.embedder, {
    ...(input.exclusions ? { exclusions: input.exclusions } : {}), ...(input.log ? { log: input.log } : {}),
  });
  await vectors.start(input.queue);
  input.kb.onSynced = async (tenantId, sourceId) => { await vectors.enqueue(tenantId, sourceId); };
  return vectors;
}

