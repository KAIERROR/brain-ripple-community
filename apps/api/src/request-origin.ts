import type { MiddlewareHandler } from 'hono';

import { ApiError } from './http.ts';

const reads = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Reads that also write a record and use up the caller's limit. Hono answers HEAD with the GET handler. */
const writingReads = '/api/departed/';
/** Routes with their own token instead of a sign-in cookie. /api/bridges, the pairing, is not one of them. */
const tokenRoutes = ['/api/bridge/', '/api/hooks/'];

function checked(method: string, path: string, headers: Headers) {
  // Whatever carries a cookie is checked, also on a token route.
  if (tokenRoutes.some((prefix) => path.startsWith(prefix)) && !headers.has('cookie')) return false;
  return !reads.has(method) || path.startsWith(writingReads);
}

/**
 * True when the request can come from our own pages or from no page at all. An Origin decides alone: ours or not
 * (`null` is not). Without one, Sec-Fetch-Site tells a page of another site or of a neighbouring subdomain. A client
 * that sends neither is not a browser that could have added the person's cookie by itself.
 */
export function fromOwnPage(headers: Headers, trustedOrigins: ReadonlySet<string>) {
  const origin = headers.get('origin');
  if (origin !== null) return trustedOrigins.has(origin);
  const site = headers.get('sec-fetch-site');
  return site !== 'same-site' && site !== 'cross-site';
}

/** The one place that keeps other pages from acting with a person's cookie. Mount it before anything reads the database. */
export function ownPagesOnly(trustedOrigins: ReadonlySet<string>): MiddlewareHandler {
  return async (c, next) => {
    const { headers } = c.req.raw;
    const covered = checked(c.req.method, c.req.path, headers) || countedReads.some((read) => read.test(c.req.path));
    if (covered && !fromOwnPage(headers, trustedOrigins)) throw new ApiError('FORBIDDEN');
    await next();
  };
}

/** More reads that use up the caller's limit, most of them with a record. Each is one route, whole path, HEAD as well. */
const countedReads = [
  /^\/api\/departed$/,
  /^\/api\/kb\/docs\/[^/]+$/,
  /^\/api\/kb\/docs\/[^/]+\/revisions\/[^/]+$/,
  /^\/api\/dms\/[^/]+\/files\/[^/]+$/,
  /^\/api\/channels\/[^/]+\/files\/[^/]+$/,
  /^\/api\/attachments\/[^/]+$/,
  /^\/api\/search\/messages$/,
];

/** More reads that use up the caller's limit: what a message can link to, the tables, one table, an Agent's memories,
 *  the preview of a first folder setting. */
countedReads.push(
  /^\/api\/refs\/search$/,
  /^\/api\/tables$/,
  /^\/api\/tables\/[^/]+$/,
  /^\/api\/agents\/[^/]+\/memories$/,
  /^\/api\/kb\/sources\/[^/]+\/import-previews\/[^/]+$/,
);

