import { sql } from 'kysely';

import { errorCode } from './attachment-retention.ts';
import type { DbTransaction, openDb } from './db.ts';
import { parseDoc, withKbSync } from './kb.ts';
import { insertLinks, linksFrom, linkTargets } from './kb-links.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;
/** What 193 keeps of the reason. `interrupted` is not among them: the database finds that one by itself. */
type Failure = 'parse_failed' | 'write_failed' | 'timeout';
interface Place { tenant: string; source: string }

/** How long a document is left alone after its first and after its second failure. After the third it is on the list of
 *  repairs and renames pass it over, so nobody waits for it for ever. */
const waits = ['30 seconds', '2 minutes'];
/** A batch holds the lock on its source, for which a rename waits. What comes first ends it, but not before one document. */
const batchDocs = 500, batchBytes = 1_000_000, batchMs = 2000;

/** Somebody else had a lock: nothing is wrong with a document. */
const inTheWay = (error: unknown) => ['55P03', '40P01'].includes(errorCode(error));
const failureOf = (error: unknown, step: Failure): Failure => errorCode(error) === '57014' ? 'timeout' : step;

/** Documents whose links are not those of their text and that may be tried now. */
const due = (tenant: string) => sql`d.tenant_id = ${tenant} and d.links_rev < d.rev and d.trashed_at is null
  and not exists (select from kb_link_attempts a where a.tenant_id = d.tenant_id and a.doc_id = d.id and a.kind = 'link'
    and a.rev = d.rev and (a.failures = 3 or a.next_try_at > now()))`;

/** The next batch, by id. The length is asked for in bytes, which the database knows without reading the text. */
// br-allow-summary-details: body is kb_docs.body (due() is a filter the rule cannot read); only its length is used, ids go out
const nextOf = async (tx: DbTransaction, { tenant, source }: Place) => (await sql<{ id: string }>`select id from (
    select id, row_number() over (order by id) as place, sum(octet_length(body)) over (order by id) as bytes
    from (select d.id, d.body from kb_docs d where ${due(tenant)} and d.source_id = ${source} order by d.id limit ${batchDocs}) first
  ) counted where place = 1 or bytes <= ${batchBytes} order by id`.execute(tx)).rows.map((row) => row.id);

/**
 * Works out the links of documents after the sync, the import or the save that brought their text. One process of all does
 * it, on one connection, because the lock that makes it the only one belongs to the connection (193). What it is about to
 * do is committed before it begins: should a document take the whole process down, the next one tries that batch one by one
 * and so finds it.
 */
export class LinkBackfill {
  private readonly db: Db;
  private readonly syncDb: Db;
  private readonly log: Log;
  private readonly batchMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopping = false;

  constructor(db: Db, syncDb: Db, log: Log, options: { batchMs?: number } = {}) {
    this.db = db;
    this.syncDb = syncDb;
    this.log = log;
    this.batchMs = options.batchMs ?? batchMs;
  }

  start(intervalMs = 5000) {
    this.timer = setInterval(() => {
      this.running ??= this.round().finally(() => { this.running = undefined; });
    }, intervalMs);
    this.timer.unref();
  }

  /** Lets the document at hand be finished. What is left counts as no failure. */
  async stop() {
    clearInterval(this.timer);
    this.stopping = true;
    await this.running;
  }
  private stopped() { return this.stopping; }

  /** Goes on until there is nothing more that can be done now. Does nothing while another process is at it. */
  async round() {
    try {
      await this.db.connection().execute((own) => this.work(own));
    } catch (error) {
      this.log('[kb] working out links stopped (' + errorCode(error) + '); the next round goes on');
    }
  }

  private async work(own: Db) {
    let holder: string | undefined;
    const recovered = new Set<string>();
    try {
      while (!this.stopped()) {
        const places = await this.places(own);
        if (places.length === 0) return;
        if (holder === undefined) {
          const { tenant } = places[0];
          const taken = await withKbSync(own, tenant, (tx) => sql<{ ok: boolean }>`select br_kb_link_runner_take() as ok`.execute(tx));
          if (!taken.rows[0].ok) return;
          holder = tenant;
        }
        // One batch of each source in turn, so that a large one keeps no other waiting.
        let done = 0;
        for (const place of places) {
          if (this.stopped()) return;
          try {
            done += await this.batch(own, place, recovered);
          } catch (error) {
            if (!inTheWay(error)) this.log('[kb] links of source ' + place.source + ' stopped (' + errorCode(error) + ')');
          }
        }
        if (done === 0) return;
      }
    } finally {
      if (holder !== undefined) await withKbSync(own, holder, (tx) => sql`select br_kb_link_runner_release()`.execute(tx));
    }
  }

  private async places(own: Db) {
    const tenants = (await sql<{ tenant: string }>`select br_kb_tenants() as tenant`.execute(this.syncDb)).rows;
    const found: Place[] = [];
    for (const { tenant } of tenants) {
      const rows = (await withKbSync(own, tenant, (tx) => sql<{ source: string }>`select distinct d.source_id as source
        from kb_docs d where ${due(tenant)} order by 1`.execute(tx))).rows;
      found.push(...rows.map(({ source }) => ({ tenant, source })));
    }
    return found;
  }

