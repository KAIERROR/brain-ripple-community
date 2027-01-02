import { Hono } from 'hono';
import type { Context } from 'hono';
import { sql } from 'kysely';
import { TenantId } from '@brain-ripple/contracts';
import { departedExportHeaders, departedExportLists, departedExportPartBytes, departedExportPartDocs, departedExportPartsPerHour,
  departedExportsAtOnce, departedTenants } from '@brain-ripple/contracts/kb';
import type { Audit } from './audit-port.ts';
import type { DbTransaction, openDb } from './db.ts';
import type { ExportDoc, ExportIndexRow } from './departed-parts.ts';
import { buildExportPart, exportPartNumber, exportPlan } from './departed-parts.ts';
import { ApiError } from './http.ts';
import type { RateLimiter, SlotLimiter } from './rate-limit.ts';
import { slidingWindowLimiter, slotLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;
/** The signed-in user's id (verified email), with or without a workspace membership; null when not signed in. */
export type ResolveUser = (request: Request) => Promise<string | null>;

const hourSeconds = 60 * 60;
export const departedExportLimiter = (): RateLimiter => slidingWindowLimiter(departedExportPartsPerHour, hourSeconds * 1000);
/** Every request lists all documents of the person before it can be refused or counted as a part: a limit of its own. */
const listSeconds = departedExportLists.minutes * 60;
const departedListLimiter = (): RateLimiter => slidingWindowLimiter(departedExportLists.requests, listSeconds * 1000);
/**
 * Lists at once: one per person and two in this process, for the list of workspaces and for the start of a part together.
 * With the parts being built they leave connections of the pool for the rest of the API.
 */
const listsAtOnce = 2;
/** All statements of one list together. */
const listMs = 60 * 1000;
/** Retry-After when a list or a part of theirs is being made already, or all places are taken: soon, unlike the hourly limit. */
const busySeconds = 5;
/** How much of a part is handed to the connection at a time. */
const chunk = 256 * 1024;
/** A part is in memory until it is sent; a client that reads it slower than this is cut off. */
const sendMs = 15 * 60 * 1000;
/** While a part is built, a statement that takes longer fails it, so one that is stuck does not keep the slot. */
const statementMs = 60 * 1000;
/** A part that takes longer to read than this is not given. */
const buildMs = 5 * 60 * 1000;
const limits = { docs: departedExportPartDocs, bytes: departedExportPartBytes };

/** A transaction that knows the user only: br_tenant() stays unset. */
function asUser<T>(db: Db, userId: string, run: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
    return run(tx);
  });
}

const limitStatements = (tx: DbTransaction, ms: number) =>
  sql`select set_config('statement_timeout', ${String(Math.ceil(ms))}, true)`.execute(tx);

/** Call before each statement of a list: it gets what is left of `listMs`, and none starts when nothing is left. */
function listTime(tx: DbTransaction, now: () => number): () => Promise<void> {
  const until = now() + listMs;
  return async () => {
    const left = until - now();
    // Never 0: to the database that is no limit.
    if (left <= 0) throw new Error('departed export: the list takes too long');
    await limitStatements(tx, left);
  };
}

/** Any refusal of the database (42501) is the same 404. */
async function orNotFound<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '42501') throw new ApiError('NOT_FOUND');
    throw error;
  }
}

/** The caller's own documents in the order the parts are cut in, without their texts. */
const exportIndex = (tx: DbTransaction, tenantId: string) => orNotFound(async () =>
  (await sql<ExportIndexRow>`select id, path, bytes from br_departed_export_index(${tenantId})`.execute(tx)).rows);

/** How many documents of theirs are above their level: they are in no part, and only this number is told. */
const exportHeld = (tx: DbTransaction, tenantId: string) => orNotFound(async () =>
  (await sql<{ n: number }>`select br_departed_export_held(${tenantId}) as n`.execute(tx)).rows[0].n);

/**
 * The part as a response body that calls `done` once it is sent, dropped by the client, or not sent within `ms` (then
 * the download breaks off). Until then the part stays in memory, so the caller keeps its slot that long.
 */
export function sentBody(archive: Buffer, done: () => void, ms = sendMs): ReadableStream<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(archive);
  let at = 0;
  let timer: NodeJS.Timeout | undefined;
  const end = () => { clearTimeout(timer); done(); };
  return new ReadableStream({
    start(controller) {
      timer = setTimeout(() => { controller.error(new Error('departed export: sent too slowly')); end(); }, ms);
      timer.unref();
    },
    pull(controller) {
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
      if (at < bytes.length) return;
      controller.close();
      end();
    },
    cancel: end,
    // Nothing is taken ahead of the reader, so done means sent.
  }, { highWaterMark: 0 });
}

function tooMany(c: Context, seconds: number, message: string): ApiError {
  c.header('Retry-After', String(seconds));
  return new ApiError('RATE_LIMITED', message);
}
const tooManyLists = (c: Context) => tooMany(c, listSeconds, `查詢太頻繁，請 ${String(departedExportLists.minutes)} 分鐘後再試。`);

