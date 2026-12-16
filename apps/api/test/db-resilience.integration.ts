import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { createPgRealtimeBus } from '../src/realtime.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to terminate connections');
const admin = openDb(adminUrl);
after(() => admin.destroy());

const run = randomUUID().slice(0, 8);
const withAppName = (name: string) => {
  const target = new URL(url);
  target.searchParams.set('application_name', name);
  return target.toString();
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function terminate(pattern: string) {
  const killed = await sql<{ pid: number }>`select pg_terminate_backend(pid) as killed, pid from pg_stat_activity
    where application_name like ${pattern} and pid <> pg_backend_pid()`.execute(admin);
  return killed.rows.length;
}

async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(25);
  return check();
}

void test('API pool and realtime bus survive terminated connections and recover', async () => {
  const logs: string[] = [];
  const name = 'br-resilience-' + run;
  const db = openDb(withAppName(name), (message) => logs.push(message));
  const app = createApp(db, () => Promise.resolve({ tenantId: 'tnt_belltech', userId: 'usr_resilience_' + run }), audit);
  const bus = createPgRealtimeBus(withAppName(name + '-bus'), (message) => logs.push(message));
  try {
    await bus.ready();
    assert.equal((await app.request('/api/channels')).status, 200);
    await bus.publish({ tenant_id: 'tnt_belltech', scope: 'channel', conversation_id: 'chn_resilience', kind: 'message.created', message_id: 'msg_resilience' });

    // Idle pooled connections and the LISTEN client are all killed by the server.
    assert.ok(await terminate(name + '%') >= 2);
    assert.ok(await until(() => logs.some((line) => line.includes('[db] pool idle connection lost (57P01)'))), logs.join('\n'));
    assert.ok(await until(() => logs.some((line) => line.includes('realtime publisher idle connection lost'))), logs.join('\n'));
    assert.ok(!logs.join('\n').includes('brain_ripple_app:'), 'logs must not include connection strings');

    // The next request opens a fresh connection; the bus listens again and can publish.
    assert.equal((await app.request('/api/channels')).status, 200);
    await bus.ready();
    await bus.publish({ tenant_id: 'tnt_belltech', scope: 'channel', conversation_id: 'chn_resilience', kind: 'message.created', message_id: 'msg_resilience' });
  } finally {
    await bus.close();
    await db.destroy();
  }
});

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => { resolve(typeof address === 'object' && address ? address.port : 0); });
    });
  });
}

void test('the API server process keeps running when the database drops its connections', async () => {
  const port = await freePort();
  const name = 'br-resilience-server-' + run;
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
    cwd: new URL('..', import.meta.url),
    env: {
      PATH: process.env.PATH, DATABASE_URL: url, API_PORT: String(port), WEB_PORT: '5199', PGAPPNAME: name,
      BETTER_AUTH_SECRET: randomUUID() + randomUUID(), ALLOWED_EMAILS: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const base = 'http://127.0.0.1:' + String(port);
  // A sign-in callback without Google configured still runs a database transaction (failed-login audit).
  const touchDatabase = async () => (await fetch(base + '/api/auth/callback/google?code=x&state=y', { redirect: 'manual' })).status;
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 100 && !healthy; attempt++) {
      healthy = await fetch(base + '/health').then((response) => response.ok, () => false);
      if (!healthy) await sleep(100);
    }
    assert.ok(healthy, stderr);
    const before = await touchDatabase();
    assert.ok(before < 500, String(before));

    assert.ok(await terminate(name + '%') >= 2);
    assert.ok(await until(() => stderr.includes('idle connection lost'), 3000), stderr);
    await sleep(500);
    assert.equal(child.exitCode, null, stderr);
    assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal(await touchDatabase(), before);
    assert.ok(!stderr.includes('brain_ripple_app:'), 'logs must not include connection strings');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => { if (child.exitCode === null) child.once('exit', resolve); else resolve(null); });
  }
});
