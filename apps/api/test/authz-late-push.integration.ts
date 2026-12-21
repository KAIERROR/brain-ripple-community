// a push to the permission service that was given up on is not cancelled; it can land any time later. It must
// not bring back rights that a newer push has taken away: the fence (packages/authz SyncFence) has it refused whole.
// Every kind of object is tried with a write held on the network (real OpenFGA only) and with a push that stalls in this
// process after it read the database (also on the in-memory authz). Fake people; nothing leaves the local services.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { memoryAuthz, withTimeout } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import { openDb, withSession } from '../src/db.ts';
import { TestAuthzSync, fgaTestOptions } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
// Two sides of one test that wait for each other would never end: a change that waits 20 s for a row fails instead, so
// the test turns red and everything it holds is let go.
const limited = (address: string) => {
  const parsed = new URL(address);
  parsed.searchParams.set('options', '-c lock_timeout=20s');
  return parsed.href;
};
const db = openDb(limited(url));
const admin = openDb(limited(adminUrl));
const fgaUrl = process.env.OPENFGA_TEST_URL;

/** One push to stop on its way; `outcome` says what became of it once it was let go. */
interface Hold { match: (text: string) => boolean; release: Promise<unknown>; caught: () => void; outcome: (refused: boolean) => void }
const networkHolds = new Set<Hold>();
const processHolds = new Set<Hold>();
const take = (holds: Set<Hold>, text: string) => {
  const hold = [...holds].find((one) => one.match(text));
  if (hold) { holds.delete(hold); hold.caught(); }
  return hold;
};

// In front of the real OpenFGA: passes everything on, but keeps a held Write until the test lets it go, also after the
// client has closed the connection.
const proxy = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => void (async () => {
    const body = Buffer.concat(chunks);
    const hold = req.url?.endsWith('/write') ? take(networkHolds, body.toString()) : undefined;
    await hold?.release;
    const answer = await fetch(String(fgaUrl) + (req.url ?? ''), { method: req.method,
      headers: { 'content-type': 'application/json', authorization: req.headers.authorization ?? '' },
      ...(body.length > 0 ? { body } : {}) });
    const text = await answer.text();
    hold?.outcome(answer.status === 400);
    if (!res.destroyed) { res.writeHead(answer.status, { 'content-type': 'application/json' }); res.end(text); }
  })().catch(() => { res.destroy(); }));
});
let inner: Authz;
let sync: TestAuthzSync;
before(async () => {
  await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
  inner = fgaUrl ? openFgaAuthz({ apiUrl: 'http://127.0.0.1:' + String((proxy.address() as AddressInfo).port), ...fgaTestOptions })
    : memoryAuthz();
  // Stalls inside withTimeout, like a slow connection pool: the caller has given up, the call itself goes on.
  const stalling = <A extends unknown[]>(type: AuthzObject['type'], call: (...args: A) => Promise<void>) => async (...args: A) => {
    const hold = take(processHolds, type + JSON.stringify(args));
    await hold?.release;
    try { await call(...args); } catch (error) { hold?.outcome(true); throw error; }
    hold?.outcome(false);
  };
  sync = new TestAuthzSync(db, withTimeout({ ...inner,
    writeAgentGrants: stalling('agent', (...args) => inner.writeAgentGrants(...args)),
    syncChannelMembers: stalling('channel', (...args) => inner.syncChannelMembers(...args)),
    syncGroupMembers: stalling('group', (...args) => inner.syncGroupMembers(...args)),
    syncOrgUnit: stalling('org_unit', (...args) => inner.syncOrgUnit(...args)),
    syncTenantTiers: stalling('tenant', (...args) => inner.syncTenantTiers(...args)),
    syncKbSpace: stalling('kb_space', (...args) => inner.syncKbSpace(...args)),
    syncKbDoc: stalling('kb_doc', (...args) => inner.syncKbDoc(...args)),
    syncDataTable: stalling('data_table', (...args) => inner.syncDataTable(...args)),
  }, 2000), () => undefined, { retry: { off: 'the test pushes every object itself, in a fixed order' } });
});
after(async () => {
  await new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections(); });
  await db.destroy();
  await admin.destroy();
});

const newId = (prefix: string) => prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 24);

async function people(tenantId: string, ids: readonly string[], tier: string) {
  for (const id of ids) {
    await admin.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
  }
  await setTier(tenantId, ids, tier);
}
const setTier = (tenantId: string, ids: readonly string[], tier: string) => sql`update member_tiers set tier = ${tier}
  where tenant_id = ${tenantId} and user_id in (${sql.join(ids)})`.execute(admin);
