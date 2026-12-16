import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { channelRecord } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { tierDataCeiling } from '@brain-ripple/contracts/policy';
import { createApp } from '../src/app.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { TestAuthzSync } from './fga-test.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz(),
  () => undefined);
const tenantOf = new Map<string, string>();
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync });
let server: Server;
let base = '';

before(async () => {
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});
after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await db.destroy();
  await admin.destroy();
});

async function fixture(tiers: Record<string, Tier>) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p128_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s6p128_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-128 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-128 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - make_interval(days => 10)
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  async function call(who: string, path: string, body?: object) {
    const response = await fetch('http://' + base + '/api' + path, {
      method: body ? 'POST' : 'GET', headers: { cookie: ids[who] ?? '', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
  }
  const storedLevel = async (channelId: string) => (await sql<{ data_level: string }>`select data_level from channels
    where id = ${channelId}`.execute(admin)).rows.at(0)?.data_level;
  const channelCount = async () => Number((await sql<{ n: string }>`select count(*) as n from channels
    where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.n);
  /** A direct insert as the app role, as the person `who` (the API is not involved). */
  const insertDirect = (who: string, level: string, createdBy = ids[who] ?? '') => db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${ids[who] ?? ''}, true)`.execute(tx);
    await sql`insert into channels (id, tenant_id, name, visibility, data_level, created_by)
      values (${'chn_' + randomUUID()}, ${tenantId}, '直接寫入', 'private', ${level}, ${createdBy})`.execute(tx);
  });
  return { tenantId, ids, call, storedLevel, channelCount, insertDirect };
}

const body = (extra: object = {}) => ({ name: 'S6p128-' + randomUUID().slice(0, 8), visibility: 'private', member_ids: [], ...extra });

void test('a channel made without a level is 內部, and the record says so', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner' });
  for (const who of ['alice', 'dan']) {
    const created = await f.call(who, '/channels', body());
    assert.equal(created.status, 201, created.text);
    const channel = channelRecord.parse(created.json);
    assert.equal(channel.data_level, 'internal', who);
    assert.equal(await f.storedLevel(channel.id), 'internal', who);
  }
  const listed = (await f.call('dan', '/channels')).json as { items: { data_level: string }[] };
  assert.ok(listed.items.length >= 1 && listed.items.every((item) => item.data_level === 'internal'));
});

void test('the creator picks any level up to what they read; core reaches 極機密, inner stops at 機密', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner' });
  for (const level of ['public', 'internal', 'confidential', 'secret'] as const) {
    const created = await f.call('alice', '/channels', body({ data_level: level }));
    assert.equal(created.status, 201, level + ' ' + created.text);
    assert.equal(await f.storedLevel(channelRecord.parse(created.json).id), level);
  }
  for (const level of ['public', 'internal', 'confidential'] as const) {
    const created = await f.call('dan', '/channels', body({ data_level: level }));
    assert.equal(created.status, 201, level + ' ' + created.text);
    assert.equal(channelRecord.parse(created.json).data_level, level);
  }
});

void test('a level above the creator is refused with 403 and the plain message, and no channel is made', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner' });
  const before = await f.channelCount();
  const refused = await f.call('dan', '/channels', body({ data_level: 'secret' }));
  assert.equal(refused.status, 403, refused.text);
  assert.equal((refused.json as { error: { message: string } }).error.message, '你不能建立比自己等級高的頻道。');
  assert.equal(await f.channelCount(), before);
  assert.equal((await f.call('dan', '/channels', body({ data_level: 'top' }))).status, 400, 'an unknown level is a bad request');
});

void test('the database refuses a channel above the creator even when the API is bypassed', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner', erin: 'outer' });
  await assert.rejects(f.insertDirect('dan', 'secret'), { code: '42501' });
  await assert.rejects(f.insertDirect('erin', 'internal'), { code: '42501' }, 'outer cannot create channels at all');
  await assert.rejects(f.insertDirect('dan', 'internal', f.ids.alice), { code: '42501' }, 'created_by must be the caller');
  await f.insertDirect('dan', 'confidential');
  await f.insertDirect('alice', 'secret');
});

void test('a channel row written with no level takes the database default 內部', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner' });
  await db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${f.tenantId}, true), set_config('app.user_id', ${f.ids.dan}, true)`.execute(tx);
    const id = 'chn_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, visibility, created_by) values (${id}, ${f.tenantId}, '預設', 'private', ${f.ids.dan})`.execute(tx);
    assert.equal((await sql<{ data_level: string }>`select data_level from channels where id = ${id}`.execute(tx)).rows[0]?.data_level, 'internal');
  });
});

void test('the level a tier may create is the level it reads (authz/model.fga), in the database and in the contract', async () => {
  const model = readFileSync(new URL('../../../authz/model.fga', import.meta.url), 'utf8');
  const readers = Object.fromEntries([...model.matchAll(/define read_(public|internal|confidential|secret): any_(core|inner|outer|guest)/g)]
    .map((match) => [match[2], match[1]]));
  assert.deepEqual(readers, { core: 'secret', inner: 'confidential', outer: 'internal', guest: 'public' });
  for (const tier of ['core', 'inner', 'outer', 'guest'] as const) {
    const level = (await sql<{ level: string }>`select br_tier_max_level(${tier}) as level`.execute(admin)).rows[0]?.level;
    assert.equal(level, readers[tier], tier);
    assert.equal(tierDataCeiling[tier], readers[tier], tier + ' in the contract');
  }
});

void test('old channels are not rewritten by the migration', () => {
  const migration = readFileSync(new URL('../migrations/079-channel-default-internal.sql', import.meta.url), 'utf8')
    .split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  assert.ok(!/update\s+(public\.)?channels/i.test(migration), 'no backfill of existing channels');
});
