import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';
import { assertDefinerOwnersBypassRls, definerOwnersWithoutBypass } from '../src/definer-owners.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated database');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});

void test('the migrated database passes: every definer owner bypasses row security (all definers, not only br_)', async () => {
  assert.deepEqual(await definerOwnersWithoutBypass(db), []);
  await assertDefinerOwnersBypassRls(db);
});

void test('one definer function owned by a role without BYPASSRLS stops the start with a clear error', async () => {
  const role = 'br_nobypass_' + randomUUID().slice(0, 8);
  await sql`${sql.raw('create role ' + role + ' nologin nosuperuser nobypassrls in role brain_ripple')}`.execute(admin);
  try {
    await sql`${sql.raw('alter function br_departed_dm_file_tenants() owner to ' + role)}`.execute(admin);
    assert.deepEqual(await definerOwnersWithoutBypass(db), [{ owner: role, functions: ['br_departed_dm_file_tenants'] }]);
    // The real server refuses to start (exits with the error) instead of serving.
    const started = await startServer();
    assert.equal(started.served, false, 'the server must not start');
    assert.notEqual(started.code, 0);
    assert.match(started.stderr, /without BYPASSRLS/);
    // The files:purge-member command refuses too, before deleting anything.
    const cli = await runCli();
    assert.notEqual(cli.code, 0);
    assert.match(cli.stderr, /without BYPASSRLS/);
    await assert.rejects(assertDefinerOwnersBypassRls(db), (error: Error) => {
      assert.match(error.message, new RegExp(role + ' \\(1 functions, e\\.g\\. br_departed_dm_file_tenants\\)'));
      assert.match(error.message, /BYPASSRLS/);
      return true;
    });
  } finally {
    await sql`alter function br_departed_dm_file_tenants() owner to brain_ripple`.execute(admin);
    await sql`${sql.raw('drop role ' + role)}`.execute(admin);
  }
  await assertDefinerOwnersBypassRls(db);
});

/** Runs src/server.ts on a spare local port; `served` when it was still running after 20 seconds (then stopped). */
function startServer(): Promise<{ served: boolean; code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
      env: {
        ...process.env, DATABASE_URL: url, BETTER_AUTH_SECRET: randomBytes(24).toString('hex'), API_PORT: '4531',
        WEB_PORT: '4532', SCHEDULER: 'off', AUTHZ_MODE: 'none', OPENFGA_API_URL: '',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => { child.kill(); resolve({ served: true, code: null, stderr }); }, 20_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ served: false, code, stderr });
    });
  });
}

/** Runs the files:purge-member command (a dry run) and returns how it ended. */
function runCli(): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/attachment-purge-cli.ts',
      '--as', 'usr_nobody_0000', '--member', 'usr_nobody_0001', '--reason', 'left'], {
      env: { ...process.env, DATABASE_URL: url }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('exit', (code) => { resolve({ code, stderr }); });
  });
}

void test('a definer function without the br_ prefix counts too (review round 2: all of public)', async () => {
  const id = randomUUID().slice(0, 8);
  const role = 'br_nobypass_' + id;
  const probe = 'zz_definer_probe_' + id;
  await sql`${sql.raw('create role ' + role + ' nologin nosuperuser nobypassrls in role brain_ripple')}`.execute(admin);
  try {
    await sql`${sql.raw('create function ' + probe + '() returns integer language sql security definer set search_path = pg_catalog as $$ select 1 $$')}`
      .execute(admin);
    await sql`${sql.raw('alter function ' + probe + '() owner to ' + role)}`.execute(admin);
    assert.deepEqual(await definerOwnersWithoutBypass(db), [{ owner: role, functions: [probe] }]);
  } finally {
    await sql`${sql.raw('drop function if exists ' + probe + '()')}`.execute(admin);
    await sql`${sql.raw('drop role ' + role)}`.execute(admin);
  }
  assert.deepEqual(await definerOwnersWithoutBypass(db), []);
});
