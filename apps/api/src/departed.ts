import { Hono } from 'hono';
import { sql } from 'kysely';
import { TenantId } from '@brain-ripple/contracts';
import { departedExportsPerHour, departedTenants } from '@brain-ripple/contracts/kb';
import type { Audit } from './audit-port.ts';
import type { DbTransaction, openDb } from './db.ts';
import { ApiError } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import { zipFiles } from './zip.ts';

type Db = ReturnType<typeof openDb>;
/** The signed-in user's id (verified email), with or without a workspace membership; null when not signed in. */
export type ResolveUser = (request: Request) => Promise<string | null>;

export const departedExportLimiter = (): RateLimiter => slidingWindowLimiter(departedExportsPerHour, 60 * 60 * 1000);

/** A transaction that knows the user only: br_tenant() stays unset. */
function asUser<T>(db: Db, userId: string, run: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
    return run(tx);
  });
}

/** A zip entry name from a stored document path: no leading slash, no empty, '.' or '..' parts, ending in .md. */
export function exportName(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/').filter((part) => part !== '' && part !== '.' && part !== '..');
  const name = parts.join('/') || 'document';
  return name.toLowerCase().endsWith('.md') ? name : name + '.md';
}

export const heldNoteName = 'not-included.txt';
export const heldNote = (count: number) =>
  `有 ${String(count)} 份文件的等級高於你離開時能讀的等級，所以沒有放進這個壓縮檔。需要的話，請聯絡原本工作區的核心圈。\n`;

interface ExportRow { path: string; title: string; body: string; frontmatter: Record<string, unknown>; updated_at: Date }

function markdown(row: ExportRow): Buffer {
  // JSON strings are valid YAML double-quoted scalars.
  const front = Object.entries(row.frontmatter).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n');
  return Buffer.from('---\n' + front + '\nupdated_at: ' + JSON.stringify(row.updated_at.toISOString()) + '\n---\n\n'
    + row.body, 'utf8');
}

export function departedRoutes({ db, audit, resolveUser, limiter = departedExportLimiter() }: {
  db: Db; audit: Audit; resolveUser: ResolveUser; limiter?: RateLimiter;
}) {
  const routes = new Hono();
  const signedIn = async (request: Request) => {
    const userId = await resolveUser(request);
    if (!userId) throw new ApiError('UNAUTHORIZED');
    return userId;
  };

  routes.get('/', async (c) => {
    const userId = await signedIn(c.req.raw);
    const rows = await asUser(db, userId, async (tx) => (await sql<{ tenant_id: string; name: string; export_until: Date }>`
      select tenant_id, name, export_until from br_departed_tenants() limit 100`.execute(tx)).rows);
    return c.json(departedTenants.parse({
      items: rows.map((row) => ({ tenant_id: row.tenant_id, name: row.name, export_until: row.export_until.toISOString() })),
    }));
  });

  routes.get('/:tenantId/export', async (c) => {
    const userId = await signedIn(c.req.raw);
    const tenantId = c.req.param('tenantId');
    if (!TenantId.safeParse(tenantId).success) throw new ApiError('NOT_FOUND');
    if (!limiter.take(userId + ':' + tenantId)) throw new ApiError('RATE_LIMITED', '匯出太頻繁，請一小時後再試。');
    const zip = await asUser(db, userId, async (tx) => {
      let rows: ExportRow[];
      let held: number;
      try {
        // br-allow-summary-details: kb_docs bodies of the caller's own personal space, sent back only to that caller
        rows = (await sql<ExportRow>`select path, title, body, frontmatter, updated_at
          from br_departed_export(${tenantId})`.execute(tx)).rows;
        held = (await sql<{ n: number }>`select br_departed_export_held(${tenantId}) as n`.execute(tx)).rows[0].n;
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === '42501') {
          throw new ApiError('NOT_FOUND');
        }
        throw error;
      }
      const used = new Set<string>();
      const files = rows.map((row) => {
        let name = exportName(row.path);
        for (let copy = 2; used.has(name); copy += 1) name = exportName(row.path).replace(/\.md$/i, '-' + String(copy) + '.md');
        used.add(name);
        return { name, data: markdown(row), modified: row.updated_at };
      });
      // Documents above their level are left out; only how many there are is told. Every other name here ends in .md.
      if (held > 0) files.push({ name: heldNoteName, data: Buffer.from(heldNote(held), 'utf8'), modified: new Date() });
      const archive = zipFiles(files);
      // The audit row needs the workspace, and names the session's own person (103), who stays set: from here on the
      // transaction runs nothing but the audit write.
      await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
      await audit.record(tx, {
        tenantId, actorId: userId, action: 'kb.departed_export', metadata: { doc_count: rows.length, bytes: archive.length },
      });
      return archive;
    });
    return c.body(new Uint8Array(zip), 200, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="personal-documents.zip"',
      'cache-control': 'no-store',
    });
  });
  return routes;
}
