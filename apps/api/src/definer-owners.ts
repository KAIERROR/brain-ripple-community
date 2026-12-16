import { sql } from 'kysely';
import type { openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;

export interface OwnerWithoutBypass { owner: string; functions: string[] }

/** SECURITY DEFINER functions in the public schema (all of them, not only br_; review round 2) whose owner is neither
 *  superuser nor BYPASSRLS. */
export async function definerOwnersWithoutBypass(db: Db): Promise<OwnerWithoutBypass[]> {
  return (await sql<OwnerWithoutBypass>`select r.rolname as owner, array_agg(p.proname::text order by p.proname) as functions
    from pg_proc p join pg_roles r on r.oid = p.proowner
    where p.prosecdef and p.pronamespace = 'public'::regnamespace
      and not (r.rolsuper or r.rolbypassrls)
    group by r.rolname order by r.rolname`.execute(db)).rows;
}

/** Throws a clear error (the server does not start) when definerOwnersWithoutBypass finds any. */
export async function assertDefinerOwnersBypassRls(db: Db): Promise<void> {
  const found = await definerOwnersWithoutBypass(db);
  if (found.length === 0) return;
  const detail = found.map(({ owner, functions }) => owner + ' (' + String(functions.length) + ' functions, e.g. '
    + functions.slice(0, 3).join(', ') + ')').join('; ');
  throw new Error('Database roles: SECURITY DEFINER functions are owned by a role without BYPASSRLS: ' + detail
    + '. Without it they silently skip rows behind forced row security. Run migrations as a role with BYPASSRLS'
    + ' (ALTER ROLE <owner> BYPASSRLS) and start again.');
}