export function departedRoutes({ db, audit, resolveUser, limiter = departedExportLimiter(),
  listLimiter = departedListLimiter(), slots = slotLimiter(departedExportsAtOnce), listSlots = slotLimiter(listsAtOnce),
  now = () => performance.now() }: {
  db: Db; audit: Audit; resolveUser: ResolveUser; limiter?: RateLimiter; listLimiter?: RateLimiter;
  slots?: SlotLimiter; listSlots?: SlotLimiter;
  /** Milliseconds, for the time limits of a list and of a part. */
  now?: () => number;
}) {
  const routes = new Hono();
  const signedIn = async (request: Request) => {
    const userId = await resolveUser(request);
    if (!userId) throw new ApiError('UNAUTHORIZED');
    return userId;
  };
  /** Before the transaction, so a request without a place never waits for a connection. */
  const enterList = (c: Context, userId: string) => {
    const leave = listSlots.enter(userId);
    if (!leave) throw tooMany(c, busySeconds, '匯出的清單正在準備，請幾秒後再試。');
    return leave;
  };

  routes.get('/', async (c) => {
    const userId = await signedIn(c.req.raw);
    if (!listLimiter.take('list:' + userId)) throw tooManyLists(c);
    const leaveList = enterList(c, userId);
    const items = await asUser(db, userId, async (tx) => {
      const inTime = listTime(tx, now);
      await inTime();
      const left = (await sql<{ tenant_id: string; name: string; export_until: Date }>`
        select tenant_id, name, export_until from br_departed_tenants() limit 100`.execute(tx)).rows;
      const listed = [];
      for (const { tenant_id, name, export_until } of left) {
        await inTime();
        const plan = exportPlan(await exportIndex(tx, tenant_id), limits);
        listed.push({ tenant_id, name, export_until: export_until.toISOString(),
          part_count: plan.parts.length, doc_count: plan.index.length, plan: plan.code });
      }
      return listed;
    }).finally(leaveList);
    return c.json(departedTenants.parse({ items }));
  });

  routes.get('/:tenantId/export', async (c) => {
    const userId = await signedIn(c.req.raw);
    const tenantId = c.req.param('tenantId');
    // Hono answers HEAD with this handler and drops the body unread, which would hold a slot until the time is up.
    if (c.req.raw.method !== 'GET') throw new ApiError('NOT_FOUND');
    const number = exportPartNumber(c.req.query('part'));
    if (!TenantId.safeParse(tenantId).success || number === null) throw new ApiError('NOT_FOUND');
    if (!listLimiter.take('part:' + userId)) throw tooManyLists(c);
    const asked = c.req.query('plan');
    const leaveList = enterList(c, userId);
    let release: () => void = () => undefined;
    try {
      const { archive, info } = await asUser(db, userId, async (tx) => {
        // The order matters: who may export (404), the plan (409), the part (404), and only then what counts as a part.
        await listTime(tx, now)();
        const index = await exportIndex(tx, tenantId);
        const plan = exportPlan(index, limits);
        if (asked === undefined ? number > 1 : asked !== plan.code) throw new ApiError('EXPORT_CHANGED');
        if (number > plan.parts.length) throw new ApiError('NOT_FOUND');
        const slot = slots.enter(userId);
        if (!slot) throw tooMany(c, busySeconds, '有另一份正在準備，請幾秒後再試。');
        release = slot;
        // The part has a place of its own from here on.
        leaveList();
        if (!limiter.take(userId + ':' + tenantId)) throw tooMany(c, hourSeconds, '匯出太頻繁，請一小時後再試。');
        await limitStatements(tx, statementMs);
        const began = now();
        // Before any text is read: a document held from here on is missing from the texts, and that stops the part.
        const held = await exportHeld(tx, tenantId);
        const part = await buildExportPart({
          plan, held, number, now: new Date(),
          read: async (from, count) => {
            // br-allow-summary-details: kb_docs bodies of the caller's own personal space, sent back only to that caller
            const { rows } = await sql<ExportDoc>`select path, body, frontmatter, updated_at
              from br_departed_export(${tenantId}, ${index.slice(from, from + count).map((row) => row.id)}::text[])`.execute(tx);
            if (now() - began > buildMs) throw new Error('departed export: the part takes too long');
            return rows;
          },
        });
        if (!part) throw new ApiError('NOT_FOUND');
        // The audit row needs the workspace, and names the session's own person (103), who stays set: from here on the
        // transaction runs nothing but the audit write.
        await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
        await audit.record(tx, {
          tenantId, actorId: userId, action: 'kb.departed_export',
          metadata: { doc_count: part.info.doc_count, bytes: part.archive.length, part: part.info.part, part_count: part.info.part_count },
        });
        return part;
      });
      const name = info.part_count === 1 ? 'personal-documents.zip'
        : `personal-documents-${String(info.part)}-of-${String(info.part_count)}.zip`;
      return c.body(sentBody(archive, release), 200, {
        'content-type': 'application/zip',
        'content-length': String(archive.length),
        'content-disposition': `attachment; filename="${name}"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
        [departedExportHeaders.part]: String(info.part),
        [departedExportHeaders.part_count]: String(info.part_count),
        [departedExportHeaders.doc_count]: String(info.doc_count),
        [departedExportHeaders.total_doc_count]: String(info.total_doc_count),
        [departedExportHeaders.plan]: info.plan,
      });
    } catch (error) {
      release();
      throw error;
    } finally {
      leaveList();
    }
  });
  return routes;
}

