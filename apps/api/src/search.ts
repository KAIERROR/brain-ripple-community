import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  containsAll, decodeSearchCursor, displayText, messageSearchQuery, messageSearchResult, searchLimits, searchSnippet, searchTerms,
} from '@brain-ripple/contracts/search';
import type { MessageSearchHit } from '@brain-ripple/contracts/search';
import type { AgentAccess } from './agents.ts';
import { readDmMessagesById, readMessagesById } from './chat.ts';
import { withSession } from './db.ts';
import type { DbSession, openDb } from './db.ts';
import { ApiError } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;

/** ILIKE pattern for one term: the term itself, with LIKE wildcards taken literally. */
export const likePattern = (term: string) => '%' + term.replace(/[\\%_]/g, (char) => '\\' + char) + '%';

interface Candidate { kind: 'channel' | 'dm'; id: string; at: string }

/** br_search_messages returns at most this many rows per call (migration 039, kept in 095). */
const BATCH = searchLimits.scan + 1;
/** Hard stop per request: 20 batches. */
export const MAX_CANDIDATES = BATCH * 20;

export function searchRoutes(db: Db, { agents, limiter }: { agents: AgentAccess; limiter: RateLimiter }) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();

  routes.get('/search/messages', async (c) => {
    const parsed = messageSearchQuery.safeParse(c.req.query());
    if (!parsed.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const query = parsed.data;
    const terms = searchTerms(query.q);
    // Longest first (039 searched its index with the first one; 095 uses every term's pairs, so the order is kept only
    // for a stable query text).
    const patterns = [...terms].sort((a, b) => Array.from(b).length - Array.from(a).length).map(likePattern);
    const cursor = query.cursor ? decodeSearchCursor(query.cursor) : null;

    const result = await withSession(db, session, async (tx) => {
      // First page: enough visible hits to count up to the scan limit; later pages: one page plus one.
      const wanted = cursor ? query.limit + 1 : Math.max(query.limit, searchLimits.scan) + 1;
      const visible: { hit: Candidate; item: MessageSearchHit }[] = [];
      let after = cursor;
      let read = 0;
      for (;;) {
        const batch = (await sql<Candidate>`select kind, id,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
          from br_search_messages(${patterns}::text[], ${query.scope}, ${query.channel_id ?? null}, ${query.person_id ?? null},
            ${query.from ?? null}::timestamptz, ${query.to ?? null}::timestamptz,
            ${after?.at ?? null}::timestamptz, ${after?.id ?? null}, ${BATCH})`.execute(tx)).rows;
        read += batch.length;
        visible.push(...await visibleHits(tx, session, agents, batch, terms));
        const last = batch.at(-1);
        if (batch.length < BATCH || !last || visible.length >= wanted || read >= MAX_CANDIDATES) break;
        after = { at: last.at, id: last.id };
      }
      const page = visible.slice(0, query.limit);
      const more = visible.length > query.limit;
      const last = page.at(-1)?.hit;
      return {
        items: page.map((entry) => entry.item),
        next_cursor: more && last ? last.at + '|' + last.id : null,
        total: cursor ? null : Math.min(visible.length, searchLimits.scan),
        total_capped: !cursor && visible.length > searchLimits.scan,
      };
    });
    return c.json(messageSearchResult.parse(result));
  });

  return routes;
}

/** The candidates the reader can see now, as shown to them: re-read through RLS, redacted, and still containing every term. */
async function visibleHits(tx: Parameters<typeof readMessagesById>[0], session: DbSession, agents: AgentAccess,
  candidates: Candidate[], terms: string[]) {
  const ids = (kind: Candidate['kind']) => candidates.filter((hit) => hit.kind === kind).map((hit) => hit.id);
  const channelRows = new Map((await readMessagesById(tx, session, agents, ids('channel'))).map((row) => [row.id, row]));
  const dmRows = new Map((await readDmMessagesById(tx, session, agents, ids('dm'))).map((row) => [row.id, row]));
  const visible: { hit: Candidate; item: MessageSearchHit }[] = [];
  for (const hit of candidates) {
    const message = channelRows.get(hit.id);
    const dm = dmRows.get(hit.id);
    const shown = displayText(message?.body ?? dm?.body ?? '');
    if (hit.kind === 'channel' && message && containsAll(shown, terms)) {
      visible.push({ hit, item: {
        kind: 'channel', id: message.id, channel_id: message.channel_id, topic: message.topic,
        author_id: message.author_id, via_agent_id: message.via_agent_id, created_at: message.created_at,
        snippet: searchSnippet(shown, terms),
      } });
    } else if (hit.kind === 'dm' && dm && containsAll(shown, terms)) {
      visible.push({ hit, item: {
        kind: 'dm', id: dm.id, dm_id: dm.dm_id, author_id: dm.author_id, created_at: dm.created_at,
        snippet: searchSnippet(shown, terms),
      } });
    }
  }
  return visible;
}
