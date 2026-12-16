import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Tier = 'core' | 'inner' | 'outer' | 'guest';
type Tx = Parameters<Parameters<typeof withSession>[2]>[0];

// A company with these people (the first core person is the workspace admin, 049) and two channels.
async function fixture(tiers: Record<string, Tier>) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p103_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s6p103_' + name + '_' + suffix]));
  const rooms = ['chn_s6p103_a_' + suffix, 'chn_s6p103_b_' + suffix];
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-103 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-103 fixture', ${tenantId}, now())`
      .execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
    for (const room of rooms) {
      await sql`insert into channels (id, tenant_id, name, visibility, created_by)
        values (${room}, ${tenantId}, ${room}, 'public', ${Object.values(ids)[0]})`.execute(tx);
    }
  });
  const as = <T>(who: string, operation: (tx: Tx) => Promise<T>) => withSession(db, { tenantId, userId: ids[who] }, operation);
  // A company agent as the migration left it: written by the table owner, which the trigger does not check.
  async function agent(position: Tier | null, options: { scope?: string; openToOuter?: boolean } = {}) {
    const id = 'agt_s6p103_' + randomUUID().slice(0, 8);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, open_to_outer, position_tier, channel_scope_id)
      values (${id}, ${tenantId}, 'team', ${id}, ${Object.values(ids)[0]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${rooms[0]},
        ${options.openToOuter ?? false}, ${position}, ${options.scope ?? null})`.execute(admin);
    return id;
  }
  async function stored(id: string) {
    return (await sql<{ position_tier: Tier | null; channel_scope_id: string | null }>`select position_tier, channel_scope_id
      from agents where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  }
  // The request the API writes (members.ts requestAgentChange), as `who`.
  function request(who: string, agentId: string, change: { kind: 'promote'; from: Tier | null; to: Tier }
    | { kind: 'scope'; from: string; to: string | null }) {
    const id = 'tch_' + randomUUID().replaceAll('-', '');
    const promote = change.kind === 'promote';
    return as(who, async (tx) => {
      await sql`insert into core_tier_changes (id, tenant_id, subject, target_id, requested_by, kind, from_tier, to_tier,
          from_channel_scope_id, to_channel_scope_id, status, created_at, expires_at)
        values (${id}, ${tenantId}, 'agent', ${agentId}, ${ids[who]}, ${change.kind}, ${promote ? change.from : null},
          ${promote ? change.to : null}, ${promote ? null : change.from}, ${promote ? null : change.to}, 'pending_confirmation',
          clock_timestamp(), clock_timestamp() + interval '168 hours')`.execute(tx);
      return id;
    });
  }
  // The confirmation the API writes (members.ts resolve), as `who`.
  const confirm = (tx: Tx, who: string, changeId: string) => sql`update core_tier_changes set status = 'confirmed',
    resolved_at = clock_timestamp(), resolved_by = ${ids[who]} where tenant_id = ${tenantId} and id = ${changeId}`.execute(tx);
  return { tenantId, ids, rooms, as, agent, stored, request, confirm };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const setPosition = (f: Fixture, tx: Tx, id: string, position: Tier | null) =>
  sql`update agents set position_tier = ${position}, updated_at = now() where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx);
const setScope = (f: Fixture, tx: Tx, id: string, scope: string | null) =>
  sql`update agents set channel_scope_id = ${scope}, updated_at = now() where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx);

const refused = (fragment: string) => (error: unknown) => {
  const { code, message } = error as { code?: string; message?: string };
  return code === '42501' && (message ?? '').includes(fragment);
};
const needsSecond = refused('second core member');

void test('a promotion written directly by one core member is refused; the confirmed request is the way (direct denied, normal flow works)', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const id = await f.agent('outer');
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, id, 'inner')), needsSecond);
  await assert.rejects(f.as('bob', (tx) => setPosition(f, tx, id, 'inner')), needsSecond);
  assert.equal((await f.stored(id)).position_tier, 'outer');
  // Normal flow: alice asks, bob confirms and the API applies the position in the same transaction.
  const changeId = await f.request('alice', id, { kind: 'promote', from: 'outer', to: 'inner' });
  await f.as('bob', async (tx) => {
    await f.confirm(tx, 'bob', changeId);
    await setPosition(f, tx, id, 'inner');
  });
  assert.equal((await f.stored(id)).position_tier, 'inner');
});

