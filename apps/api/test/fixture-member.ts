import { sql } from 'kysely';
import type { DbTransaction } from '../src/db.ts';

export type FixtureTier = 'core' | 'inner' | 'outer' | 'guest';

/** The tier a member row of this role started with before 078 (014's br_member_default_tier): owner/admin core. */
export const tierOfRole = (role: string): FixtureTier => role === 'owner' || role === 'admin' ? 'core' : 'outer';

/**
 * Adds `userId` to `tenantId` with `tier`, as that person. app.user_id is cleared afterwards (the system context the
 * fixtures run in), and app.tenant_id is left on `tenantId`.
 */
export async function joinAsFixture(tx: DbTransaction, tenantId: string, userId: string, tier: FixtureTier) {
  await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(tx);
  await sql`select br_join_as_fixture(${tier})`.execute(tx);
  await sql`select set_config('app.user_id', '', true)`.execute(tx);
}