  /** One batch of a source, in three transactions: what is begun, the work, and that it is over. Returns for how many
   *  documents something came of it. */
  private async batch(own: Db, place: Place, recovered: Set<string>) {
    const { tenant, source } = place;
    // A lock that somebody has for long, as the end of a sync does, leaves the source for a later round.
    const inTurn = <T>(operation: (tx: DbTransaction) => Promise<T>) => withKbSync(own, tenant, async (tx) => {
      await sql`select set_config('lock_timeout', '2s', true), set_config('statement_timeout', '30s', true)`.execute(tx);
      return operation(tx);
    });
    const begun = await inTurn(async (tx) => {
      // The lock was free, so whatever is still marked as begun was left by a process that is gone.
      if (!recovered.has(source)) await sql`select br_kb_link_recover(${source}, 'link', ${waits}::interval[])`.execute(tx);
      return (await sql<{ doc: string }>`select doc from br_kb_link_begin(${source}, 'link', ${await nextOf(tx, place)}::text[])`
        .execute(tx)).rows.map((row) => row.doc);
    });
    recovered.add(source);
    if (begun.length === 0) return 0;
    const tried = new Set(begun);
    try {
      return await inTurn((tx) => this.write(tx, place, tried));
    } catch (error) {
      if (inTheWay(error)) return 0;
      return await this.allFailed(own, tenant, [...tried], error);
    } finally {
      await withKbSync(own, tenant, (tx) => sql`select br_kb_link_end(${source}, 'link')`.execute(tx));
    }
  }

  /** The source is locked first and the documents by id, as everywhere, and only then are the texts and the files that links
   *  can point at read: no rename, no sync and no deletion comes in between. `tried` is kept to those that were tried. */
  private async write(tx: DbTransaction, { tenant, source }: Place, tried: Set<string>) {
    const began = performance.now();
    const there = (await sql`select from kb_sources where tenant_id = ${tenant} and id = ${source} for no key update`.execute(tx)).rows;
    if (there.length === 0) return 0;
    // One that somebody else has locked is left for the next batch.
    const docs = (await sql<{ id: string; path: string; body: string; rev: number }>`select id, path, body, rev from kb_docs
      where tenant_id = ${tenant} and source_id = ${source} and id = any(${[...tried]}::text[]) and links_rev < rev
        and trashed_at is null order by id for update skip locked`.execute(tx)).rows;
    tried.clear();
    for (const doc of docs) tried.add(doc.id);
    const targetOf = await linkTargets((await sql<{ id: string; path: string }>`select id, path from kb_docs
      where tenant_id = ${tenant} and source_id = ${source}`.execute(tx)).rows);
    tried.clear();
    for (const doc of docs) {
      if (tried.size > 0 && (this.stopped() || performance.now() - began >= this.batchMs)) break;
      tried.add(doc.id);
      await sql`savepoint one_document`.execute(tx);
      let step: Failure = 'parse_failed';
      try {
        const { links } = parseDoc(doc.path, '---\n---\n' + doc.body);
        step = 'write_failed';
        await sql`delete from kb_links where tenant_id = ${tenant} and from_doc_id = ${doc.id}`.execute(tx);
        await insertLinks(tx, tenant, linksFrom(doc.id, links, targetOf));
        await sql`update kb_docs set links_rev = ${doc.rev} where tenant_id = ${tenant} and id = ${doc.id}`.execute(tx);
        await sql`select br_kb_link_settle(${doc.id})`.execute(tx);
        await sql`release savepoint one_document`.execute(tx);
      } catch (error) {
        if (inTheWay(error)) throw error;
        await sql`rollback to savepoint one_document`.execute(tx);
        const failure = failureOf(error, step);
        const { count } = (await sql<{ count: number | null }>`select br_kb_link_failed(${doc.id}, 'link', ${doc.rev}, ${failure},
          ${waits}::interval[]) as count`.execute(tx)).rows[0];
        this.logFailure(doc.id, doc.rev, count, failure, error);
      }
    }
    return tried.size;
  }

  /** The whole transaction failed and took the counts in it along. The reason may be one that all of them share, so each is
   *  counted by itself: none of them is to wait without an end. */
  private async allFailed(own: Db, tenant: string, docs: readonly string[], error: unknown) {
    const failure = failureOf(error, 'write_failed');
    const counted = (await withKbSync(own, tenant, (tx) => sql<{ doc: string; rev: number; count: number | null }>`
      select t.doc_id as doc, t.rev, br_kb_link_failed(t.doc_id, 'link', t.rev, ${failure}, ${waits}::interval[]) as count
      from (select a.doc_id, a.rev from kb_link_attempts a where a.tenant_id = ${tenant} and a.kind = 'link'
        and a.doc_id = any(${docs}::text[]) order by a.doc_id) t`.execute(tx))).rows;
    for (const { doc, rev, count } of counted) this.logFailure(doc, rev, count, failure, error);
    return counted.filter((row) => row.count !== null).length;
  }

  /** Ids, version and codes only: what the database says about an error may repeat a name or a text. */
  private logFailure(doc: string, rev: number, count: number | null, failure: Failure, error: unknown) {
    if (count !== null) this.log('[kb] links of ' + doc + ' version ' + String(rev) + ' failed ' + String(count) + ' of 3 times ('
      + failure + ', ' + errorCode(error) + ')');
  }
}