void test('a confirmation counts once, for the change it was about, and only in its own transaction', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const id = await f.agent('guest');
  const changeId = await f.request('alice', id, { kind: 'promote', from: 'guest', to: 'outer' });
  await f.as('bob', (tx) => f.confirm(tx, 'bob', changeId));
  // Confirmed earlier, applied later: not in the same transaction.
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, id, 'outer')), needsSecond);
  await assert.rejects(f.as('bob', (tx) => setPosition(f, tx, id, 'outer')), needsSecond);
  // Another position than the one confirmed, in a transaction that confirms a different change.
  const other = await f.request('alice', id, { kind: 'promote', from: 'guest', to: 'outer' });
  await assert.rejects(f.as('bob', async (tx) => {
    await f.confirm(tx, 'bob', other);
    await setPosition(f, tx, id, 'inner');
  }), needsSecond);
  // Another agent than the one confirmed.
  const second = await f.agent('guest');
  const third = await f.request('alice', second, { kind: 'promote', from: 'guest', to: 'outer' });
  await assert.rejects(f.as('bob', async (tx) => {
    await f.confirm(tx, 'bob', third);
    await setPosition(f, tx, id, 'outer');
  }), needsSecond);
  assert.equal((await f.stored(id)).position_tier, 'guest');
});

void test('one core member cannot make the confirmation: only as themselves, another person\'s open request, unchanged', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const id = await f.agent('outer');
  const own = await f.request('alice', id, { kind: 'promote', from: 'outer', to: 'inner' });
  const guard = refused('tier change');
  // Confirming one's own request.
  await assert.rejects(f.as('alice', (tx) => f.confirm(tx, 'alice', own)), guard);
  // Naming the other person as the confirmer.
  await assert.rejects(f.as('alice', (tx) => f.confirm(tx, 'bob', own)), guard);
  // Writing the request as someone else, or already confirmed.
  const insert = (who: string, requestedBy: string, status: string) => f.as(who, (tx) => sql`insert into core_tier_changes
      (id, tenant_id, subject, target_id, requested_by, kind, from_tier, to_tier, status, resolved_at, resolved_by, expires_at)
    values (${'tch_' + randomUUID().replaceAll('-', '')}, ${f.tenantId}, 'agent', ${id}, ${f.ids[requestedBy]}, 'promote',
      'outer', 'inner', ${status}, ${status === 'confirmed' ? sql`clock_timestamp()` : null},
      ${status === 'confirmed' ? f.ids.bob : null}, ${status === 'confirmed' ? null : sql`clock_timestamp() + interval '1 day'`})`
    .execute(tx));
  await assert.rejects(insert('alice', 'bob', 'pending_confirmation'), guard);
  await assert.rejects(insert('alice', 'alice', 'confirmed'), guard);
  // Rewriting what an open request is about, then confirming it as the other person.
  await assert.rejects(f.as('bob', (tx) => sql`update core_tier_changes set to_tier = 'guest' where tenant_id = ${f.tenantId}
    and id = ${own}`.execute(tx)), guard);
  // Control: bob confirms alice's request, and a confirmed request is final.
  await f.as('bob', (tx) => f.confirm(tx, 'bob', own));
  await assert.rejects(f.as('alice', (tx) => sql`update core_tier_changes set resolved_by = ${f.ids.alice},
    resolved_at = clock_timestamp() where tenant_id = ${f.tenantId} and id = ${own}`.execute(tx)), guard);
  // Nothing alice tried left the agent promoted.
  assert.equal((await f.stored(id)).position_tier, 'outer');
});

void test('the only core member sets a position or scope directly, like the API\'s sole-core path', async () => {
  const f = await fixture({ alice: 'core', carol: 'inner' });
  const id = await f.agent('outer');
  await f.as('alice', (tx) => setPosition(f, tx, id, 'inner'));
  assert.equal((await f.stored(id)).position_tier, 'inner');
  const scoped = await f.agent('outer', { scope: f.rooms[0] });
  await f.as('alice', (tx) => setScope(f, tx, scoped, f.rooms[1]));
  assert.equal((await f.stored(scoped)).channel_scope_id, f.rooms[1]);
  // A second core member brings the confirmation back at once.
  await sql`update member_tiers set tier = 'core' where tenant_id = ${f.tenantId} and user_id = ${f.ids.carol}`.execute(admin);
  await f.as('alice', (tx) => setPosition(f, tx, id, 'outer'));
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, id, 'inner')), needsSecond);
});