async function workspace() {
  const tenantId = newId('tnt');
  await sql`insert into tenants (id, name) values (${tenantId}, 'late push fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'late push fixture', ${tenantId}, now())`.execute(admin);
  return tenantId;
}
/** Marks the object pending and pushes it once; true when OpenFGA and the database agree again. */
async function push(tenantId: string, object: AuthzObject) {
  await sync.markPendingCommitted(tenantId, object);
  return sync.flush(tenantId, [object]);
}
/** The same until it is confirmed: on a loaded machine one push can pass the 2 s. */
async function pushed(tenantId: string, object: AuthzObject) {
  for (let left = 10; left > 0; left -= 1) if (await push(tenantId, object)) return;
  assert.fail(object.type + ' was never confirmed');
}

/** A change to the database, made as the admin role unless it brings its own session. */
interface Change { execute: (as: typeof admin) => Promise<unknown> }
interface Kind {
  object: AuthzObject;
  /** Only the push that gives the right contains this: in its OpenFGA Write, and in its call in this process. */
  gives: { network: string; process: string };
  wide: Change;
  narrow: Change;
  /** For a kind whose `narrow` waits until a running push has ended: the same change without that wait. */
  narrowMidPush?: Change;
  may: () => Promise<boolean>;
}
/** A workspace where `ann` gets and loses a right through each kind of object. Nothing is pushed for those yet. */
async function world() {
  const t = await workspace();
  const ann = newId('usr');
  const boss = newId('usr');
  await people(t, [ann], 'outer');
  await people(t, [boss], 'core');
  const source = newId('kbs');
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${source}, ${t}, 'late push', 'fixture/vault', 'main', ${boss}, 60, ${boss})`.execute(admin);
  const others: AuthzObject[] = [];
  const space = async (kind: string, unit: string | null = null) => {
    const id = newId('ksp');
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, unit_id, awaiting_setup)
      values (${id}, ${t}, ${source}, ${id}, ${kind}, ${kind === 'personal' ? boss : null}, ${unit}, true)`.execute(admin);
    await openSpaces(admin, t, [id]);
    others.push({ type: 'kb_space', id });
    return id;
  };
  const doc = async (spaceId: string, level = 'internal', share?: ['group' | 'channel', string]) => {
    const id = newId('kbd');
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
      values (${id}, ${t}, ${source}, ${spaceId}, ${id + '.md'}, 'late push', '假資料', ${level}, ${level}, ${'0'.repeat(40)})`.execute(admin);
    if (share) {
      await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values (${t}, ${id}, ${share[0]}, ${share[1]})`.execute(admin);
    }
    others.push({ type: 'kb_doc', id });
    return id;
  };
  const reads = (id: string) => () => inner.canReadKbDoc(t, ann, id);
  const bossOnly = await space('personal');

  const channel = newId('chn');
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
    values (${channel}, ${t}, ${channel}, '', 'private', ${boss})`.execute(admin);
  const group = newId('grp');
  await sql`insert into groups (id, tenant_id, name, created_by) values (${group}, ${t}, ${group}, ${boss})`.execute(admin);
  const unit = newId('ou');
  await sql`insert into org_units (id, tenant_id, kind, name, created_by) values (${unit}, ${t}, 'project', ${unit}, ${boss})`.execute(admin);
  await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
    values (${t}, ${unit}, 'user', ${boss}, 'lead', ${boss})`.execute(admin);
  const agent = newId('agt');
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability, home_channel_id, position_tier)
    values (${agent}, ${t}, 'team', ${agent}, ${boss}, 'test', 'bridge', '{"engine":"claude","model":""}',
      '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, 'core')`.execute(admin);
  const opened = await space('personal');
  const levelled = await doc(await space('tenant'), 'secret');
  // Data tables stamp and check the signed-in person (migration 129), so the admin role cannot write them.
  const asBoss = (change: RawBuilder<unknown>): Change =>
    ({ execute: () => withSession(db, { tenantId: t, userId: boss }, (tx) => change.execute(tx)) });
  const table = newId('dt');
  await asBoss(sql`insert into data_tables (tenant_id, id, name, scope, data_level)
    values (${t}, ${table}, 'late push', 'tenant', 'secret')`).execute(admin);

  const inChannel = await doc(bossOnly, 'internal', ['channel', channel]);
  const inGroup = await doc(bossOnly, 'internal', ['group', group]);
  const inUnit = await doc(await space('unit', unit));
  const inOpened = await doc(opened);
  const kinds: Record<'tenant' | 'channel' | 'group' | 'agent' | 'kb_space' | 'kb_doc' | 'org_unit' | 'data_table', Kind> = {
    tenant: { object: { type: 'tenant', id: t }, gives: { network: 'user:' + ann, process: ann },
      wide: sql`update member_tiers set tier = 'inner' where tenant_id = ${t} and user_id = ${ann}`,
      narrow: sql`update member_tiers set tier = 'outer' where tenant_id = ${t} and user_id = ${ann}`,
      may: () => inner.checkTenant(t, ann, 'read_confidential') },
    channel: { object: { type: 'channel', id: channel }, gives: { network: 'user:' + ann, process: ann },
      wide: sql`insert into channel_members (tenant_id, channel_id, user_id, role) values (${t}, ${channel}, ${ann}, 'member')`,
      narrow: sql`delete from channel_members where tenant_id = ${t} and channel_id = ${channel} and user_id = ${ann}`,
      may: reads(inChannel) },
    group: { object: { type: 'group', id: group }, gives: { network: 'user:' + ann, process: ann },
      wide: sql`insert into group_members (tenant_id, group_id, user_id) values (${t}, ${group}, ${ann})`,
      narrow: sql`delete from group_members where tenant_id = ${t} and group_id = ${group} and user_id = ${ann}`,
      may: reads(inGroup) },
    agent: { object: { type: 'agent', id: agent }, gives: { network: 'tier_outer', process: '"position":"outer"' },
      wide: sql`update agents set position_tier = 'outer' where tenant_id = ${t} and id = ${agent}`,
      narrow: sql`update agents set position_tier = 'core' where tenant_id = ${t} and id = ${agent}`,
      may: async () => await inner.useLevel(t, ann, agent) === 'assign' },
    kb_space: { object: { type: 'kb_space', id: opened }, gives: { network: 'tenant_wide', process: '"kind":"tenant"' },
      wide: sql`update kb_spaces set kind = 'tenant', owner_id = null where tenant_id = ${t} and id = ${opened}`,
      narrow: sql`update kb_spaces set kind = 'personal', owner_id = ${boss} where tenant_id = ${t} and id = ${opened}`,
      may: reads(inOpened) },
    kb_doc: { object: { type: 'kb_doc', id: levelled }, gives: { network: 'level_internal', process: '"level":"internal"' },
      wide: sql`update kb_docs set declared_level = 'internal', data_level = 'internal' where tenant_id = ${t} and id = ${levelled}`,
      narrow: sql`update kb_docs set declared_level = 'secret', data_level = 'secret' where tenant_id = ${t} and id = ${levelled}`,
      may: reads(levelled) },
    org_unit: { object: { type: 'org_unit', id: unit }, gives: { network: 'user:' + ann, process: ann },
      wide: sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
        values (${t}, ${unit}, 'user', ${ann}, 'member', ${boss})`,
      narrow: sql`delete from org_unit_members where tenant_id = ${t} and unit_id = ${unit} and member_id = ${ann}`,
      may: reads(inUnit) },
    data_table: { object: { type: 'data_table', id: table }, gives: { network: 'level_internal', process: '"level":"internal"' },
      wide: asBoss(sql`update data_tables set data_level = 'internal' where tenant_id = ${t} and id = ${table}`),
      narrow: asBoss(sql`update data_tables set data_level = 'secret' where tenant_id = ${t} and id = ${table}`),
      // A table marks itself pending in its own transaction (a trigger), so it waits for the row a push has locked; the
      // last test here is about that. Without its triggers it does not wait: the order inside the push holds by itself.
      narrowMidPush: { execute: () => admin.transaction().execute(async (tx) => {
        await sql`set local session_replication_role = replica`.execute(tx);
        await sql`update data_tables set data_level = 'secret' where tenant_id = ${t} and id = ${table}`.execute(tx);
      }) },
      may: () => inner.checkDataTable(t, ann, table, 'read') },
  };
  return { t, kinds, others };
}

type Where = 'network' | 'process';
function deferred<T>() {
  let resolve: (value: T) => void = () => { /* replaced below */ };
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
/** The next push of the object whose text contains `gives` stops on its way until release(). */
function holdNext(where: Where, object: AuthzObject, gives: string) {
  const gate = deferred<undefined>();
  const caught = deferred<undefined>();
  const outcome = deferred<boolean>();
  const [about, holds] = where === 'network' ? ['"' + object.type + ':' + object.id + '"', networkHolds] : ['"' + object.id + '"', processHolds];
  holds.add({ match: (text) => text.includes(about) && text.includes(gives) && (where === 'network' || text.startsWith(object.type + '[')),
    release: gate.promise, caught: () => { caught.resolve(undefined); }, outcome: outcome.resolve });
  return { caught: caught.promise, release: () => { gate.resolve(undefined); return outcome.promise; } };
}

/** The right is given, that push hangs and is given up on, the right is taken away again, and then the push lands. */
async function lateGrant(name: string, t: string, kind: Kind, where: Where, isFirst: boolean) {
  const say = `${name}, ${where}${isFirst ? ', first push ever' : ''}: `;
  if (!isFirst) {
    await pushed(t, kind.object);
    assert.equal(await kind.may(), false, say + 'no right to begin with');
  }
  await kind.wide.execute(admin);
  const held = holdNext(where, kind.object, kind.gives[where]);
  assert.equal(await push(t, kind.object), false, say + 'the push is given up on');
  await held.caught;
  if (!isFirst) {
    await pushed(t, kind.object);
    assert.equal(await kind.may(), true, say + 'the retry gives the right');
  }
  await kind.narrow.execute(admin);
  await pushed(t, kind.object);
  assert.equal(await kind.may(), false, say + 'the right is taken away');
  const refused = await held.release();
  assert.equal(await kind.may(), false, say + 'the late push does not bring the right back');
  assert.equal(refused, true, say + 'the late push is refused');
}

// A late push of … (`where`: lost between the client and OpenFGA, or stalled in this process).
const late = {
  tenant: 'workspace tiers: a late push cannot bring back a right that was taken away',
  channel: 'channel members: a late push cannot bring back a right that was taken away',
  group: 'group members: a late push cannot bring back a right that was taken away',
  agent: 'agent settings: a late push cannot bring back a right that was taken away',
  kb_space: 'knowledge space: a late push cannot bring back a right that was taken away',
  kb_doc: 'knowledge document: a late push cannot bring back a right that was taken away',
  org_unit: 'department people: a late push cannot bring back a right that was taken away',
  data_table: 'data table: a late push cannot bring back a right that was taken away',
} as const;
for (const name of Object.keys(late) as (keyof typeof late)[]) {
  for (const where of ['network', 'process'] as const) {
    void test(`${late[name]} (${where})`,
      { skip: where === 'network' && !fgaUrl && 'needs a real OpenFGA (OPENFGA_TEST_URL)' }, async () => {
        await Promise.all([false, true].map(async (isFirst) => {
          const { t, kinds, others } = await world();
          const kind = kinds[name];
          for (const { object } of Object.values(kinds)) if (object.id !== kind.object.id) await pushed(t, object);
          for (const object of others) if (object.id !== kind.object.id) await pushed(t, object);
          await lateGrant(name, t, kind, where, isFirst);
        }));
      });
  }
}

void test('the state to push is read after the fence, never before it', { timeout: 60_000 }, async () => {
  for (const name of Object.keys(late) as (keyof typeof late)[]) {
    const { t, kinds } = await world();
    const { object, wide, narrow, narrowMidPush = narrow, gives } = kinds[name];
    await wide.execute(admin);
    let sent = '';
    const record = (...args: unknown[]) => { sent += JSON.stringify(args); return Promise.resolve(); };
    const order = new TestAuthzSync(db, { ...inner,
      // The right is taken away while the fence is read: a push that had read the state first would still give it.
      syncFence: async (...args) => { await narrowMidPush.execute(admin); return inner.syncFence(...args); },
      writeAgentGrants: record, syncChannelMembers: record, syncGroupMembers: record, syncOrgUnit: record,
      syncTenantTiers: record, syncKbSpace: record, syncKbDoc: record, syncDataTable: record,
    }, () => undefined, { retry: { off: 'one push, by hand' } });
    await order.markPendingCommitted(t, object);
    assert.equal(await order.flush(t, [object]), true, name + ': pushed');
    assert.ok(sent.includes(object.id), name + ': the push went out');
    // Tiers list everybody with a tier, so there the tier tells, not the person.
    assert.ok(!sent.includes(name === 'tenant' ? '"tier":"inner"' : gives.process), name + ': the newest state was sent');
  }
});

void test('what waits is pushed in a fixed order: the company, groups, channels, Agents, then everything else by id, documents last', { timeout: 60_000 }, async () => {
  const { t, kinds, others } = await world();
  const more = [newId('grp'), newId('grp')].map((id) => ({ type: 'group', id }) as const);
  for (const { id } of more) {
    await sql`insert into groups (id, tenant_id, name, created_by) select ${id}, ${t}, ${id}, created_by from groups
      where tenant_id = ${t} limit 1`.execute(admin);
  }
  for (const object of [...others, ...Object.values(kinds).map((kind) => kind.object), ...more]) await sync.markPendingCommitted(t, object);
  const waiting = (await sql<{ type: string; id: string }>`select object_type as type, object_id as id from authz_sync
    where tenant_id = ${t} and version <> synced_version`.execute(admin)).rows;
  assert.deepEqual([...new Set(waiting.map((object) => object.type))].sort(), Object.keys(kinds).sort(), 'control: every kind of object waits');
  const first = ['tenant', 'group', 'channel', 'agent'];
  // Of everything else the documents are last: there can be many, and their spaces go before them.
  const place = ({ type, id }: { type: string; id: string }) =>
    [first.includes(type) ? first.indexOf(type) : first.length + (type === 'kb_doc' ? 1 : 0), type, id].join(' ');
  const sent: { type: string; id: string }[] = [];
  const order = new TestAuthzSync(db, { ...inner,
    // Every push asks for its fence once, before anything else.
    syncFence: (tenantId, type, id) => { sent.push({ type, id }); return inner.syncFence(tenantId, type, id); },
  }, () => undefined, { retry: { off: 'one round, by hand' } });
  assert.equal(await order.reconcile(t), true, 'everything is confirmed');
  assert.deepEqual(sent.map(place), waiting.map(place).sort());
});

void test('a change of more than one Write: each of its Writes is refused when it lands late',
  { skip: !fgaUrl && 'needs a real OpenFGA (OPENFGA_TEST_URL)' }, async () => {
    const t = await workspace();
    const object = { type: 'tenant', id: t } as const;
    const many = Array.from({ length: 130 }, () => newId('usr')).sort();
    await people(t, many, 'outer');
    await pushed(t, object);
    const inner130 = async () => (await Promise.all(many.map((id) => inner.checkTenant(t, id, 'read_confidential')))).filter(Boolean).length;
    // 130 outer tuples go, 130 inner ones come: three Writes. One round per Write that gives somebody a right.
    for (const at of [0, 129]) {
      await setTier(t, many, 'inner');
      const held = holdNext('network', object, JSON.stringify({ user: 'user:' + many[at], relation: 'inner' }).slice(1, -1));
      assert.equal(await push(t, object), false, 'the push is given up on');
      await held.caught;
      await pushed(t, object);
      assert.equal(await inner130(), 130, 'the retry gives the right');
      await setTier(t, many, 'outer');
      await pushed(t, object);
      assert.equal(await held.release(), true, 'the late Write is refused');
      assert.equal(await inner130(), 0, 'nobody got it back');
    }
  });

void test('a data table lowered during a push waits until that push has ended, and the next push takes the right away',
  { timeout: 60_000 }, async () => {
    const { t, kinds, others } = await world();
    const { object, wide, narrow, gives, may } = kinds.data_table;
    for (const other of [...Object.values(kinds).map((kind) => kind.object), ...others]) await pushed(t, other);
    assert.equal(await may(), false, 'no right to begin with');
    await wide.execute(admin);
    const waits = async () => (await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query like 'update data_tables%'`.execute(admin)).rows[0]?.n === 1;
    const sent: string[] = [];
    let isLowered = false;
    let lowering: Promise<void> | undefined;
    const order = new TestAuthzSync(db, { ...inner,
      syncFence: async (...args) => {
        // Started, not awaited: it cannot end before this push does.
        lowering ??= narrow.execute(admin).then(() => { isLowered = true; });
        while (!await waits()) {
          assert.equal(isLowered, false, 'the change did not wait for the push');
          await new Promise((resolve) => { setTimeout(resolve, 20); });
        }
        return inner.syncFence(...args);
      },
      syncDataTable: async (...args) => {
        await inner.syncDataTable(...args);
        sent.push(JSON.stringify(args));
        assert.equal(isLowered, false, 'the change waits until the push has ended');
      },
    }, () => undefined, { retry: { off: 'two pushes, by hand' } });
    assert.equal(await order.flush(t, [object]), true, 'the push is confirmed');
    assert.ok(sent.length === 1 && sent[0]?.includes(gives.process), 'it sent the state from before the change');
    await lowering;
    assert.equal(await may(), true, 'that state is what the push gave');
    const pending = (await sql<{ is: boolean }>`select synced_version < version as is from authz_sync
      where tenant_id = ${t} and object_type = 'data_table' and object_id = ${object.id}`.execute(admin)).rows[0]?.is;
    assert.equal(pending, true, 'the change is pending: the confirmation of the push before it does not cover it');
    const next = new TestAuthzSync(db, inner, () => undefined, { retry: { off: 'two pushes, by hand' } });
    assert.equal(await next.reconcile(t), true, 'the next push is confirmed');
    assert.equal(await may(), false, 'the right is taken away');
  });
