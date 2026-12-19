import { sql } from 'kysely';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DbTransaction } from './db.ts';

/** What this workspace calls each tier: the names it chose, the default for the rest. */
export async function tierNames(tx: DbTransaction, tenantId: string): Promise<Readonly<Record<Tier, string>>> {
  const stored = (await sql<{ tier_labels: Partial<Record<Tier, string>> }>`
    select tier_labels from tenant_settings where tenant_id = ${tenantId}`.execute(tx)).rows.at(0);
  return { ...defaultTierLabels, ...stored?.tier_labels };
}