void test('lowering a position is for a core member, at once; clearing one is for nobody', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner' });
  const id = await f.agent('inner');
  // Not core: the row policy (agent_update) hides the agent from carol's UPDATE, so nothing changes.
  await f.as('carol', (tx) => setPosition(f, tx, id, 'outer'));
  assert.equal((await f.stored(id)).position_tier, 'inner');
  await f.as('bob', (tx) => setPosition(f, tx, id, 'outer'));
  assert.equal((await f.stored(id)).position_tier, 'outer');
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, id, null)), refused('keeps its position'));
  assert.equal((await f.stored(id)).position_tier, 'outer');
});

void test('a channel scope: set freely on an agent that has none; cleared or moved only with the confirmation', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const free = await f.agent('outer');
  await f.as('alice', (tx) => setScope(f, tx, free, f.rooms[0]));
  assert.equal((await f.stored(free)).channel_scope_id, f.rooms[0]);
  // Moved or cleared directly: refused. Control above: the first scope went through.
  const scopeRefused = refused('channel scope');
  await assert.rejects(f.as('alice', (tx) => setScope(f, tx, free, f.rooms[1])), scopeRefused);
  await assert.rejects(f.as('bob', (tx) => setScope(f, tx, free, null)), scopeRefused);
  assert.equal((await f.stored(free)).channel_scope_id, f.rooms[0]);
  // Normal flow: alice asks to clear it, bob confirms, the API writes.
  const changeId = await f.request('alice', free, { kind: 'scope', from: f.rooms[0], to: null });
  await f.as('bob', async (tx) => {
    await f.confirm(tx, 'bob', changeId);
    await setScope(f, tx, free, null);
  });
  assert.equal((await f.stored(free)).channel_scope_id, null);
  // A confirmation made in an earlier transaction does not cover a later write.
  const late = await f.agent('outer', { scope: f.rooms[0] });
  const earlier = await f.request('alice', late, { kind: 'scope', from: f.rooms[0], to: null });
  await f.as('bob', (tx) => f.confirm(tx, 'bob', earlier));
  await assert.rejects(f.as('alice', (tx) => setScope(f, tx, late, null)), scopeRefused);
  await assert.rejects(f.as('bob', (tx) => setScope(f, tx, late, null)), scopeRefused);
  // A confirmation for another target scope does not cover this one.
  const moved = await f.agent('outer', { scope: f.rooms[0] });
  const wrong = await f.request('alice', moved, { kind: 'scope', from: f.rooms[0], to: f.rooms[1] });
  await assert.rejects(f.as('bob', async (tx) => {
    await f.confirm(tx, 'bob', wrong);
    await setScope(f, tx, moved, null);
  }), scopeRefused);
});

