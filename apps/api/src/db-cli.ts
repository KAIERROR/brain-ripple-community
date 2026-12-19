import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { sql } from 'kysely';
import { attachmentLimits, saveAttachmentLimits } from './attachment-limits.ts';
import { openDb } from './db.ts';

const localEnv = new URL('../../../.env', import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

const url = process.env.DATABASE_MIGRATION_URL;
if (!url) throw new Error('DATABASE_MIGRATION_URL is required');

const db = openDb(url);
try {
  if (process.argv[2] === 'migrate') {
    const limits = attachmentLimits(process.env);
    const directory = new URL('../migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort();
    await db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(431054329)`.execute(tx);
      await sql`create table if not exists brain_ripple_migrations (name text primary key)`.execute(tx);
      for (const file of files) {
        const applied = await sql`select name from brain_ripple_migrations where name = ${file}`.execute(tx);
        if (applied.rows.length) continue;
        await sql.raw(await readFile(new URL(file, directory), 'utf8')).execute(tx);
        await sql`insert into brain_ripple_migrations (name) values (${file})`.execute(tx);
      }
      await saveAttachmentLimits(tx, limits);
    });
  } else if (process.argv[2] === 'seed') {
    await db.transaction().execute(async (tx) => {
      await sql`insert into tenants (id,name) values ('tnt_belltech','Bell Tech') on conflict do nothing`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt")
        values ('tnt_belltech','Bell Tech','bell-tech',now()) on conflict do nothing`.execute(tx);
      await sql`insert into spaces (id, tenant_id, created_by, name, description, status)
        values ('spc_default','tnt_belltech','usr_system','Bell Tech','','active') on conflict do nothing`.execute(tx);
    });
  } else {
    throw new Error('Expected migrate or seed');
  }
} finally {
  await db.destroy();
}
