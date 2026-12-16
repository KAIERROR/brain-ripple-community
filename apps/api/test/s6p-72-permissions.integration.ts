import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { tierChangeRecord } from '@brain-ripple/contracts/members';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { startWorld } from './s6p-08-world.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
before(async () => { world = await startWorld('plain'); });
after(async () => { await world.close(); });

void test('(圈名) nobody is moved into a hidden tier; a tier an open request aims at cannot be hidden; both changes are audited', async () => {
  const t = await world.tenant({ a: 'core', b: 'core', o: 'outer' });
  const audits = async () => (await t.auditRows('tenant.tiers_display_changed')).length;
  await t.ok(t.call('a', '/tier-settings', { tier_labels: { inner: '同仁' } }, 'PUT'), 200);
  assert.equal(await audits(), 1);

  // A company agent waiting to be raised to 內圈 (nobody is in that tier).
  const agent = await t.company('a', { position: 'outer' });
  const open = tierChangeRecord.parse(await t.ok(t.call('a', '/agents/' + agent.id + '/position', { position: 'inner' }, 'PUT'), 202));
  await t.ok(t.call('a', '/tier-settings', { hidden_tiers: ['inner'] }, 'PUT'), 409);
  assert.equal(await audits(), 1, 'the refused change is not audited');
  await t.ok(t.call('a', '/tier-changes/' + open.id + '/withdraw', {}), 200);
  await t.ok(t.call('a', '/tier-settings', { hidden_tiers: ['inner'] }, 'PUT'), 200);
  assert.equal(await audits(), 2);

  await t.ok(t.call('a', '/members/' + t.ids.o + '/tier', { tier: 'inner' }, 'PUT'), 409);
  assert.equal(await t.count(sql`select count(*) as n from member_tiers where tenant_id = ${t.tenantId} and user_id = ${t.ids.o} and tier = 'outer'`), 1);
});

void test('(職等) setting the tier a person already has changes and records nothing', async () => {
  const t = await world.tenant({ a: 'core', o: 'outer' });
  const version = async () => t.count(sql`select coalesce(sum(version), 0) as n from authz_sync where tenant_id = ${t.tenantId}`);
  const before = await version();
  await t.ok(t.call('a', '/members/' + t.ids.o + '/tier', { tier: 'outer' }, 'PUT'), 200);
  assert.equal((await t.auditRows('member.tier_changed')).length, 0);
  assert.equal(await version(), before, 'nothing is sent to the permission service again');
  await t.ok(t.call('a', '/members/' + t.ids.o + '/tier', { tier: 'guest' }, 'PUT'), 200);
  assert.equal((await t.auditRows('member.tier_changed')).length, 1, 'control: a real change is recorded');
});

void test('(Agent 申請) a new promotion request is told to the other core members, not to its proposer or others', async () => {
  const t = await world.tenant({ a: 'core', b: 'core', c: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const told = async () => (await sql<{ owner_id: string }>`select owner_id from staff_messages where tenant_id = ${t.tenantId}
    and role = 'staff' and strpos(body, ${agent.name}) > 0 order by owner_id`.execute(world.admin)).rows.map((row) => row.owner_id);
  assert.deepEqual(await told(), []);
  await t.ok(t.call('a', '/agents/' + agent.id + '/position', { position: 'inner' }, 'PUT'), 202);
  assert.deepEqual(await told(), [t.ids.b, t.ids.c].sort());
});

void test('(預設) an @ request through the 幕僚 that names no action level starts at min(A1, my use)', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const asked = await t.askStaff('i', t.mention(agent) + ' 查一下');
  assert.equal(asked.tasks[0]?.handoff.action_level, 'A1');
});

void test('(同步) the server\'s background reconcile sends a change that failed to reach the permission service', async () => {
  const t = await world.tenant({ a: 'core', o: 'outer' });
  let down = true;
  const service = memoryAuthz();
  const flaky = new Proxy(service, { get(target, name) {
    const value = Reflect.get(target, name) as unknown;
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => down ? Promise.reject(new Error('permission service down'))
      : (value as (...input: unknown[]) => unknown).apply(target, args);
  } });
  const sync = new AuthzSync(world.db, flaky, () => undefined);
  const pending = () => t.count(sql`select count(*) as n from authz_sync where tenant_id = ${t.tenantId} and synced_version < version`);
  // The world's own test retry pauses while any fault is on, so only the product's reconciler can send this.
  world.failing.add('syncTenantTiers');
  await sync.markPendingCommitted(t.tenantId, { type: 'tenant', id: t.tenantId });
  assert.equal(await sync.flush(t.tenantId, [{ type: 'tenant', id: t.tenantId }]), false);
  assert.equal(await pending(), 1);
  sync.start([t.tenantId], 50);
  try {
    // Several rounds fail first: the change stays pending until the service answers again.
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    assert.equal(await pending(), 1);
    down = false;
    const end = Date.now() + 10_000;
    while (await pending() !== 0) {
      assert.ok(Date.now() < end, 'the change was never sent again');
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
  } finally {
    await sync.stop();
    world.failing.delete('syncTenantTiers');
  }
});