void test('a new company agent starts at outer or guest; a higher start needs the only core member', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const insert = (who: string, position: Tier) => f.as(who, (tx) => sql`insert into agents (id, tenant_id, kind, name, owner_id,
      system_prompt, runtime, model, scope, capability, home_channel_id, position_tier)
    values (${'agt_s6p103_' + randomUUID().slice(0, 8)}, ${f.tenantId}, 'team', 'S6p-103 new', ${f.ids[who]}, 'test', 'bridge',
      '{"engine":"claude","model":""}', '{"space_ids":[],"channel_ids":[],"tools":[]}',
      '{"summary":"test","skills":[],"examples":[]}', ${f.rooms[0]}, ${position})`.execute(tx));
  await insert('alice', 'outer');
  await insert('bob', 'guest');
  await assert.rejects(insert('alice', 'inner'), needsSecond);
  const sole = await fixture({ alice: 'core', carol: 'inner' });
  await sole.as('alice', (tx) => sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model,
      scope, capability, home_channel_id, position_tier)
    values (${'agt_s6p103_' + randomUUID().slice(0, 8)}, ${sole.tenantId}, 'team', 'S6p-103 sole', ${sole.ids.alice}, 'test',
      'bridge', '{"engine":"claude","model":""}', '{"space_ids":[],"channel_ids":[],"tools":[]}',
      '{"summary":"test","skills":[],"examples":[]}', ${sole.rooms[0]}, 'inner')`.execute(tx));
});

void test('D1 migration: a first position up to what the S4 flags map to, higher only with another core member\'s remedy', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const inner = await f.agent(null);
  await f.as('alice', (tx) => sql`update agents set position_tier = 'inner', channel_scope_id = ${f.rooms[0]}
    where tenant_id = ${f.tenantId} and id = ${inner}`.execute(tx));
  assert.deepEqual(await f.stored(inner), { position_tier: 'inner', channel_scope_id: f.rooms[0] });
  const open = await f.agent(null, { openToOuter: true });
  await f.as('alice', (tx) => setPosition(f, tx, open, 'outer'));
  const high = await f.agent(null, { openToOuter: true });
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, high, 'inner')), needsSecond);
  // A remedy a different core member chose counts; one the applier chose, or says another chose, does not.
  const review = (who: string, decidedBy: string) => f.as(who, (tx) => sql`insert into d1_review (id, tenant_id, agent_id, kind,
      subject, subject_id, level, status, decided_by, remedy)
    values (${'rvw_' + randomUUID().replaceAll('-', '')}, ${f.tenantId}, ${high}, 'widened', 'user', ${f.ids.bob}, 'assign',
      'dropped', ${f.ids[decidedBy]}, '{"kind":"position","position":"inner"}'::jsonb)`.execute(tx));
  await review('alice', 'bob');
  // decided_by is the signed-in user whatever the app writes, so alice's remedy never names bob.
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, high, 'inner')), needsSecond);
  await sql`delete from d1_review where tenant_id = ${f.tenantId} and agent_id = ${high}`.execute(admin);
  await review('bob', 'bob');
  await f.as('alice', (tx) => setPosition(f, tx, high, 'inner'));
  assert.equal((await f.stored(high)).position_tier, 'inner');
});

void test('the table owner (migrations, Bell Tech\'s commands, fixtures) is not checked', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const id = await f.agent('outer', { scope: f.rooms[0] });
  await sql`update agents set position_tier = 'inner', channel_scope_id = ${f.rooms[1]} where tenant_id = ${f.tenantId}
    and id = ${id}`.execute(admin);
  assert.deepEqual(await f.stored(id), { position_tier: 'inner', channel_scope_id: f.rooms[1] });
});

void test('rewriting the remedy of a decided review row makes the writer its decider', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const id = await f.agent(null, { openToOuter: true });
  const reviewId = 'rvw_' + randomUUID().replaceAll('-', '');
  await f.as('bob', (tx) => sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level, status,
      decided_by, remedy)
    values (${reviewId}, ${f.tenantId}, ${id}, 'widened', 'user', ${f.ids.alice}, 'assign', 'dropped', ${f.ids.bob},
      '{"kind":"exclude"}'::jsonb)`.execute(tx));
  // Control: bob's own decision stands as his, and it is no position remedy, so alice alone cannot set inner.
  const decider = async () => (await sql<{ decided_by: string }>`select decided_by from d1_review
    where id = ${reviewId}`.execute(admin)).rows[0].decided_by;
  assert.equal(await decider(), f.ids.bob);
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, id, 'inner')), needsSecond);
  await f.as('alice', (tx) => sql`update d1_review set remedy = '{"kind":"position","position":"inner"}'::jsonb
    where tenant_id = ${f.tenantId} and id = ${reviewId}`.execute(tx));
  assert.equal(await decider(), f.ids.alice);
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, id, 'inner')), needsSecond);
  assert.equal((await f.stored(id)).position_tier, null);
});

void test('a confirmation dated later by the app still counts only in its own transaction', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const id = await f.agent('outer');
  const change = await f.request('alice', id, { kind: 'promote', from: 'outer', to: 'inner' });
  // Control: bob confirms with a far resolved_at and applies in the same transaction, as the API does.
  const stamped = await f.as('bob', async (tx) => {
    await sql`update core_tier_changes set status = 'confirmed', resolved_at = '2099-01-01', resolved_by = ${f.ids.bob}
      where tenant_id = ${f.tenantId} and id = ${change}`.execute(tx);
    await setPosition(f, tx, id, 'inner');
    return (await sql<{ now: boolean }>`select resolved_at = transaction_timestamp() as now from core_tier_changes
      where id = ${change}`.execute(tx)).rows[0].now;
  });
  assert.equal(stamped, true);
  assert.equal((await f.stored(id)).position_tier, 'inner');
  await f.as('alice', (tx) => setPosition(f, tx, id, 'outer'));
  await assert.rejects(f.as('bob', (tx) => setPosition(f, tx, id, 'inner')), needsSecond);
  assert.equal((await f.stored(id)).position_tier, 'outer');
  const scoped = await f.agent('outer', { scope: f.rooms[0] });
  const scopeChange = await f.request('alice', scoped, { kind: 'scope', from: f.rooms[0], to: null });
  await f.as('bob', (tx) => sql`update core_tier_changes set status = 'confirmed', resolved_at = 'infinity',
    resolved_by = ${f.ids.bob} where tenant_id = ${f.tenantId} and id = ${scopeChange}`.execute(tx));
  await assert.rejects(f.as('bob', (tx) => setScope(f, tx, scoped, null)), refused('channel scope'));
  assert.equal((await f.stored(scoped)).channel_scope_id, f.rooms[0]);
  // A transaction bob began before his confirmation committed does not use it either.
  const early = await f.agent('outer');
  const earlyChange = await f.request('alice', early, { kind: 'promote', from: 'outer', to: 'inner' });
  let began!: () => void;
  const started = new Promise<void>((resolve) => { began = resolve; });
  let confirmedLater!: () => void;
  const confirmedPromise = new Promise<void>((resolve) => { confirmedLater = resolve; });
  const late = f.as('bob', async (tx) => {
    await sql`select transaction_timestamp()`.execute(tx);
    began();
    await confirmedPromise;
    await setPosition(f, tx, early, 'inner');
  });
  await started;
  await new Promise((resolve) => setTimeout(resolve, 20));
  try {
    await f.as('bob', (tx) => f.confirm(tx, 'bob', earlyChange));
  } finally {
    confirmedLater();
  }
  await assert.rejects(late, needsSecond);
  assert.equal((await f.stored(early)).position_tier, 'outer');
});

