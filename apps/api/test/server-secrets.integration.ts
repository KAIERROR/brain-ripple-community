import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p57srv_' + suffix;
const alice = 'usr_s6p57srv_alice_' + suffix;
// Fake server secrets, none of which looks like a key: only exact matching can find them.
const fake = {
  BETTER_AUTH_SECRET: 'FAKE-auth-' + randomBytes(24).toString('hex'),
  BRIDGE_TOKEN_PEPPER: 'FAKE-pepper-' + randomBytes(12).toString('hex'),
  KB_SOURCE_EMAIL_HMAC_KEY: 'FAKE-source-email-' + randomBytes(16).toString('hex'),
  OPENFGA_API_TOKEN: 'FAKE-openfga-' + randomBytes(12).toString('hex'),
  GOOGLE_CLIENT_SECRET: 'FAKE-google-' + randomBytes(12).toString('hex'),
};
// The same pepper as the server, so a Bridge paired here is the server's Bridge too.
const app = createApp(db, (request) => Promise.resolve(request.headers.get('cookie') === 'alice' ? { tenantId, userId: alice } : null),
  audit, { authzSync: sync, bridgeTokenPepper: fake.BRIDGE_TOKEN_PEPPER });
const call = async (path: string, body: object, status = 201) => {
  const response = await app.request('/api' + path, {
    method: 'POST', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<unknown>;
};
let token = '';
let bridgeId = '';
let agentId = '';

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-57 server fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-57 server fixture', ${tenantId}, now())`
      .execute(tx);
    await tx.insertInto('user').values({ id: alice, name: alice, email: alice + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: alice, role: 'admin', createdAt: new Date() })
      .execute();
    await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${alice}`.execute(tx);
  });
  await withSession(db, { tenantId, userId: alice }, (tx) => sql`select br_create_staff(${tenantId}, ${alice})`.execute(tx));
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  agentId = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '部署助理', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '部署', skills: [], examples: [] },
  })).id;
  const paired = bridgePairResult.parse(await call('/bridges', await confirmedPair((p, b) => call(p, b), { device_name: 'S6p-57 筆電' })));
  token = paired.token;
  bridgeId = paired.bridge.id;
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

void test('the real server masks its own secrets in what a Bridge writes back', async () => {
  const asked = staffRequestResult.parse(await call('/staff/requests', { body: '@[部署助理](' + agentId + ') 整理部署設定' }));
  const task = asked.tasks[0]?.id;
  assert.ok(task, 'the mention started a task');
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId}, lease_until = now() + interval '60 seconds'
    where tenant_id = ${tenantId} and id = ${task}`.execute(admin);

  const port = await freePort();
  // The database password of DATABASE_URL is a server secret too when it has 16 characters or more.
  const password = decodeURIComponent(new URL(url).password);
  const secrets = [...Object.values(fake), ...(password.length >= 16 ? [password] : [])];
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
    cwd: new URL('..', import.meta.url), stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, DATABASE_URL: url, API_PORT: String(port), WEB_PORT: '5199', SCHEDULER: 'off', ALLOWED_EMAILS: '',
      ...fake },
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const base = 'http://127.0.0.1:' + String(port);
  const bridge = (path: string, body: object) => fetch(base + '/api/bridge' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 200 && !healthy && child.exitCode === null; attempt++) {
      healthy = await fetch(base + '/health').then((response) => response.ok, () => false);
      if (!healthy) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(healthy, stderr);

    const said = secrets.join(' 和 ');
    // One step a secret: all of them in one label are longer than a step may be.
    const events = await bridge('/tasks/' + task + '/events',
      { events: secrets.map((secret) => ({ type: 'step', label: '讀取設定 ' + secret })) });
    assert.equal(events.status, 200, await events.clone().text());
    const done = await bridge('/tasks/' + task + '/complete', {
      status: 'succeeded', text: '完成。設定是 ' + said, summary: '用了 ' + fake.BETTER_AUTH_SECRET, engine: 'claude',
      account: 'company', model_used: 'sonnet',
    });
    assert.equal(done.status, 204, await done.clone().text());

    const stored = JSON.stringify([
      (await sql`select type, payload from task_events where task_id = ${task} order by id`.execute(admin)).rows,
      (await sql`select progress, result, summary, error_message from agent_tasks where id = ${task}`.execute(admin)).rows,
      (await sql`select summary, result from run_records where task_id = ${task}`.execute(admin)).rows,
    ]);
    for (const secret of secrets) assert.ok(!stored.includes(secret), 'a server secret was stored: ' + secret.slice(0, 10));
    assert.ok(stored.includes('完成。設定是 [已遮蔽]'), stored);
    const records = (await sql<{ metadata: { source: string; masked: { rule: string; count: number }[] } }>`select metadata
      from audit_records where tenant_id = ${tenantId} and object_id = ${task} and action = 'task.secret_masked' order by seq`
      .execute(admin)).rows.map((row) => row.metadata);
    assert.deepEqual(records.map((record) => [record.source, record.masked.map((entry) => entry.rule)]),
      [['bridge_events', ['server_secret']], ['bridge_complete', ['server_secret']]]);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
  }
});
