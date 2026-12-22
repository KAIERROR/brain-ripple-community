import { sql } from 'kysely';
import type { Hono } from 'hono';
import { z } from 'zod';
import { graphUnfinishedStatuses, graphViewPage, graphViewQuery, graphViewRow, graphViewTypes } from '@brain-ripple/contracts/work-graph';
import type { GraphViewRow } from '@brain-ripple/contracts/work-graph';
import type { AuthzSync } from './authz-sync.ts';
import { withSessionReadOnly } from './db.ts';
import type { openDb } from './db.ts';
import { ApiError } from './http.ts';
import { readableLevels } from './work-claims.ts';

interface Session { tenantId: string; userId: string }

const cursorText = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([a-z]{1,16}_[A-Za-z0-9_-]{4,64})$/;
const encodeCursor = (at: string, id: string) => Buffer.from(at + '|' + id, 'utf8').toString('base64url');
function decodeCursor(cursor: string) {
  const match = cursorText.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match?.[1] || !match[2]) return null;
  const when = Date.parse(match[1]);
  if (Number.isNaN(when) || new Date(when).toISOString().slice(0, 19) !== match[1].slice(0, 19)) return null;
  return { at: match[1], id: match[2] };
}

// The count row comes back once even when the page is empty: its row columns are then null.
type Row = Omit<GraphViewRow, 'id' | 'updated_at'> & { id: string | null; updated_at: Date | null; at_key: string | null; total: number };
/** One row as the client sees it: the page-only columns (at_key, total) dropped. */
const outRow = z.object(graphViewRow.shape);

export function graphViewRoutes(graph: Hono<{ Variables: { session: Session } }>, db: ReturnType<typeof openDb>, sync: AuthzSync) {
  graph.get('/graph', async (c) => {
    const parsed = graphViewQuery.safeParse(c.req.query());
    if (!parsed.success) throw new ApiError('BAD_REQUEST');
    const { type, status, mine, limit, after } = parsed.data;
    const cursor = after === undefined ? null : decodeCursor(after);
    if (after !== undefined && !cursor) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const types = type === 'all' ? [...graphViewTypes] : [type];
    // 'type:status' pairs the reader asked for; null: any status.
    const pairs = status === 'all' ? null
      : types.flatMap((each) => (status === 'unfinished' ? graphUnfinishedStatuses[each] : [status]).map((one) => each + ':' + one));

    const rows = await withSessionReadOnly(db, session, async (tx) => {
      const levels = await readableLevels(sync, tx, session);
      return (await sql<Row>`
      with rows as (
        select 'work_item'::text as type, w.id, w.title, w.status, w.owner_id, null::text as owner_external,
          w.created_by, w.data_level, w.updated_at, w.description as detail, null::text as parent_title,
          null::text as task_id
        from work_items w where w.tenant_id = ${session.tenantId} and w.data_level = any(${levels}::text[])
        union all
        select 'wait', x.id, coalesce(nullif(left(x.reason, 120), ''), '等待'), x.status, x.waiting_on_user_id,
          x.external_description, x.created_by, null, x.updated_at, x.reason, p.title, null
        from waits x left join work_items p on p.tenant_id = x.tenant_id and p.id = x.work_item_id
          and p.data_level = any(${levels}::text[])
        where x.tenant_id = ${session.tenantId}
        union all
        select 'decision', d.id, d.title, d.status, d.decided_by, null, d.created_by, null, d.updated_at,
          case when d.decision <> '' then d.decision else d.context end, null, null
        from decisions d where d.tenant_id = ${session.tenantId} and d.data_level = any(${levels}::text[])
        union all
        select 'run_record', r.id, coalesce(nullif(left(r.summary, 120), ''), '執行紀錄'), r.status, r.actor, null,
          r.created_by, null, r.updated_at, r.result, p.title, r.task_id
        from run_records r left join work_items p on p.tenant_id = r.tenant_id and p.id = r.work_item_id
          and p.data_level = any(${levels}::text[])
        where r.tenant_id = ${session.tenantId}
      ),
      filtered as (
        select * from rows
        where type = any(${types}::text[])
          and (${pairs}::text[] is null or type || ':' || status = any(${pairs}::text[]))
          -- 「我的」: what I own, wait on or decide; a run record also when I started it (its actor is often an Agent).
          and (not ${mine}::boolean or owner_id = ${session.userId} or (type = 'run_record' and created_by = ${session.userId}))
      ),
      page as (
        select *, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at_key from filtered
        where ${cursor === null}::boolean
          or (updated_at, id) < (${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::text)
        order by updated_at desc, id desc limit ${limit + 1}
      )
      select page.*, counted.total from (select count(*)::int as total from filtered) counted
        left join page on true
      order by page.updated_at desc nulls last, page.id desc`.execute(tx)).rows;
    });

    const total = rows[0]?.total ?? 0;
    const found = rows.filter((row) => row.id !== null);
    const items = found.slice(0, limit);
    const last = items.at(-1);
    return c.json(graphViewPage.parse({
      items: items.map((row) => outRow.parse({ ...row, updated_at: row.updated_at?.toISOString() })),
      total,
      next_after: found.length > limit && last?.at_key && last.id ? encodeCursor(last.at_key, last.id) : null,
    }));
  });
}