void test('a company agent written without a position is refused', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const insert = (position: Tier | null) => {
    const id = 'agt_s6p103_' + randomUUID().slice(0, 8);
    return f.as('alice', (tx) => sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model,
        scope, capability, home_channel_id, position_tier)
      values (${id}, ${f.tenantId}, 'team', ${id}, ${f.ids.alice}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${f.rooms[0]},
        ${position})`.execute(tx).then(() => id));
  };
  await assert.rejects(insert(null), refused('has a position'));
  const count = async () => Number((await sql<{ n: string }>`select count(*) as n from agents
    where tenant_id = ${f.tenantId} and kind = 'team'`.execute(admin)).rows[0].n);
  assert.equal(await count(), 0);
  // Control: the same insert with a position goes through.
  await insert('outer');
  assert.equal(await count(), 1);
});

void test('turning off open to outer on an agent with no position is refused', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const open = await f.agent(null, { openToOuter: true });
  const close = (id: string) => f.as('alice', (tx) => sql`update agents set open_to_outer = false, updated_at = now()
    where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx));
  await assert.rejects(close(open), refused('legacy flags'));
  await assert.rejects(f.as('alice', (tx) => setPosition(f, tx, open, 'inner')), needsSecond);
  assert.equal((await sql<{ open_to_outer: boolean }>`select open_to_outer from agents
    where id = ${open}`.execute(admin)).rows[0].open_to_outer, true);
  assert.equal((await f.stored(open)).position_tier, null);
  // Control: on an agent that has a position the flag is no longer read, and turning it off goes through.
  const placed = await f.agent('outer', { openToOuter: true });
  await close(placed);
  assert.equal((await sql<{ open_to_outer: boolean }>`select open_to_outer from agents
    where id = ${placed}`.execute(admin)).rows[0].open_to_outer, false);
});

void test('a request deadline stays as written and a late request is not confirmed', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const id = await f.agent('outer');
  const changeId = await f.request('alice', id, { kind: 'promote', from: 'outer', to: 'inner' });
  const deadline = async () => (await sql<{ expires_at: Date }>`select expires_at from core_tier_changes
    where id = ${changeId}`.execute(admin)).rows[0].expires_at.getTime();
  const before = await deadline();
  for (const who of ['alice', 'bob']) {
    await assert.rejects(f.as(who, (tx) => sql`update core_tier_changes set expires_at = expires_at + interval '30 days'
      where tenant_id = ${f.tenantId} and id = ${changeId}`.execute(tx)), refused('keeps what it is about'));
  }
  assert.equal(await deadline(), before);
  // The deadline passes (written by the table owner, as the clock would).
  await sql`update core_tier_changes set expires_at = clock_timestamp() - interval '1 second'
    where id = ${changeId}`.execute(admin);
  await assert.rejects(f.as('bob', async (tx) => {
    await f.confirm(tx, 'bob', changeId);
    await setPosition(f, tx, id, 'inner');
  }), refused('past its deadline'));
  assert.equal((await f.stored(id)).position_tier, 'outer');
  // Control: a fresh request inside its deadline is confirmed and applied in the same transaction.
  await sql`update core_tier_changes set status = 'expired', resolved_at = clock_timestamp() where id = ${changeId}`.execute(admin);
  const fresh = await f.request('alice', id, { kind: 'promote', from: 'outer', to: 'inner' });
  await f.as('bob', async (tx) => {
    await f.confirm(tx, 'bob', fresh);
    await setPosition(f, tx, id, 'inner');
  });
  assert.equal((await f.stored(id)).position_tier, 'inner');
});
