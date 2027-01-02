import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { sql } from 'kysely';
import { snapshotDailyDigest, tenantIdSchema, verifyAudit } from '@brain-ripple/audit';
import { openDb, withSystemTenant } from './db.ts';

async function run() {
  const localEnv = new URL('../../../.env', import.meta.url);
  if (existsSync(localEnv)) process.loadEnvFile(localEnv);
  const mode = process.argv[2];
  const { values } = parseArgs({ args: process.argv.slice(3), options: { tenant: { type: 'string' } } });
  const tenantId = tenantIdSchema.parse(values.tenant ?? 'tnt_belltech');
  if (mode !== 'verify' && mode !== 'digest') throw new Error('Expected verify or digest');
  // Both read whole records, which the app's own role does not.
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) throw new Error('Database URL missing');
  const db = openDb(url);

  try {
    const validateTenant = async (tx: Parameters<typeof verifyAudit>[0]) => {
      const known = await sql`select id from tenants where id = ${tenantId}`.execute(tx);
      if (known.rows.length !== 1) throw new Error('Unknown tenant');
    };
    const result = mode === 'digest'
      ? await withSystemTenant(db, tenantId, async (tx) => {
        await validateTenant(tx);
        return snapshotDailyDigest(tx, tenantId);
      })
      : await db.transaction().setIsolationLevel('repeatable read').execute(async (tx) => {
        await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
        await validateTenant(tx);
        return verifyAudit(tx, tenantId);
      });
    process.stdout.write(JSON.stringify({ tenantId, ...result }) + '\n');
    return result.firstBreak ? 1 : 0;
  } finally {
    await db.destroy();
  }
}

try {
  process.exitCode = await run();
} catch {
  process.stderr.write('Audit check could not run. Verify the tenant, local database configuration and migrations.\n');
  process.exitCode = 2;
}
