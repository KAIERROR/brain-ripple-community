import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { auditRecordPage } from '@brain-ripple/contracts/audit-records';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import {
  aboveTierRow, aboveTierRowList, defaultTierLabels, memberDetailList, memberTierList, memberWithTier, tierChangeConfirm, tierChangeList, tierChangeRecord, tierNameTaken, tierSettings, workspaceAdminResult, workspaceApiPaths,
  workspaceLeaveRefusal,
} from '@brain-ripple/contracts/members';
import type { MemberDetail, Tier } from '@brain-ripple/contracts/members';
import { driveScope } from '@brain-ripple/contracts/drive';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz, tenantPermissionMinimum } from '../src/authz.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { lockMembership, staffNoticePlain, TierChanges, workspaceAdmin } from '../src/members.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { setWorkspaceAdmin, WorkspaceAdminRefused } from '../src/workspace-admin.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz());
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync));
const tierChanges = new TierChanges(db, audit, sync, orchestrator);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function fixture(tiers: Record<string, Tier>, young: string[] = [], changes = tierChanges) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_wo68_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_wo68_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'WO-68 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'WO-68 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() -
        make_interval(days => ${young.includes(name) ? 1 : 10}) where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  const app = createApp(db, (request) => {
    const who = request.headers.get('cookie');
    const userId = who ? ids[who] : undefined;
    return Promise.resolve(userId ? { tenantId, userId } : null);
  }, audit, { authzSync: sync, orchestrator, tierChanges: changes });
  async function call(who: string, resource: string, method = 'GET', body?: object) {
    const response = await app.request('/api' + resource, {
      method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, cache: response.headers.get('cache-control'), body: response.status === 204 ? null : await response.json() as unknown };
  }
  async function tierOf(who: string) {
    return (await sql<{ tier: Tier }>`select tier from member_tiers where tenant_id = ${tenantId}
      and user_id = ${ids[who]}`.execute(admin)).rows.at(0)?.tier;
  }
  async function state(id: string) {
    return (await sql<{ status: string }>`select status from core_tier_changes where tenant_id = ${tenantId}
      and id = ${id}`.execute(admin)).rows.at(0)?.status;
  }
  async function auditActions() {
    const chain = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ action: string }>`select action from audit_records where tenant_id = ${tenantId}`.execute(admin))
      .rows.map((row) => row.action);
  }
  return { tenantId, ids, call, tierOf, state, auditActions };
}

const member = (id: string) => '/members/' + id;
const change = (id: string, action: string) => '/tier-changes/' + id + '/' + action;

void test('tier change database helpers use a fixed search path', async () => {
  const result = await sql<{ proname: string; proconfig: string[] }>`select proname, proconfig from pg_proc
    where prosecdef and pronamespace = 'public'::regnamespace
    and proname in ('br_core_tier_change_tenants', 'br_core_tier_tenure') order by proname`.execute(admin);
  assert.deepEqual(result.rows.map((row) => row.proname), ['br_core_tier_change_tenants', 'br_core_tier_tenure']);
  for (const row of result.rows) assert.deepEqual(row.proconfig, ['search_path=pg_catalog, public, pg_temp']);
});

void test('a plain 幕僚 notice is cut at 8000 characters without splitting a character', async () => {
  const f = await fixture({ alice: 'core' });
  const alice = f.ids.alice;
  await withSystemTenant(db, f.tenantId, (tx) => staffNoticePlain(tx, f.tenantId, [alice], '字'.repeat(7999) + '😀' + '尾', ''));
  const bodies = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId}
    and owner_id = ${alice} and role = 'staff' and body like ${'字%'}`.execute(admin)).rows.map((row) => row.body);
  assert.deepEqual(bodies, ['字'.repeat(7999)]);
});


type Fixture = Awaited<ReturnType<typeof fixture>>;
const tierPath = (id: string) => member(id) + '/tier';

async function adminOf(f: Fixture) {
  return (await sql<{ admin_user_id: string | null }>`select admin_user_id from tenant_settings
    where tenant_id = ${f.tenantId}`.execute(admin)).rows.at(0)?.admin_user_id ?? null;
}

/** 幕僚 notices per person whose text contains `fragment`, in the order of `who`. */
async function notices(f: Fixture, who: string[], fragment: string) {
  const rows = (await sql<{ owner_id: string; n: string }>`select owner_id, count(*) as n from staff_messages
    where tenant_id = ${f.tenantId} and role = 'staff' and body like ${'%' + fragment + '%'} group by owner_id`.execute(admin)).rows;
  return who.map((name) => Number(rows.find((row) => row.owner_id === f.ids[name])?.n ?? 0));
}

async function tenure(f: Fixture, who: string, at: string) {
  await sql`update member_tiers set updated_at = ${new Date(at)} where tenant_id = ${f.tenantId}
    and user_id = ${f.ids[who]}`.execute(admin);
}

async function companyAgent(f: Fixture, who: string, position: Tier) {
  const room = await f.call('alice', '/channels', 'POST', { name: 's6p20-' + randomUUID().slice(0, 8), visibility: 'public' });
  assert.equal(room.status, 201, JSON.stringify(room.body));
  return f.call(who, '/agents', 'POST', {
    kind: 'team', name: 'S6p-20 本機測試 ' + randomUUID().slice(0, 6), system_prompt: '本機測試用。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '本機測試', skills: [], examples: [] }, home_channel_id: (room.body as { id: string }).id, position,
  });
}

void test('the first core member is the one admin; everyone sees who it is, only core sees tiers', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', guest: 'guest' });
  assert.equal(await adminOf(f), f.ids.alice);
  assert.equal(tierSettings.parse((await f.call('bob', '/tier-settings')).body).admin_user_id, f.ids.alice);
  for (const who of ['alice', 'guest']) {
    const items = memberTierList.parse((await f.call(who, '/members')).body).items;
    assert.deepEqual(items.filter((row) => row.is_admin).map((row) => row.id), [f.ids.alice]);
    assert.equal(items.find((row) => row.id === f.ids.bob)?.is_admin, false);
  }
  const guestView = memberTierList.parse((await f.call('guest', '/members')).body).items;
  assert.ok(guestView.every((row) => row.tier === undefined));
  assert.equal((await f.call('alice', '/tier-settings', 'PUT', { admin_user_id: f.ids.bob })).status, 400);
  assert.equal((await f.call('guest', '/tier-settings', 'PUT', { admin_user_id: 'x'.repeat(65) })).status, 400);
  assert.equal((await f.call('guest', '/tier-settings', 'PUT', { admin_user_id: 'x'.repeat(64) })).status, 403);
  assert.equal(await adminOf(f), f.ids.alice);
});

void test('a workspace keeps only the tier names it chose; the others follow the defaults', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const stored = async () => (await sql<{ labels: unknown }>`select tier_labels as labels from tenant_settings
    where tenant_id = ${f.tenantId}`.execute(admin)).rows[0]?.labels;
  const shown = async () => tierSettings.parse((await f.call('bob', '/tier-settings')).body).tier_labels;
  const save = async (tier_labels: Partial<Record<Tier, string>>) => {
    const saved = await f.call('alice', '/tier-settings', 'PUT', { tier_labels });
    assert.equal(saved.status, 200);
    assert.deepEqual(tierSettings.parse(saved.body).tier_labels, await shown());
  };
  assert.deepEqual(await shown(), defaultTierLabels);
  // The settings form sends all four names.
  await save({ ...defaultTierLabels, inner: 'Leads' });
  assert.deepEqual(await stored(), { inner: 'Leads' });
  assert.deepEqual(await shown(), { ...defaultTierLabels, inner: 'Leads' });
  await save({ guest: 'Partners' });
  assert.deepEqual(await stored(), { inner: 'Leads', guest: 'Partners' });
  await save({ inner: defaultTierLabels.inner });
  assert.deepEqual(await stored(), { guest: 'Partners' });
});

void test('two tiers cannot carry the same name', async () => {
  const f = await fixture({ alice: 'core' });
  const shown = async () => tierSettings.parse((await f.call('alice', '/tier-settings')).body).tier_labels;
  const save = (body: object) => f.call('alice', '/tier-settings', 'PUT', body);
  assert.equal((await save({ tier_labels: { outer: 'Crew' } })).status, 200);
  for (const tier_labels of [{ inner: 'Crew' }, { inner: ' Crew ' }, { outer: defaultTierLabels.core },
    { inner: 'Same', guest: 'Same' }]) {
    const refused = await save({ tier_labels });
    assert.equal(refused.status, 400, JSON.stringify(tier_labels));
    assert.equal((refused.body as { error: { message: string } }).error.message, tierNameTaken);
  }
  assert.deepEqual(await shown(), { ...defaultTierLabels, outer: 'Crew' });
  // Names may change places, and a name given up is free again.
  assert.equal((await save({ tier_labels: { core: defaultTierLabels.inner, inner: defaultTierLabels.core } })).status, 200);
  assert.equal((await save({ tier_labels: { outer: 'Team', guest: 'Crew' } })).status, 200);
  // A workspace that has two alike from before may still change which tiers it hides.
  await sql`update tenant_settings set tier_labels = ${JSON.stringify({ outer: 'Same', guest: 'Same' })}::jsonb
    where tenant_id = ${f.tenantId}`.execute(admin);
  assert.equal((await save({ hidden_tiers: ['guest'] })).status, 200);
});

void test('the migration drops stored names that were the old defaults and keeps every other name', async () => {
  const old = { core: '核心圈', inner: '內圈', outer: '外圈', guest: '更外圈' };
  const migration = readFileSync(new URL('../migrations/173-tier-label-defaults.sql', import.meta.url), 'utf8');
  for (const [before, after] of [
    [old, {}],
    [{ ...old, inner: 'Leads' }, { inner: 'Leads' }],
    // The old default of another tier is this workspace's own choice here.
    [{ ...old, guest: '外圈' }, { guest: '外圈' }],
    [{ outer: 'Crew' }, { outer: 'Crew' }],
    // Another tier already carries the new default: the one it belongs to keeps the name people have been reading.
    [{ ...old, outer: defaultTierLabels.core }, { core: old.core, outer: defaultTierLabels.core }],
    [{ guest: defaultTierLabels.inner }, { inner: old.inner, guest: defaultTierLabels.inner }],
    // Not when the workspace named that one too.
    [{ ...old, core: 'Owners', outer: defaultTierLabels.core }, { core: 'Owners', outer: defaultTierLabels.core }],
    [{}, {}],
  ]) {
    const f = await fixture({ alice: 'core' });
    await sql`update tenant_settings set tier_labels = ${JSON.stringify(before)}::jsonb where tenant_id = ${f.tenantId}`.execute(admin);
    await sql.raw(migration).execute(admin);
    assert.deepEqual((await sql<{ labels: unknown }>`select tier_labels as labels from tenant_settings
      where tenant_id = ${f.tenantId}`.execute(admin)).rows[0]?.labels, after);
    assert.deepEqual(tierSettings.parse((await f.call('alice', '/tier-settings')).body).tier_labels, { ...defaultTierLabels, ...after });
  }
});

void test('after the migration every workspace with a core member has exactly one admin, who is core', async () => {
  await fixture({ alice: 'core', bob: 'inner' });
  const broken = (await sql<{ tenant_id: string }>`select t.tenant_id from (select distinct tenant_id from member_tiers
      where tier = 'core') t
    left join tenant_settings s on s.tenant_id = t.tenant_id
    left join member_tiers a on a.tenant_id = t.tenant_id and a.user_id = s.admin_user_id
    where a.tier is distinct from 'core'`.execute(admin)).rows;
  assert.deepEqual(broken, []);
  // The column is a single value per workspace, and closed to the app role (049 column grants).
  const grants = (await sql<{ privilege_type: string }>`select privilege_type from information_schema.column_privileges
    where table_name = 'tenant_settings' and column_name = 'admin_user_id' and grantee = 'brain_ripple_app'`.execute(admin)).rows;
  assert.deepEqual(grants.filter((row) => row.privilege_type !== 'SELECT'), []);
});

void test('only the admin changes who is core, at once, and the person and every core member hear', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner', dave: 'outer', guest: 'guest' });
  // A core member who is not the admin: 403 for anything into or out of core; other tiers still change at once.
  assert.equal((await f.call('bob', tierPath(f.ids.carol), 'PUT', { tier: 'core' })).status, 403);
  assert.equal((await f.call('alice', tierPath(f.ids.alice), 'PUT', { tier: 'inner' })).status, 400);
  const lowered = await f.call('bob', tierPath(f.ids.dave), 'PUT', { tier: 'guest' });
  assert.equal(lowered.status, 200);
  assert.equal(memberWithTier.parse(lowered.body).tier, 'guest');
  // Inner stays a two-core-member decision for company agents only; for people it is immediate, as before.
  assert.equal((await f.call('bob', tierPath(f.ids.dave), 'PUT', { tier: 'inner' })).status, 200);
  assert.equal(await f.tierOf('dave'), 'inner');

  const promoted = await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'core' });
  assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
  assert.equal(memberWithTier.parse(promoted.body).tier, 'core');
  assert.deepEqual(await notices(f, ['alice', 'bob', 'carol', 'dave', 'guest'], '調整為'), [1, 1, 1, 0, 0]);
  assert.equal((await f.call('bob', tierPath(f.ids.carol), 'PUT', { tier: 'inner' })).status, 403);
  assert.equal((await f.call('bob', member(f.ids.carol), 'DELETE')).status, 403);

  assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'outer' })).status, 200);
  assert.equal(await f.tierOf('carol'), 'outer');
  assert.deepEqual(await notices(f, ['alice', 'bob', 'carol'], '調整為'), [2, 2, 2]);
  assert.equal((await f.call('alice', member(f.ids.bob), 'DELETE')).status, 204);
  assert.equal(await f.tierOf('bob'), undefined);
  assert.deepEqual(await notices(f, ['alice', 'bob'], '移出工作區'), [1, 0]);
  assert.deepEqual(tierChangeList.parse((await f.call('alice', '/tier-changes')).body).items, []);
  const actions = await f.auditActions();
  assert.equal(actions.filter((action) => action === 'member.tier_changed').length, 4);
  assert.equal(actions.filter((action) => action === 'member.revoked').length, 1);
});

void test('nobody demotes or removes the admin, not even through the database', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', guest: 'guest' });
  assert.equal((await f.call('bob', tierPath(f.ids.alice), 'PUT', { tier: 'inner' })).status, 403);
  assert.equal((await f.call('bob', member(f.ids.alice), 'DELETE')).status, 403);
  assert.equal((await f.call('alice', member(f.ids.alice), 'DELETE')).status, 400);
  await assert.rejects(sql`update member_tiers set tier = 'inner' where tenant_id = ${f.tenantId}
    and user_id = ${f.ids.alice}`.execute(admin), /the workspace admin stays core/);
  await assert.rejects(sql`delete from member_tiers where tenant_id = ${f.tenantId}
    and user_id = ${f.ids.alice}`.execute(admin), /the workspace admin stays core/);
  // RLS: as the app, a core member who is not the admin changes no core row and cannot write the admin column.
  const bob = { tenantId: f.tenantId, userId: f.ids.bob };
  const changed = await withSession(db, bob, async (tx) => sql`update member_tiers set tier = 'outer'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.alice}`.execute(tx));
  assert.equal(Number(changed.numAffectedRows ?? 0), 0);
  await assert.rejects(withSession(db, bob, (tx) => sql`update tenant_settings set admin_user_id = ${f.ids.bob}
    where tenant_id = ${f.tenantId}`.execute(tx)), /permission denied/);
  assert.equal(await f.tierOf('alice'), 'core');
  assert.equal(await adminOf(f), f.ids.alice);
});

void test('the admin hands over to a core member; the old admin loses the right at once', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner', guest: 'guest' });
  const adminPath = workspaceApiPaths.admin.replace('/api', '');
  assert.equal((await f.call('bob', adminPath, 'POST', { user_id: f.ids.bob })).status, 403);
  assert.equal((await f.call('alice', adminPath, 'POST', { user_id: f.ids.alice })).status, 400);
  assert.equal((await f.call('alice', adminPath, 'POST', { user_id: f.ids.carol })).status, 400);
  assert.equal((await f.call('alice', adminPath, 'POST', { user_id: 'usr_nobody_here' })).status, 404);
  const handed = await f.call('alice', adminPath, 'POST', { user_id: f.ids.bob });
  assert.equal(handed.status, 200);
  assert.equal(workspaceAdminResult.parse(handed.body).admin_user_id, f.ids.bob);
  assert.equal(await adminOf(f), f.ids.bob);
  assert.deepEqual(await notices(f, ['bob', 'alice', 'carol'], '把主要管理員交給'), [1, 1, 0]);
  assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'core' })).status, 403);
  assert.equal((await f.call('alice', adminPath, 'POST', { user_id: f.ids.alice })).status, 403);
  assert.equal((await f.call('bob', tierPath(f.ids.alice), 'PUT', { tier: 'inner' })).status, 200);
  const record = (await sql<{ actor_id: string; metadata: unknown }>`select actor_id, metadata from audit_records
    where tenant_id = ${f.tenantId} and action = 'workspace.admin_transferred'`.execute(admin)).rows;
  assert.deepEqual(record, [{ actor_id: f.ids.alice,
    metadata: { from_user_id: f.ids.alice, to_user_id: f.ids.bob, reason: 'handover' } }]);
  await f.auditActions();
});

void test('only the workspace admin reads the audit records, and the next one right after a handover', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner', otto: 'outer', guest: 'guest' });
  const statuses = async () => Object.fromEntries(await Promise.all(Object.keys(f.ids).map(async (who) =>
    [who, (await f.call(who, '/audit-records')).status] as const)));
  assert.deepEqual(await statuses(), { alice: 200, bob: 403, carol: 403, otto: 403, guest: 403 });
  assert.equal((await f.call('alice', workspaceApiPaths.admin.replace('/api', ''), 'POST', { user_id: f.ids.bob })).status, 200);
  assert.deepEqual(await statuses(), { alice: 403, bob: 200, carol: 403, otto: 403, guest: 403 });
  const { items } = auditRecordPage.parse((await f.call('bob', '/audit-records')).body);
  assert.deepEqual(items.filter((item) => item.action === 'workspace.admin_transferred').map((item) => item.object),
    [{ kind: 'tenant', id: f.tenantId }]);
});

async function leaveAs(f: Fixture, who: string, body?: object) {
  return f.call(who, workspaceApiPaths.leave.replace('/api', ''), 'POST', body);
}

void test('an admin who leaves is followed by the longest-serving core member', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'core', dan: 'inner' });
  await tenure(f, 'bob', '2026-06-02T00:00:00Z');
  await tenure(f, 'carol', '2026-06-01T00:00:00Z');
  await tenure(f, 'dan', '2026-01-01T00:00:00Z');
  assert.equal((await leaveAs(f, 'alice')).status, 204);
  assert.equal(await f.tierOf('alice'), undefined);
  assert.equal(await adminOf(f), f.ids.carol);
  assert.deepEqual(await notices(f, ['carol', 'bob', 'dan'], '離開了工作區'), [1, 1, 0]);
  const actions = await f.auditActions();
  assert.ok(actions.includes('member.left'));
  assert.ok(actions.includes('workspace.admin_transferred'));
});

void test('with no core member left, the earliest inner, else outer, is promoted and takes over; guests never', async () => {
  const inner = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', dave: 'outer', guest: 'guest' });
  await tenure(inner, 'bob', '2026-06-02T00:00:00Z');
  await tenure(inner, 'carol', '2026-06-01T00:00:00Z');
  await tenure(inner, 'dave', '2026-01-01T00:00:00Z');
  assert.equal((await leaveAs(inner, 'alice')).status, 204);
  assert.equal(await inner.tierOf('carol'), 'core');
  assert.equal(await adminOf(inner), inner.ids.carol);
  const succession = (await sql<{ metadata: { succession?: boolean } }>`select metadata from audit_records
    where tenant_id = ${inner.tenantId} and action = 'member.tier_changed'`.execute(admin)).rows;
  assert.deepEqual(succession.map((row) => row.metadata.succession), [true]);

  const outer = await fixture({ alice: 'core', guest: 'guest', dave: 'outer' });
  assert.equal((await leaveAs(outer, 'alice')).status, 204);
  assert.equal(await outer.tierOf('dave'), 'core');
  assert.equal(await adminOf(outer), outer.ids.dave);
  assert.equal(await outer.tierOf('guest'), 'guest');

  const nobody = await fixture({ alice: 'core', guest: 'guest' });
  const refused = await leaveAs(nobody, 'alice');
  assert.equal(refused.status, 409);
  assert.ok(JSON.stringify(refused.body).includes(workspaceLeaveRefusal));
  assert.equal(await nobody.tierOf('alice'), 'core');
  assert.equal(await adminOf(nobody), nobody.ids.alice);
  // A member who is not the admin just leaves.
  assert.equal((await leaveAs(nobody, 'guest')).status, 204);
  assert.equal(await nobody.tierOf('guest'), undefined);
  await nobody.auditActions();
});

void test('a removed core member and an admin who leaves each lose their own Google Drive grant, at Google too', async () => {
  const held = async (id: string) => (await sql<{ refreshToken: string | null }>`select "refreshToken" from "account"
    where "userId" = ${id}`.execute(admin)).rows.map((row) => row.refreshToken);
  const asked: { stored: string | null; left: (string | null)[] }[] = [];
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner' }, [], new TierChanges(db, audit, sync, orchestrator, {
    async revoke(grant) {
      if (!grant) return true;
      // Read on another connection: the token is gone there only once the change is committed.
      asked.push({ stored: grant.stored, left: await held((grant.stored ?? '').replace('stored:', '')) });
      return true;
    },
  }));
  for (const id of Object.values(f.ids)) {
    await sql`insert into "account" (id, "accountId", "providerId", "userId", "refreshToken", scope, "createdAt", "updatedAt")
      values (${'acc_' + randomUUID()}, ${'google-' + id}, 'google', ${id}, ${'stored:' + id}, ${'openid,' + driveScope}, now(), now())`
      .execute(admin);
  }
  const ended = (who: string) => ({ stored: 'stored:' + f.ids[who], left: [null] });

  assert.equal((await f.call('alice', member(f.ids.bob), 'DELETE')).status, 204);
  assert.deepEqual(asked, [ended('bob')]);
  // No core member is left: Carol is promoted and takes over in the same change, and keeps her grant.
  assert.equal((await leaveAs(f, 'alice')).status, 204);
  assert.equal(await adminOf(f), f.ids.carol);
  assert.deepEqual(asked, [ended('bob'), ended('alice')]);
  assert.deepEqual(await held(f.ids.carol), ['stored:' + f.ids.carol]);
  assert.equal((await f.auditActions()).filter((action) => action === 'drive.unlinked').length, 2);
});

void test('people\'s open requests and agent promotions to core are voided by the sweep', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner' });
  const id = 'tch_' + randomUUID().replaceAll('-', '');
  await sql`insert into core_tier_changes (id, tenant_id, target_id, requested_by, kind, to_tier, status, expires_at)
    values (${id}, ${f.tenantId}, ${f.ids.carol}, ${f.ids.bob}, 'downgrade', 'outer', 'pending_confirmation',
      clock_timestamp() + interval '7 days')`.execute(admin);
  assert.deepEqual(tierChangeList.parse((await f.call('alice', '/tier-changes')).body).items, []);
  assert.equal((await f.call('alice', change(id, 'confirm'), 'POST')).status, 200);
  assert.equal(await f.state(id), 'void');
  assert.equal(await f.tierOf('carol'), 'inner');
  const later = 'tch_' + randomUUID().replaceAll('-', '');
  await sql`insert into core_tier_changes (id, tenant_id, target_id, requested_by, kind, to_tier, status, expires_at)
    values (${later}, ${f.tenantId}, ${f.ids.carol}, ${f.ids.bob}, 'downgrade', 'outer', 'pending_confirmation',
      clock_timestamp() + interval '7 days')`.execute(admin);
  await tierChanges.sweep();
  assert.equal(await f.state(later), 'void');
  assert.equal(await f.tierOf('carol'), 'inner');
  assert.ok((await f.auditActions()).includes('member.tier_change_void'));
});

void test('(選 B): a company agent\'s core position is the admin\'s alone; inner still needs a second core member', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', guest: 'guest' });
  assert.equal((await companyAgent(f, 'bob', 'core')).status, 403);
  const made = await companyAgent(f, 'alice', 'core');
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(agentDetail.parse(made.body).position, 'core');
  assert.deepEqual(await notices(f, ['alice', 'bob', 'guest'], `職位設為${defaultTierLabels.core}`), [1, 1, 0]);

  const outer = agentDetail.parse((await companyAgent(f, 'bob', 'outer')).body);
  const position = '/agents/' + outer.id + '/position';
  assert.equal((await f.call('bob', position, 'PUT', { position: 'core' })).status, 403);
  const asked = await f.call('bob', position, 'PUT', { position: 'inner' });
  assert.equal(asked.status, 202);
  const card = tierChangeRecord.parse(asked.body);
  const confirm = change(card.id, 'confirm');
  const body = tierChangeConfirm.parse({ desktop_proof: 'A'.repeat(86) });
  assert.equal((await f.call('bob', confirm, 'POST')).status, 403);
  assert.equal((await f.call('bob', confirm, 'POST', body)).status, 403);
  assert.equal((await f.call('guest', confirm, 'POST', body)).status, 403);
  assert.equal(await f.state(card.id), 'pending_confirmation');
  assert.equal((await f.call('alice', confirm, 'POST')).status, 200);
  const raised = await f.call('alice', position, 'PUT', { position: 'core' });
  assert.equal(raised.status, 200);
  const raisedTo = (await sql<{ position_tier: Tier }>`select position_tier from agents where tenant_id = ${f.tenantId}
    and id = ${outer.id}`.execute(admin)).rows.at(0)?.position_tier;
  assert.equal(raisedTo, 'core');
  await f.auditActions();
});

void test('on a company agent\'s request, eligible_confirmers counts exactly who decide() lets confirm', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'core', dave: 'inner' });
  const eligible = async (id: string) => {
    const item = tierChangeList.parse((await f.call('alice', '/tier-changes')).body).items.find((row) => row.id === id);
    return { count: item?.eligible_confirmers, status: item?.status };
  };
  const ask = async (who: string) => {
    const made = agentDetail.parse((await companyAgent(f, who, 'outer')).body);
    const asked = await f.call(who, '/agents/' + made.id + '/position', 'PUT', { position: 'inner' });
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    return tierChangeRecord.parse(asked.body).id;
  };

  // Three core members: the two who are not the proposer.
  const first = await ask('bob');
  assert.deepEqual(await eligible(first), { count: 2, status: 'pending_confirmation' });
  // Core since a moment ago counts too: an agent's request has no tenure rule.
  assert.equal((await f.call('alice', tierPath(f.ids.dave), 'PUT', { tier: 'core' })).status, 200);
  assert.deepEqual(await eligible(first), { count: 3, status: 'pending_confirmation' });
  assert.equal((await f.call('bob', change(first, 'confirm'), 'POST')).status, 403, 'never the proposer');
  assert.equal((await f.call('dave', change(first, 'confirm'), 'POST')).status, 200, 'the new core member may confirm');

  // Every other core member gone: 0, and the request stays open; the proposer alone still may not confirm it.
  const second = await ask('alice');
  for (const who of ['bob', 'carol', 'dave']) {
    assert.equal((await f.call('alice', tierPath(f.ids[who]), 'PUT', { tier: 'inner' })).status, 200, who);
  }
  assert.deepEqual(await eligible(second), { count: 0, status: 'pending_confirmation' });
  assert.equal((await f.call('alice', change(second, 'confirm'), 'POST')).status, 403);
  assert.equal(await f.state(second), 'pending_confirmation');
  await f.auditActions();
});

void test('Bell Tech\'s command names the admin (promoting to core if needed), never a guest', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', guest: 'guest' });
  await assert.rejects(setWorkspaceAdmin(admin, audit, f.tenantId, f.ids.guest), WorkspaceAdminRefused);
  assert.deepEqual(await setWorkspaceAdmin(admin, audit, f.tenantId, f.ids.bob),
    { from: f.ids.alice, to: f.ids.bob, changed: true });
  assert.equal(await f.tierOf('bob'), 'core');
  assert.equal(await adminOf(f), f.ids.bob);
  assert.deepEqual(await notices(f, ['bob', 'alice', 'guest'], 'Bell Tech 依管理指令'), [1, 1, 0]);
  assert.equal((await setWorkspaceAdmin(admin, audit, f.tenantId, f.ids.bob)).changed, false);
  const record = (await sql<{ actor_id: string | null; metadata: { reason: string } }>`select actor_id, metadata
    from audit_records where tenant_id = ${f.tenantId} and action = 'workspace.admin_transferred'`.execute(admin)).rows;
  assert.deepEqual(record.map((row) => [row.actor_id, row.metadata.reason]), [[null, 'bell_tech']]);
  await f.auditActions();
});


const asApp = <T>(f: Fixture, who: string, work: (tx: Parameters<Parameters<typeof withSession>[2]>[0]) => Promise<T>) =>
  withSession(db, { tenantId: f.tenantId, userId: f.ids[who] }, work);

void test('a core member cannot record a tier confirmation in another core member\'s name, or in nobody\'s', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const confirm = (actorId: string | null) => asApp(f, 'bob', (tx) => audit.record(tx, {
    tenantId: f.tenantId, actorId, action: 'member.tier_change_confirmed', objectId: 'tch_s6p127b_' + f.ids.bob.slice(-8) }));
  await assert.rejects(confirm(f.ids.alice), /row-level security/);
  await assert.rejects(confirm(null), /row-level security/);
  await confirm(f.ids.bob);
  const actors = (await sql<{ actor_id: string | null }>`select actor_id from audit_records
    where tenant_id = ${f.tenantId} and action = 'member.tier_change_confirmed'`.execute(admin)).rows;
  assert.deepEqual(actors, [{ actor_id: f.ids.bob }]);
});

void test('no core row by INSERT or by the fixture helper unless you are the admin', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner', dan: 'inner' });
  // A member without a tier row (as after a failed join): bob may add a non-core row, never a core one.
  await sql`delete from member_tiers where tenant_id = ${f.tenantId} and user_id = ${f.ids.dan}`.execute(admin);
  await assert.rejects(asApp(f, 'bob', (tx) => sql`insert into member_tiers (tenant_id, user_id, tier)
    values (${f.tenantId}, ${f.ids.dan}, 'core')`.execute(tx)), { code: '42501' });
  await asApp(f, 'bob', (tx) => sql`insert into member_tiers (tenant_id, user_id, tier)
    values (${f.tenantId}, ${f.ids.dan}, 'outer')`.execute(tx));
  assert.equal(await f.tierOf('dan'), 'outer');
  await assert.rejects(asApp(f, 'bob', (tx) => sql`select br_join_as_fixture('core')`.execute(tx)), { code: '42501' });
  await assert.rejects(asApp(f, 'carol', (tx) => sql`select br_join_as_fixture('core')`.execute(tx)), { code: '42501' });
  assert.equal(await f.tierOf('carol'), 'inner', 'the fixture helper did not make carol core');
});

void test('the only core member\'s Agent level, its channel scope, core and the admin wait while Computer Use may run', async () => {
  const f = await fixture({ alice: 'core', carol: 'inner' });
  const agentId = agentDetail.parse((await companyAgent(f, 'alice', 'outer')).body).id;
  const refused = async (answer: ReturnType<typeof f.call>) => {
    const { status, body } = await answer;
    assert.equal(status, 400, JSON.stringify(body));
    assert.ok(JSON.stringify(body).includes(computerUseRunningText), JSON.stringify(body));
  };
  const agentRow = async () => (await sql<{ position_tier: Tier; channel_scope_id: string | null }>`select position_tier,
    channel_scope_id from agents where tenant_id = ${f.tenantId} and id = ${agentId}`.execute(admin)).rows[0];
  const at = (position: Tier) => f.call('alice', '/agents/' + agentId + '/position', 'PUT', { position });
  const scope = (channelId: string | null) => f.call('alice', '/agents/' + agentId, 'PATCH', { channel_scope_id: channelId });
  const room = await f.call('alice', '/channels', 'POST', { name: 'cu-wait-' + randomUUID().slice(0, 8), visibility: 'public' });
  const roomId = (room.body as { id: string }).id;
  const narrowed = await scope(roomId);
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));

  const work = await mayRunComputerUse(admin, f.tenantId, f.ids.alice);
  await refused(at('inner')); // the only core member decides alone
  await refused(at('core')); // the admin decides alone
  await refused(scope(null));
  assert.deepEqual(await agentRow(), { position_tier: 'outer', channel_scope_id: roomId }, 'nothing was written');
  await refused(f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'core' }));
  assert.equal(await f.tierOf('carol'), 'inner');
  assert.equal((await at('guest')).status, 200, 'a lower level never waits');
  assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'outer' })).status, 200);

  await work.stop();
  assert.equal((await scope(null)).status, 200);
  assert.equal((await at('inner')).status, 200);
  assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'core' })).status, 200);

  // The admin, once there is someone to hand over to.
  const again = await mayRunComputerUse(admin, f.tenantId, f.ids.alice);
  const handOver = () => f.call('alice', '/workspace/admin', 'POST', { user_id: f.ids.carol });
  const workspaceAdminId = async () => (await sql<{ admin_user_id: string | null }>`select admin_user_id from tenant_settings
    where tenant_id = ${f.tenantId}`.execute(admin)).rows.at(0)?.admin_user_id;
  await refused(handOver());
  assert.equal(await workspaceAdminId(), f.ids.alice);
  await again.stop();
  assert.equal((await handOver()).status, 200);
  assert.equal(await workspaceAdminId(), f.ids.carol);
  await f.auditActions();
});

void test('the admin leaves only when no Computer Use may run; nobody else who leaves waits', async () => {
  const f = await fixture({ alice: 'core', carol: 'inner', dave: 'outer' });
  const state = async () => ({ admin: await adminOf(f), alice: await f.tierOf('alice'), carol: await f.tierOf('carol') });
  const before = await state();
  const work = await mayRunComputerUse(admin, f.tenantId, f.ids.alice);
  const refused = await leaveAs(f, 'alice');
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.ok(JSON.stringify(refused.body).includes(computerUseRunningText), JSON.stringify(refused.body));
  assert.deepEqual(await state(), before, 'the admin, the levels and the members are as they were');
  const members = await mayRunComputerUse(admin, f.tenantId, f.ids.dave);
  await members.stop('0 seconds'); // just stopped: still counts for 10 seconds
  assert.equal((await leaveAs(f, 'dave')).status, 204, 'a member who leaves only loses access');
  await work.stop();
  assert.equal((await leaveAs(f, 'alice')).status, 204);
  assert.deepEqual([await adminOf(f), await f.tierOf('carol')], [f.ids.carol, 'core']);
  await f.auditActions();
});

async function creationWaits(f: Fixture, position: Tier) {
  const written = async () => (await sql<{ agents: string; records: string; notices: string }>`select
    (select count(*) from agents where tenant_id = ${f.tenantId}) as agents,
    (select count(*) from audit_records where tenant_id = ${f.tenantId} and action like 'agent.%') as records,
    (select count(*) from staff_messages where tenant_id = ${f.tenantId}) as notices`.execute(admin)).rows[0];
  const work = await mayRunComputerUse(admin, f.tenantId, f.ids.alice);
  const before = await written();
  const { status, body } = await companyAgent(f, 'alice', position);
  assert.equal(status, 400, JSON.stringify(body));
  assert.ok(JSON.stringify(body).includes(computerUseRunningText), JSON.stringify(body));
  assert.deepEqual(await written(), before, 'no agent, no record, no notice');
  await work.stop();
  const created = await companyAgent(f, 'alice', position);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(agentDetail.parse(created.body).position, position);
}

void test('the admin creates an Agent at core only when no Computer Use may run', async () => {
  await creationWaits(await fixture({ alice: 'core', bob: 'core' }), 'core');
});

void test('the only core member creates an Agent at inner only when no Computer Use may run', async () => {
  await creationWaits(await fixture({ alice: 'core', carol: 'inner' }), 'inner');
});

void test('creating an Agent at outer or guest, or at inner when another core member confirms, does not wait', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const work = await mayRunComputerUse(admin, f.tenantId, f.ids.alice);
  for (const [position, start] of [['outer', 'outer'], ['guest', 'guest'], ['inner', 'outer']] as const) {
    const created = await companyAgent(f, 'alice', position);
    assert.equal(created.status, 201, position + ' ' + JSON.stringify(created.body));
    assert.equal(agentDetail.parse(created.body).position, start);
  }
  await work.stop();
});

void test('a company agent\'s position becomes core in the database only by the admin', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const created = await companyAgent(f, 'bob', 'outer');
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const agentId = agentDetail.parse(created.body).id;
  const raise = (who: string) => asApp(f, who, (tx) => sql`update agents set position_tier = 'core'
    where tenant_id = ${f.tenantId} and id = ${agentId}`.execute(tx));
  await assert.rejects(raise('bob'), { code: '42501' });
  await assert.rejects(asApp(f, 'bob', (tx) => sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt,
      runtime, model, scope, capability, position_tier)
    select ${'agt_' + randomUUID()}, tenant_id, kind, name || ' 2', owner_id, system_prompt, runtime, model, scope, capability,
      'core' from agents where tenant_id = ${f.tenantId} and id = ${agentId}`.execute(tx)), { code: '42501' });
  const position = async () => (await sql<{ position_tier: Tier }>`select position_tier from agents
    where id = ${agentId}`.execute(admin)).rows.at(0)?.position_tier;
  assert.equal(await position(), 'outer');
  await raise('alice');
  assert.equal(await position(), 'core');
  // Already core: bob changing other columns of the row (or lowering it) is not blocked by this rule.
  await asApp(f, 'bob', (tx) => sql`update agents set position_tier = 'inner' where tenant_id = ${f.tenantId}
    and id = ${agentId}`.execute(tx));
  assert.equal(await position(), 'inner');
});

void test('the admin\'s account and membership row cannot be deleted', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  await assert.rejects(sql`delete from "member" where "organizationId" = ${f.tenantId} and "userId" = ${f.ids.alice}`
    .execute(admin), /the workspace admin stays a member/);
  await assert.rejects(sql`delete from "user" where id = ${f.ids.alice}`.execute(admin), { code: /^(23503|42501)$/ });
  const restrict = (await sql<{ deltype: string }>`select confdeltype as deltype from pg_constraint
    where conname = 'tenant_settings_admin_user_id_fkey'`.execute(admin)).rows;
  assert.deepEqual(restrict, [{ deltype: 'r' }]);
  assert.equal(await adminOf(f), f.ids.alice);
  // Someone who is not the admin is still removed as before.
  assert.equal((await f.call('alice', member(f.ids.bob), 'DELETE')).status, 204);
});

void test('deleting the whole organization passes the admin-member guard; the admin row alone does not', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  await assert.rejects(sql`delete from "member" where "organizationId" = ${f.tenantId} and "userId" = ${f.ids.alice}`
    .execute(admin), { code: '42501' });
  await sql`delete from "organization" where id = ${f.tenantId}`.execute(admin);
  const left = (await sql<{ n: string }>`select count(*)::text as n from "member" where "organizationId" = ${f.tenantId}`
    .execute(admin)).rows;
  assert.deepEqual(left, [{ n: '0' }]);
});

void test('a pending core invitation from someone who is not the admin is canceled and audited', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const invite = async (inviter: string, tier: Tier) => {
    const id = 'inv_' + randomUUID().slice(0, 12);
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${id}, ${f.tenantId}, ${id + '@example.test'}, 'member', 'pending', now() + interval '7 days',
        ${f.ids[inviter]}, ${tier})`.execute(admin);
    return id;
  };
  const stale = await invite('bob', 'core');
  const fine = await invite('alice', 'core');
  const inner = await invite('bob', 'inner');
  await tierChanges.sweep();
  const status = async (id: string) => (await sql<{ status: string }>`select status from "invitation" where id = ${id}`
    .execute(admin)).rows.at(0)?.status;
  assert.deepEqual([await status(stale), await status(fine), await status(inner)], ['canceled', 'pending', 'pending']);
  const records = (await sql<{ actor_id: string | null; object_id: string }>`select actor_id, object_id from audit_records
    where tenant_id = ${f.tenantId} and action = 'invitation.canceled'`.execute(admin)).rows;
  assert.deepEqual(records, [{ actor_id: null, object_id: stale }]);
  // After a handover the old admin's core invitation is canceled the same way.
  assert.equal((await f.call('alice', workspaceApiPaths.admin.replace('/api', ''), 'POST', { user_id: f.ids.bob })).status, 200);
  await tierChanges.sweep();
  assert.equal(await status(fine), 'canceled');
  await f.auditActions();
});

void test('the admin sees who would take over (admin_successor), the same person leave then picks; others never', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', dave: 'outer', guest: 'guest' });
  await tenure(f, 'bob', '2026-06-02T00:00:00Z');
  await tenure(f, 'carol', '2026-06-01T00:00:00Z');
  const list = async (who: string) => {
    const response = await f.call(who, '/tier-changes');
    assert.equal(response.status, 200);
    return { raw: response.body as Record<string, unknown>, parsed: tierChangeList.parse(response.body) };
  };
  const preview = (await list('alice')).parsed.admin_successor;
  assert.deepEqual(preview, { user_id: f.ids.carol, name: 'carol', tier: 'inner' });
  assert.equal((await f.call('guest', '/tier-changes')).status, 403);
  assert.equal((await leaveAs(f, 'alice')).status, 204);
  assert.equal(await adminOf(f), preview.user_id, 'the preview is who leave really picked');
  assert.equal(await f.tierOf('carol'), 'core');
  // Carol is now the admin and sees her own successor; a core member who is not the admin gets no such field.
  assert.equal((await f.call('carol', tierPath(f.ids.bob), 'PUT', { tier: 'core' })).status, 200);
  assert.equal('admin_successor' in (await list('bob')).raw, false);
  assert.deepEqual((await list('carol')).parsed.admin_successor, { user_id: f.ids.bob, name: 'bob', tier: 'core' });
  // Nobody left to take over: null, and leaving is refused.
  const alone = await fixture({ alice: 'core', guest: 'guest' });
  const lonely = await alone.call('alice', '/tier-changes');
  assert.equal(tierChangeList.parse(lonely.body).admin_successor, null);
  assert.equal((await leaveAs(alone, 'alice')).status, 409);
});

void test('accepting an invitation and handing the admin over never interleave (two connections)', async () => {
  // The accept flow (auth.ts) opens its transaction with lockMembership and only then reads the admin; the handover
  // (API and br_transfer_workspace_admin itself) takes the same lock. Whichever comes first, the other waits.
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'core' });
  const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { open, opened };
  };
  const seen: string[] = [];

  // (1) Accepting holds the lock: the handover waits, and the accept reads the admin as it was (alice).
  const locked = gate();
  const release = gate();
  const accepting = asApp(f, 'carol', async (tx) => {
    await lockMembership(tx, f.tenantId);
    locked.open();
    await release.opened;
    seen.push('accept saw ' + String(await workspaceAdmin(tx)));
  });
  await locked.opened;
  const handing = f.call('alice', workspaceApiPaths.admin.replace('/api', ''), 'POST', { user_id: f.ids.bob })
    .then((response) => { seen.push('handover ' + String(response.status)); });
  await wait(300);
  assert.deepEqual([...seen], [], 'the handover waits for the accept transaction');
  release.open();
  await Promise.all([accepting, handing]);
  assert.deepEqual([...seen], ['accept saw ' + f.ids.alice, 'handover 200']);

  // (2) A handover holds the lock (inside br_transfer_workspace_admin): the accept waits and then reads the new admin,
  // so a core invitation from the old admin no longer counts.
  seen.length = 0;
  const transferred = gate();
  const commit = gate();
  const handover = asApp(f, 'bob', async (tx) => {
    await sql`select br_transfer_workspace_admin(${f.ids.carol})`.execute(tx);
    transferred.open();
    await commit.opened;
    seen.push('handover committed');
  });
  await transferred.opened;
  const accept = asApp(f, 'alice', async (tx) => {
    await lockMembership(tx, f.tenantId);
    seen.push('accept saw ' + String(await workspaceAdmin(tx)));
  });
  await wait(300);
  assert.deepEqual([...seen], [], 'the accept waits for the handover transaction');
  commit.open();
  await Promise.all([handover, accept]);
  assert.deepEqual([...seen], ['handover committed', 'accept saw ' + f.ids.carol]);
});

void test('leaving with expected_successor_id hands over only to that person; otherwise 409 and nothing changes', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', guest: 'guest' });
  await tenure(f, 'bob', '2026-06-02T00:00:00Z');
  await tenure(f, 'carol', '2026-06-01T00:00:00Z');
  const shown = tierChangeList.parse((await f.call('alice', '/tier-changes')).body).admin_successor;
  assert.equal(shown?.user_id, f.ids.carol);
  assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'core' })).status, 200);
  const snapshot = async () => (await sql<{ user_id: string; tier: Tier }>`select user_id, tier from member_tiers
    where tenant_id = ${f.tenantId} order by user_id`.execute(admin)).rows;
  const before = await snapshot();
  const auditBefore = (await f.auditActions()).length;
  const refused = await leaveAs(f, 'alice', { expected_successor_id: f.ids.carol });
  assert.equal(refused.status, 409);
  assert.equal((refused.body as { error: { code: string } }).error.code, 'SUCCESSOR_CHANGED');
  assert.equal(await adminOf(f), f.ids.alice, 'the admin is unchanged');
  assert.deepEqual(await snapshot(), before, 'every member and tier is unchanged');
  assert.equal((await f.auditActions()).length, auditBefore, 'nothing audited');
  assert.equal((await leaveAs(f, 'alice', { expected_successor_id: 'not-a-user-id' })).status, 400);
  // The page refreshes and shows bob: the same person is chosen, so alice leaves and bob takes over.
  const refreshed = tierChangeList.parse((await f.call('alice', '/tier-changes')).body).admin_successor;
  assert.equal(refreshed?.user_id, f.ids.bob);
  assert.equal((await leaveAs(f, 'alice', { expected_successor_id: f.ids.bob })).status, 204);
  assert.equal(await adminOf(f), f.ids.bob);
  assert.equal(await f.tierOf('alice'), undefined);
  await f.auditActions();
});


/** A pending invitation from `inviter` into `tier`, for a new verified user who is not in the company yet. */
async function invitationFrom(f: Fixture, inviter: string, tier: Tier) {
  const suffix = randomUUID().slice(0, 8);
  const invitee = 'usr_s6p157_' + suffix;
  const id = 'inv_s6p157_' + suffix;
  await admin.transaction().execute(async (tx) => {
    await tx.insertInto('user').values({ id: invitee, name: 'S6p-157', email: invitee + '@example.test', emailVerified: true })
      .execute();
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${id}, ${f.tenantId}, ${invitee + '@example.test'}, 'member', 'pending', now() + interval '7 days',
        ${f.ids[inviter]}, ${tier})`.execute(tx);
  });
  return { id, invitee };
}
type Invited = Awaited<ReturnType<typeof invitationFrom>>;

/** better-auth's accept straight on the database as the invitee (no API check): accepted, own member row, applied. */
function acceptInDb(f: Fixture, inv: Invited) {
  return withSession(db, { tenantId: f.tenantId, userId: inv.invitee }, async (tx) => {
    await sql`update "invitation" set status = 'accepted' where id = ${inv.id}`.execute(tx);
    await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
      values (${randomUUID()}, ${f.tenantId}, ${inv.invitee}, 'member', now())`.execute(tx);
    await sql`select * from br_apply_invitation(${inv.id})`.execute(tx);
  });
}
async function invitationStatus(inv: Invited) {
  return (await sql<{ status: string }>`select status from "invitation" where id = ${inv.id}`.execute(admin)).rows[0]?.status;
}
/** As if the trigger had missed it (a row older than 116, or written past it): pending again, through the owner. */
async function reopen(inv: Invited) {
  await sql`update "invitation" set status = 'pending' where id = ${inv.id}`.execute(admin);
}
async function cancelRecords(f: Fixture) {
  return (await sql<{ actor_id: string | null; object_id: string; reason: string }>`select actor_id, object_id,
      metadata->>'reason' as reason from audit_records where tenant_id = ${f.tenantId} and action = 'invitation.canceled'
    order by object_id`.execute(admin)).rows;
}
const refusedNow = (tier: Tier) => (error: unknown) => {
  const e = error as { code?: string; message?: string };
  assert.equal(e.code, '42501', String(e.message));
  assert.match(e.message ?? '', new RegExp('can no longer invite into ' + tier));
  return true;
};
const memberTierOf = async (f: Fixture, userId: string) => (await sql<{ tier: Tier }>`select tier from member_tiers
  where tenant_id = ${f.tenantId} and user_id = ${userId}`.execute(admin)).rows.at(0)?.tier;

void test('an inner inviter lowered to outer: their outer invitation is canceled, audited, and refused', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const inv = await invitationFrom(f, 'bob', 'outer');
  assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'outer' })).status, 200);
  assert.equal(await invitationStatus(inv), 'canceled');
  assert.deepEqual(await cancelRecords(f), [{ actor_id: f.ids.alice, object_id: inv.id, reason: 'inviter_demoted' }]);
  // The database's own check, not only the trigger: put back as pending, accepting it is still refused.
  await reopen(inv);
  await assert.rejects(acceptInDb(f, inv), refusedNow('outer'));
  assert.equal(await memberTierOf(f, inv.invitee), undefined);
  await f.auditActions();
});

void test('a core inviter lowered to inner loses only the inner invitation; the outer one still works', async () => {
  const f = await fixture({ alice: 'core', carol: 'core' });
  const inner = await invitationFrom(f, 'carol', 'inner');
  const outer = await invitationFrom(f, 'carol', 'outer');
  assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'inner' })).status, 200);
  assert.deepEqual([await invitationStatus(inner), await invitationStatus(outer)], ['canceled', 'pending']);
  assert.deepEqual(await cancelRecords(f), [{ actor_id: f.ids.alice, object_id: inner.id, reason: 'inviter_demoted' }]);
  await reopen(inner);
  await assert.rejects(acceptInDb(f, inner), refusedNow('inner'));
  await acceptInDb(f, outer);
  assert.equal(await memberTierOf(f, outer.invitee), 'outer');
  await f.auditActions();
});

void test('the pending invitations of an inviter who was removed or left are all canceled and audited', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner', erin: 'inner', fred: 'inner' });
  const fromDan = [await invitationFrom(f, 'dan', 'outer'), await invitationFrom(f, 'dan', 'guest')];
  const fromErin = await invitationFrom(f, 'erin', 'outer');
  const fromFred = await invitationFrom(f, 'fred', 'outer');
  assert.equal((await f.call('alice', member(f.ids.dan), 'DELETE')).status, 204);
  assert.equal((await leaveAs(f, 'erin')).status, 204);
  assert.deepEqual(await Promise.all([...fromDan, fromErin, fromFred].map(invitationStatus)),
    ['canceled', 'canceled', 'canceled', 'pending']);
  const expected = [
    ...fromDan.map((inv) => ({ actor_id: f.ids.alice, object_id: inv.id, reason: 'inviter_removed' })),
    { actor_id: f.ids.erin, object_id: fromErin.id, reason: 'inviter_removed' },
  ].sort((x, y) => x.object_id.localeCompare(y.object_id));
  assert.deepEqual(await cancelRecords(f), expected);
  await f.auditActions();
});

void test('with no change to the inviter, every tier they may invite into is accepted as before', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'core' });
  const cases: [string, Tier][] = [['alice', 'core'], ['alice', 'inner'], ['alice', 'outer'], ['alice', 'guest'],
    ['carol', 'inner'], ['bob', 'outer'], ['bob', 'guest']];
  const invitations = [];
  for (const [inviter, tier] of cases) invitations.push({ tier, inv: await invitationFrom(f, inviter, tier) });
  // Someone else's change cancels nothing, nor does raising the inviter.
  assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'core' })).status, 200);
  for (const { tier, inv } of invitations) {
    assert.equal(await invitationStatus(inv), 'pending', tier);
    await acceptInDb(f, inv);
    assert.equal(await memberTierOf(f, inv.invitee), tier);
  }
  assert.deepEqual(await cancelRecords(f), []);
});

void test('migration 116\'s br_may_invite is the in-memory authz\'s invite_<tier> table', async () => {
  const ladder: Tier[] = ['guest', 'outer', 'inner', 'core'];
  const tiers: Tier[] = ['core', 'inner', 'outer', 'guest'];
  const rows = (await sql<{ inviter: Tier | null; tier: Tier; ok: boolean }>`select a as inviter, t as tier,
      br_may_invite(a, t) as ok from unnest(array['core', 'inner', 'outer', 'guest', null]::text[]) a,
      unnest(array['core', 'inner', 'outer', 'guest']::text[]) t`.execute(admin)).rows;
  assert.equal(rows.length, 20);
  for (const row of rows) {
    const needs = tenantPermissionMinimum[`invite_${row.tier}`];
    const expected = row.inviter !== null && ladder.indexOf(row.inviter) >= ladder.indexOf(needs);
    assert.equal(row.ok, expected, `${row.inviter ?? 'none'} inviting into ${row.tier}`);
  }
  assert.ok(tiers.every((tier) => `invite_${tier}` in tenantPermissionMinimum));
});


type Level = 'public' | 'internal' | 'confidential' | 'secret';

/** A private channel of `level` made by `owner` (an owner row), with these plain members, written by the table owner. */
async function channelOf(f: Fixture, owner: string, level: Level, members: string[] = []) {
  const id = 'chn_s6p159_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into channels (id, tenant_id, name, description, visibility, data_level, created_by)
      values (${id}, ${f.tenantId}, ${'S6p-159 ' + level}, '', 'private', ${level}, ${f.ids[owner]})`.execute(tx);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${f.tenantId}, ${id}, ${f.ids[owner]}, 'owner')`.execute(tx);
    for (const name of members) {
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${f.tenantId}, ${id}, ${f.ids[name]}, 'member')`.execute(tx);
    }
  });
  return id;
}
/** Which of these channels `who` reads (channels RLS, br_can_read_channel), in the order given. */
async function reads(f: Fixture, who: string, channels: string[]) {
  const seen = await withSession(db, { tenantId: f.tenantId, userId: f.ids[who] }, async (tx) => new Set((await sql<{ id: string }>`
    select id from channels where id = any(${channels}::text[])`.execute(tx)).rows.map((row) => row.id)));
  return channels.map((id) => seen.has(id));
}
// What opens the messages. `reads` also counts a unit channel's row, which core and the unit's managers see to run it (081).
async function readsMessages(f: Fixture, who: string, channel: string) {
  return withSession(db, { tenantId: f.tenantId, userId: f.ids[who] }, async (tx) => (await sql<{ can: boolean }>`
    select br_can_read_channel(${f.tenantId}, ${channel}) as can`.execute(tx)).rows[0]?.can);
}
async function rowOf(f: Fixture, channel: string, who: string) {
  return (await sql<{ role: string; exception: boolean }>`select role, exception from channel_members
    where tenant_id = ${f.tenantId} and channel_id = ${channel} and user_id = ${f.ids[who]}`.execute(admin)).rows.at(0);
}
async function channelRecords(f: Fixture, action: string) {
  return (await sql<{ actor_id: string | null; object_id: string; metadata: unknown }>`select actor_id, object_id, metadata
    from audit_records where tenant_id = ${f.tenantId} and action = ${action} order by object_id`.execute(admin)).rows;
}

void test('an inner member lowered to guest leaves the confidential and internal channels, audited, owners told',
  async () => {
    const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner' });
    const confidential = await channelOf(f, 'carol', 'confidential', ['bob']);
    const internal = await channelOf(f, 'carol', 'internal', ['bob']);
    const open = await channelOf(f, 'carol', 'public', ['bob']);
    assert.deepEqual(await reads(f, 'bob', [confidential, internal, open]), [true, true, true]);
    assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'guest' })).status, 200);
    assert.deepEqual([await rowOf(f, confidential, 'bob'), await rowOf(f, internal, 'bob'), (await rowOf(f, open, 'bob'))?.role],
      [undefined, undefined, 'member']);
    assert.deepEqual(await reads(f, 'bob', [confidential, internal, open]), [false, false, true]);
    assert.deepEqual(await channelRecords(f, 'channel.member_removed'), [confidential, internal].sort().map((id) => ({
      actor_id: f.ids.alice, object_id: id, metadata: { conversation_id: id, member_id: f.ids.bob, reason: 'tier_lowered' },
    })));
    assert.deepEqual(await notices(f, ['carol', 'alice', 'bob'], '因為身分調整，已退出頻道'), [2, 0, 0]);
    await f.auditActions();
  });

void test('an inner member lowered to outer leaves the confidential channel and still reads the internal one',
  async () => {
    const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner' });
    const confidential = await channelOf(f, 'carol', 'confidential', ['bob']);
    const internal = await channelOf(f, 'carol', 'internal', ['bob']);
    assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'outer' })).status, 200);
    assert.deepEqual(await reads(f, 'bob', [confidential, internal]), [false, true]);
    assert.equal((await rowOf(f, internal, 'bob'))?.role, 'member');
    // Raising them again gives nothing back by itself, and changing someone else takes nobody out.
    assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'inner' })).status, 200);
    assert.equal(await rowOf(f, confidential, 'bob'), undefined);
    assert.equal((await rowOf(f, confidential, 'carol'))?.role, 'owner');
    await f.auditActions();
  });

void test('a creator lowered below their channel no longer reads it through created_by', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const mine = await channelOf(f, 'bob', 'confidential');
  assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'outer' })).status, 200);
  assert.equal(await rowOf(f, mine, 'bob'), undefined);
  assert.deepEqual(await reads(f, 'bob', [mine]), [false]);
  // As the only owner, the workspace admin hears of it.
  assert.deepEqual(await notices(f, ['alice'], '因為身分調整，已退出頻道'), [1]);
  // The creator branch alone (no member row ever). These rows are written without an owner row, since a channel that
  // has had one is read only by being in it (204). Now outer, bob does not read a confidential channel of their own
  // that nobody has been in: only the data level ceiling stops them. A creator whose tier reads the level still does.
  const neverJoined = async (owner: string, level: Level) => {
    const id = 'chn_creator_' + randomUUID().slice(0, 8);
    await sql`insert into channels (id, tenant_id, name, description, visibility, data_level, created_by)
      values (${id}, ${f.tenantId}, ${'creator-only ' + level}, '', 'private', ${level}, ${f.ids[owner]})`.execute(admin);
    return id;
  };
  assert.deepEqual(await reads(f, 'bob', [await neverJoined('bob', 'confidential')]), [false]);
  assert.deepEqual(await reads(f, 'alice', [await neverJoined('alice', 'secret')]), [true]);
  await f.auditActions();
});

void test('the workspace admin adds an outer member to a confidential channel as an exception, which stays when lowered',
  async () => {
    const f = await fixture({ alice: 'core', dan: 'outer' });
    assert.equal(await adminOf(f), f.ids.alice);
    const confidential = await channelOf(f, 'alice', 'confidential');
    const added = await f.call('alice', '/channels/' + confidential + '/members', 'POST', { user_id: f.ids.dan });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual(await rowOf(f, confidential, 'dan'), { role: 'member', exception: true });
    assert.deepEqual((await channelRecords(f, 'channel.member_added')).map((row) => row.metadata),
      [{ conversation_id: confidential, member_id: f.ids.dan, exception: true }]);
    assert.equal((await f.call('alice', tierPath(f.ids.dan), 'PUT', { tier: 'guest' })).status, 200);
    assert.deepEqual(await rowOf(f, confidential, 'dan'), { role: 'member', exception: true });
    assert.deepEqual(await reads(f, 'dan', [confidential]), [true]);
    assert.deepEqual(await channelRecords(f, 'channel.member_removed'), []);
    await f.auditActions();
  });

void test('a channel owner who is not the admin cannot add someone whose tier does not read the channel (403)',
  async () => {
    const f = await fixture({ alice: 'core', carol: 'core', erin: 'outer' });
    assert.equal(await adminOf(f), f.ids.alice);
    const confidential = await channelOf(f, 'carol', 'confidential');
    const internal = await channelOf(f, 'carol', 'internal');
    const refused = await f.call('carol', '/channels/' + confidential + '/members', 'POST', { user_id: f.ids.erin });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(await rowOf(f, confidential, 'erin'), undefined);
    // Creating a channel with them in it is refused the same way (carol, core, may create channels).
    const created = await f.call('carol', '/channels', 'POST', { name: 'S6p-159 created confidential', description: '', visibility: 'private',
      data_level: 'confidential', member_ids: [f.ids.erin] });
    assert.equal(created.status, 403, JSON.stringify(created.body));
    const plain = await f.call('carol', '/channels', 'POST', { name: 'S6p-159 created internal', description: '', visibility: 'private',
      data_level: 'internal', member_ids: [f.ids.erin] });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    // A tier that reads the level is added as before, a plain row.
    assert.equal((await f.call('carol', '/channels/' + internal + '/members', 'POST', { user_id: f.ids.erin })).status, 201);
    assert.deepEqual(await rowOf(f, internal, 'erin'), { role: 'member', exception: false });
    await f.auditActions();
  });

void test('the database refuses the same rows straight from the app connection (member_add_level)', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', erin: 'outer' });
  const confidential = await channelOf(f, 'bob', 'confidential');
  const insertAs = (who: string, exception: boolean) => withSession(db, { tenantId: f.tenantId, userId: f.ids[who] },
    (tx) => sql`insert into channel_members (tenant_id, channel_id, user_id, role, exception)
      values (${f.tenantId}, ${confidential}, ${f.ids.erin}, 'member', ${exception})`.execute(tx));
  const refused = (error: unknown) => (error as { code?: string }).code === '42501';
  await assert.rejects(insertAs('bob', false), refused);
  await assert.rejects(insertAs('bob', true), refused);
  assert.equal(await rowOf(f, confidential, 'erin'), undefined);
});


void test('a public channel above the tier of a non-member is neither listed nor read; within the tier it is', async () => {
  const f = await fixture({ alice: 'core', carol: 'inner', dan: 'inner', erin: 'outer', gil: 'guest' });
  const made = await f.call('carol', '/channels', 'POST', { name: 'S6p-163 public confidential', description: '',
    visibility: 'public', data_level: 'confidential' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const high = (made.body as { id: string }).id;
  const posted = await f.call('carol', '/channels/' + high + '/messages', 'POST', { topic: 'plan', body: 'S6p-163 confidential plan' });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  const low = await channelOf(f, 'carol', 'internal');
  await sql`update channels set visibility = 'public' where tenant_id = ${f.tenantId} and id = ${low}`.execute(admin);
  const listed = async (who: string) => ((await f.call(who, '/channels')).body as { items: { id: string }[] }).items
    .map((row) => row.id).filter((id) => id === high || id === low).sort();
  // Outer (reads up to internal), not a member: the confidential one is gone from the list, and 404 like any unread channel.
  assert.deepEqual(await reads(f, 'erin', [high, low]), [false, true]);
  assert.deepEqual(await listed('erin'), [low]);
  assert.equal((await f.call('erin', '/channels/' + high)).status, 404);
  assert.equal((await f.call('erin', '/channels/' + high + '/messages')).status, 404);
  assert.equal((await f.call('erin', '/channels/' + high + '/topics')).status, 404);
  assert.equal((await f.call('erin', '/channels/' + high + '/messages', 'POST', { topic: 'plan', body: 'hi' })).status, 404);
  assert.equal((await f.call('erin', '/channels/' + high + '/members', 'POST', { user_id: f.ids.erin })).status, 404);
  assert.equal(await rowOf(f, high, 'erin'), undefined);
  // Inner, not a member, reads it as before (public rule, level within the tier).
  assert.deepEqual(await reads(f, 'dan', [high, low]), [true, true]);
  assert.deepEqual(await listed('dan'), [high, low].sort());
  const page = await f.call('dan', '/channels/' + high + '/messages');
  assert.equal(page.status, 200);
  assert.ok(JSON.stringify(page.body).includes('S6p-163 confidential plan'));
  // A guest never read public channels; nothing changes for them.
  assert.deepEqual(await reads(f, 'gil', [high, low]), [false, false]);
  // Even a public channel at the public level: a guest still does not read it through the public rule; outer does.
  const open = await channelOf(f, 'carol', 'public');
  await sql`update channels set visibility = 'public' where tenant_id = ${f.tenantId} and id = ${open}`.execute(admin);
  assert.deepEqual(await reads(f, 'gil', [open]), [false]);
  assert.deepEqual(await reads(f, 'erin', [open]), [true]);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role, exception)
    values (${f.tenantId}, ${high}, ${f.ids.erin}, 'member', true)`.execute(admin);
  assert.deepEqual(await rowOf(f, high, 'erin'), { role: 'member', exception: true });
  assert.deepEqual(await reads(f, 'erin', [high]), [true]);
  assert.equal((await f.call('erin', '/channels/' + high + '/messages')).status, 200);
  await f.auditActions();
});

void test('an outer member joining a public confidential channel gets 404 and no member row', async () => {
  const f = await fixture({ alice: 'core', carol: 'inner', erin: 'outer' });
  const made = await f.call('carol', '/channels', 'POST', { name: 'S6p-163 join', description: '',
    visibility: 'public', data_level: 'confidential' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const high = (made.body as { id: string }).id;
  // OpenFGA would allow join_public for outer; the route reads the channel through RLS first, so the answer is 404.
  const joined = await f.call('erin', '/channels/' + high + '/members', 'POST', { user_id: f.ids.erin });
  assert.equal(joined.status, 404, JSON.stringify(joined.body));
  assert.equal(await rowOf(f, high, 'erin'), undefined);
  assert.equal((await f.call('erin', '/channels/' + high + '/members')).status, 404);
  // Control: the same join on a public internal channel (within outer's tier), made through the API, works.
  const lowMade = await f.call('carol', '/channels', 'POST', { name: 'S6p-163 join low', description: '',
    visibility: 'public', data_level: 'internal' });
  assert.equal(lowMade.status, 201, JSON.stringify(lowMade.body));
  const low = (lowMade.body as { id: string }).id;
  const ok = await f.call('erin', '/channels/' + low + '/members', 'POST', { user_id: f.ids.erin });
  assert.ok(ok.status === 200 || ok.status === 201, JSON.stringify(ok.body));
  assert.notEqual(await rowOf(f, low, 'erin'), undefined);
  await f.auditActions();
});

void test('an inner member lowered to outer no longer lists, reads, posts in or rejoins a public confidential channel', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', dan: 'outer' });
  assert.equal(await adminOf(f), f.ids.alice);
  const made = await f.call('alice', '/channels', 'POST', { name: 'S6p-163 lowered', description: '',
    visibility: 'public', data_level: 'confidential' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const high = (made.body as { id: string }).id;
  const path = '/channels/' + high;
  const lists = async (who: string) => ((await f.call(who, '/channels')).body as { items: { id: string }[] }).items
    .some((row) => row.id === high);
  // Bob joined it, carol only reads it through the public rule, dan (outer) is the admin's exception.
  const joined = await f.call('bob', path + '/members', 'POST', { user_id: f.ids.bob });
  assert.ok(joined.status === 200 || joined.status === 201, JSON.stringify(joined.body));
  assert.equal((await f.call('alice', path + '/members', 'POST', { user_id: f.ids.dan })).status, 201);
  assert.deepEqual(await rowOf(f, high, 'dan'), { role: 'member', exception: true });
  const posted = await f.call('bob', path + '/messages', 'POST', { topic: 'plan', body: 'S6p-163 before lowering' });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  for (const who of ['bob', 'carol', 'dan']) {
    assert.equal(await lists(who), true, who);
    assert.equal((await f.call(who, path + '/messages')).status, 200, who);
  }
  for (const who of ['bob', 'carol']) {
    assert.equal((await f.call('alice', tierPath(f.ids[who]), 'PUT', { tier: 'outer' })).status, 200, who);
  }
  for (const who of ['bob', 'carol']) {
    assert.equal(await rowOf(f, high, who), undefined, who);
    assert.equal(await lists(who), false, who);
    assert.equal((await f.call(who, path)).status, 404, who);
    assert.equal((await f.call(who, path + '/messages')).status, 404, who);
    assert.equal((await f.call(who, path + '/messages', 'POST', { topic: 'plan', body: 'after' })).status, 404, who);
    assert.equal((await f.call(who, path + '/members', 'POST', { user_id: f.ids[who] })).status, 404, who);
    assert.equal(await rowOf(f, high, who), undefined, who);
  }
  // The exception has the same tier as bob and carol now, and still lists and reads the channel.
  assert.equal(await lists('dan'), true);
  const page = await f.call('dan', path + '/messages');
  assert.equal(page.status, 200);
  assert.ok(JSON.stringify(page.body).includes('S6p-163 before lowering'));
  await f.auditActions();
});


void test('br_apply_invitation skips a listed channel above the invited tier, also for invitations from before the rule',
  async () => {
    const f = await fixture({ alice: 'core', bob: 'inner' });
    const confidential = await channelOf(f, 'bob', 'confidential');
    const internal = await channelOf(f, 'bob', 'internal');
    const open = await channelOf(f, 'bob', 'public');
    // Written past the API (which now refuses it when made), as an invitation from before this rule.
    const guest = await invitationFrom(f, 'bob', 'guest');
    const outer = await invitationFrom(f, 'bob', 'outer');
    for (const inv of [guest, outer]) {
      await sql`update "invitation" set "channelIds" = ${[confidential, internal, open].join(',')} where id = ${inv.id}`
        .execute(admin);
    }
    const joined = async (inv: Invited) => (await sql<{ channel_id: string }>`select channel_id from channel_members
      where tenant_id = ${f.tenantId} and user_id = ${inv.invitee}`.execute(admin)).rows.map((row) => row.channel_id).sort();
    await acceptInDb(f, guest);
    assert.equal(await memberTierOf(f, guest.invitee), 'guest');
    assert.deepEqual(await joined(guest), [open]);
    await acceptInDb(f, outer);
    assert.deepEqual(await joined(outer), [internal, open].sort());
    assert.deepEqual(await reads(f, 'bob', [confidential]), [true]);
  });

void test('br_channel_member_level_ok answers a plain member only about themselves', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', erin: 'outer', gina: 'core' });
  assert.equal(await adminOf(f), f.ids.alice);
  const internal = await channelOf(f, 'bob', 'internal', ['carol']);
  const ask = (who: string, about: string) => withSession(db, { tenantId: f.tenantId, userId: f.ids[who] },
    async (tx) => (await sql<{ ok: boolean }>`select br_channel_member_level_ok(${f.tenantId}, ${internal},
      ${f.ids[about]}, false) as ok`.execute(tx)).rows.at(0)?.ok);
  // erin (outer) reads internal: the owner, the admin and erin herself get the true answer.
  assert.equal(await ask('bob', 'erin'), true);
  assert.equal(await ask('alice', 'erin'), true);
  assert.equal(await ask('erin', 'erin'), true);
  assert.equal(await ask('carol', 'carol'), true);
  // carol is a plain member: asking about a colleague answers false, whatever their tier.
  assert.equal(await ask('carol', 'erin'), false);
  assert.equal(await ask('carol', 'bob'), false);
  // gina is core but not the admin: running every unit (081) opens no question about a channel that is not a unit's.
  assert.equal(await ask('gina', 'erin'), false);
});

void test('the workspace admin adds a lowered member back as an exception to a channel they cannot see',
  async () => {
    const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', dave: 'inner', frank: 'inner' });
    assert.equal(await adminOf(f), f.ids.alice);
    const confidential = await channelOf(f, 'bob', 'confidential', ['carol']);
    assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'outer' })).status, 200);
    assert.equal(await rowOf(f, confidential, 'carol'), undefined);
    const add = (who: string, channel: string, user: string) => f.call(who, '/channels/' + channel + '/members', 'POST',
      { user_id: f.ids[user] });
    // The owner, not the admin: 403 with the message that sends them to the admin.
    assert.equal((await add('bob', confidential, 'carol')).status, 403);
    const back = await add('alice', confidential, 'carol');
    assert.equal(back.status, 201, JSON.stringify(back.body));
    assert.deepEqual(await rowOf(f, confidential, 'carol'), { role: 'member', exception: true });
    assert.deepEqual((await channelRecords(f, 'channel.member_added')).map((row) => [row.actor_id, row.metadata]),
      [[f.ids.alice, { conversation_id: confidential, member_id: f.ids.carol, exception: true }]]);
    assert.equal((await add('alice', confidential, 'carol')).status, 200);
    assert.deepEqual(await reads(f, 'carol', [confidential]), [true]);
    // Adding opens nothing to the admin, and only an exception: a person who fits is the owner's to add.
    assert.deepEqual(await reads(f, 'alice', [confidential]), [false]);
    assert.equal((await add('alice', confidential, 'dave')).status, 404);
    assert.equal(await rowOf(f, confidential, 'dave'), undefined);
    assert.equal((await add('alice', 'chn_s6p159_none', 'carol')).status, 404);
    // Nobody else: another inner member who does not see the channel.
    assert.equal((await f.call('alice', tierPath(f.ids.dave), 'PUT', { tier: 'outer' })).status, 200);
    assert.equal((await add('frank', confidential, 'dave')).status, 404);
    assert.equal(await rowOf(f, confidential, 'dave'), undefined);
    await f.auditActions();
  });

void test('(7b): another core member who is not the workspace admin cannot add the exception', async () => {
  const f = await fixture({ alice: 'core', gina: 'core', bob: 'inner', carol: 'inner' });
  assert.equal(await adminOf(f), f.ids.alice);
  const confidential = await channelOf(f, 'bob', 'confidential', ['carol']);
  assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'outer' })).status, 200);
  const add = (who: string) => f.call(who, '/channels/' + confidential + '/members', 'POST', { user_id: f.ids.carol });
  assert.equal((await add('gina')).status, 404, 'a core member who is not the admin');
  assert.equal(await rowOf(f, confidential, 'carol'), undefined);
  assert.equal((await add('alice')).status, 201, 'control: the workspace admin');
});


/** A unit made through the API: its id and its channel. */
async function unitOf(f: Fixture, who: string, level: Level, extra: Record<string, unknown> = {}) {
  const made = await f.call(who, '/org-units', 'POST', { kind: 'department', name: 'S6p-159 ' + randomUUID().slice(0, 8), description: '',
    due_on: null, data_level: level, member_ids: [], agent_ids: [], ...extra });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { id, channel_id: channel } = made.body as { id: string; channel_id: string };
  return { id, channel };
}
const joinUnit = (f: Fixture, who: string, unit: string, person: string, role = 'member') => f.call(who, '/org-units/' + unit + '/members',
  'POST', { member_kind: 'user', member_id: f.ids[person], role });
async function unitRole(f: Fixture, unit: string, who: string) {
  return (await sql<{ role: string }>`select role from org_unit_members where tenant_id = ${f.tenantId} and unit_id = ${unit}
    and member_id = ${f.ids[who]}`.execute(admin)).rows.at(0)?.role;
}

/** The member details as `who` (core) gets them: one person's entry by fixture name. */
async function detailsOf(f: Fixture, who: string) {
  const answer = await f.call(who, '/members/details');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.cache, 'no-store');
  const { items } = memberDetailList.parse(answer.body);
  assert.deepEqual(answer.body, { items }, 'nothing beyond the contract');
  assert.deepEqual(items.map((row) => row.id).sort(), Object.values(f.ids).sort(), 'everyone in this workspace and nobody else');
  return (name: string): MemberDetail => {
    const found = items.find((row) => row.id === f.ids[name]);
    assert.ok(found, name);
    return found;
  };
}

void test('the member details give core each person\'s email and departments, and nothing of it goes to the audit', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', ivy: 'inner', gus: 'guest' });
  const dept = await unitOf(f, 'alice', 'internal', { member_ids: [f.ids.ivy] });
  const project = await unitOf(f, 'alice', 'internal', { kind: 'project', member_ids: [f.ids.ivy] });
  const closed = await unitOf(f, 'alice', 'internal', { member_ids: [f.ids.ivy] });
  await sql`update org_units set archived = true where tenant_id = ${f.tenantId} and id = ${closed.id}`.execute(admin);
  const before = (await f.auditActions()).length;
  for (const who of ['alice', 'bob']) {
    const detail = await detailsOf(f, who);
    assert.deepEqual(detail('ivy').departments.map((unit) => unit.id), [dept.id], 'neither ' + project.id + ' nor ' + closed.id);
    assert.deepEqual(detail('gus').departments, []);
    for (const name of Object.keys(f.ids)) assert.equal(detail(name).email, f.ids[name] + '@example.test');
    assert.deepEqual([detail('alice').is_admin, detail('bob').is_admin], [true, false]);
  }
  assert.equal((await f.auditActions()).length, before);
  const kept = await sql`select 1 from audit_records where tenant_id = ${f.tenantId}
    and metadata::text like ${'%@example.test%'}`.execute(admin);
  assert.equal(kept.rows.length, 0);
});

void test('the member details list a guest\'s channels, only those the reader may see; nobody else\'s', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner', gus: 'guest' });
  const shared = await channelOf(f, 'alice', 'public', ['gus', 'carol']);
  const closed = await channelOf(f, 'alice', 'internal', ['gus']);
  const hidden = await channelOf(f, 'carol', 'public', ['gus']);
  await sql`update channels set archived = true where tenant_id = ${f.tenantId} and id = ${closed}`.execute(admin);
  const dept = await unitOf(f, 'alice', 'internal');
  assert.equal((await joinUnit(f, 'alice', dept.id, 'gus')).status, 201);
  const alices = await detailsOf(f, 'alice');
  assert.deepEqual(alices('gus').channels?.map((channel) => channel.id).sort(), [shared, dept.channel].sort(),
    'neither ' + closed + ' nor ' + hidden);
  for (const name of ['alice', 'bob', 'carol']) assert.equal('channels' in alices(name), false, name);
  // Another core member is in none of them, and as core sees who is in a department anyway.
  assert.deepEqual((await detailsOf(f, 'bob'))('gus').channels?.map((channel) => channel.id), [dept.channel]);
});

for (const tier of ['inner', 'outer', 'guest'] as const) {
  void test('the member details are refused to ' + tier, async () => {
    const f = await fixture({ alice: 'core', me: tier });
    const refused = await f.call('me', '/members/details');
    assert.equal(refused.status, 403);
    assert.doesNotMatch(JSON.stringify(refused.body), /@|departments|channels/);
  });
}

void test('the member list every page reads has no email, departments or channels, for core too', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer', gus: 'guest' });
  await unitOf(f, 'alice', 'internal', { member_ids: [f.ids.ivy] });
  await channelOf(f, 'alice', 'public', ['gus']);
  for (const who of Object.keys(f.ids)) {
    const { body } = await f.call(who, '/members');
    const fields = new Set((body as { items: object[] }).items.flatMap((row) => Object.keys(row)));
    assert.deepEqual([...fields].sort(), who === 'alice' ? ['id', 'image', 'is_admin', 'joined_at', 'name', 'tier']
      : ['id', 'image', 'is_admin', 'name'], who);
  }
});

void test('only the workspace admin brings someone below the level into a department or project, as an exception',
  async () => {
    const f = await fixture({ alice: 'core', gina: 'core', ivy: 'inner', ina: 'inner', otto: 'outer', gus: 'guest' });
    assert.equal(await adminOf(f), f.ids.alice);
    const dept = await unitOf(f, 'alice', 'internal', { lead_user_id: f.ids.ivy });
    const project = await unitOf(f, 'ina', 'confidential', { kind: 'project', lead_user_id: f.ids.ivy });
    // Another core member, the lead and the 督導 are refused, and neither list keeps a row.
    for (const [who, unit, person] of [['gina', dept, 'gus'], ['ivy', project, 'otto'], ['ina', project, 'otto'],
      ['gina', project, 'otto']] as const) {
      const refused = await joinUnit(f, who, unit.id, person);
      assert.equal(refused.status, 403, who + ': ' + JSON.stringify(refused.body));
      assert.match(JSON.stringify(refused.body), /請主要管理員來加/, who + ' is told who can');
      assert.deepEqual([await unitRole(f, unit.id, person), await rowOf(f, unit.channel, person)], [undefined, undefined], who);
    }
    // The same in the list a unit is made with: nothing of the unit stays.
    const name = 'S6p-159 refused ' + randomUUID().slice(0, 8);
    const refused = await f.call('ina', '/org-units', 'POST', { kind: 'project', name, description: '', due_on: null,
      data_level: 'confidential', member_ids: [f.ids.otto], agent_ids: [] });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal((await sql`select 1 from org_units where tenant_id = ${f.tenantId} and name = ${name}
      union all select 1 from channels where tenant_id = ${f.tenantId} and name = ${name}`.execute(admin)).rows.length, 0);
    // Control: a person whose tier reads the level is added by the same core member, a plain row.
    assert.equal((await joinUnit(f, 'gina', dept.id, 'otto')).status, 201);
    assert.deepEqual(await rowOf(f, dept.channel, 'otto'), { role: 'member', exception: false });
    // The admin, both ways: an exception row with its audit record.
    assert.equal((await joinUnit(f, 'alice', dept.id, 'gus')).status, 201);
    assert.deepEqual(await rowOf(f, dept.channel, 'gus'), { role: 'member', exception: true });
    const started = await unitOf(f, 'alice', 'confidential', { kind: 'project', member_ids: [f.ids.otto] });
    assert.deepEqual(await rowOf(f, started.channel, 'otto'), { role: 'member', exception: true });
    assert.deepEqual(await channelRecords(f, 'channel.member_added'), [[dept.channel, 'gus'], [started.channel, 'otto']]
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, person]) => ({ actor_id: f.ids.alice, object_id: id,
        metadata: { conversation_id: id, member_id: f.ids[person], exception: true } })));
    assert.deepEqual([await reads(f, 'gus', [dept.channel]), await reads(f, 'otto', [started.channel])], [[true], [true]]);
    await f.auditActions();
  });

void test('a lowered person leaves the unit channel and stays in the unit; the admin takes them out and back in',
  async () => {
    const f = await fixture({ alice: 'core', gina: 'core', ivy: 'inner', ina: 'inner' });
    const dept = await unitOf(f, 'alice', 'internal', { lead_user_id: f.ids.ina, member_ids: [f.ids.ivy] });
    assert.deepEqual(await reads(f, 'ivy', [dept.channel]), [true]);
    assert.equal((await f.call('alice', tierPath(f.ids.ivy), 'PUT', { tier: 'guest' })).status, 200);
    assert.deepEqual([await rowOf(f, dept.channel, 'ivy'), await unitRole(f, dept.id, 'ivy')], [undefined, 'member']);
    assert.deepEqual(await reads(f, 'ivy', [dept.channel]), [false]);
    // The notice names the way back that works for a unit; the channel page's exception add does not.
    assert.deepEqual(await notices(f, ['ina', 'ivy'], '請主要管理員在這個部門或專案裡把人移除，再重新加入'), [1, 0]);
    assert.deepEqual(await notices(f, ['ina'], '例外加入'), [0]);
    // Straight through the channel: refused for the admin too, in the API and by the database function alone. ivy is still
    // in the unit, so 081's channel_members_unit_guard would let this row in.
    assert.equal((await f.call('alice', '/channels/' + dept.channel + '/members', 'POST', { user_id: f.ids.ivy })).status, 404);
    const direct = await withSession(db, { tenantId: f.tenantId, userId: f.ids.alice }, async (tx) =>
      (await sql`select * from br_admin_add_channel_exception(${dept.channel}, ${f.ids.ivy})`.execute(tx)).rows.length);
    assert.equal(direct, 0);
    assert.equal(await rowOf(f, dept.channel, 'ivy'), undefined);
    const out = (who: string) => f.call(who, '/org-units/' + dept.id + '/members/user/' + f.ids.ivy, 'DELETE');
    assert.equal((await out('alice')).status, 204);
    assert.equal((await joinUnit(f, 'gina', dept.id, 'ivy')).status, 403, 'another core member does not bring them back');
    // The exception brings them back as a member only: as the lead it is refused, and neither the unit nor its channel lists them.
    assert.equal((await joinUnit(f, 'alice', dept.id, 'ivy', 'lead')).status, 409);
    assert.deepEqual([await unitRole(f, dept.id, 'ivy'), await rowOf(f, dept.channel, 'ivy')], [undefined, undefined]);
    assert.equal((await joinUnit(f, 'alice', dept.id, 'ivy')).status, 201);
    assert.deepEqual(await rowOf(f, dept.channel, 'ivy'), { role: 'member', exception: true });
    assert.deepEqual(await reads(f, 'ivy', [dept.channel]), [true]);
    await f.auditActions();
  });

void test('(10): the database alone: no exception row from another core member, no unit channel read by its creator outside the unit',
  async () => {
    const f = await fixture({ alice: 'core', gina: 'core', ivy: 'inner', gus: 'guest' });
    const dept = await unitOf(f, 'gina', 'internal', { lead_user_id: f.ids.ivy });
    // gus in the unit without a channel row, so only member_add_level is left to refuse the row.
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${f.tenantId}, ${dept.id}, 'user', ${f.ids.gus}, 'member', ${f.ids.gina})`.execute(admin);
    const insertAs = (who: string, exception: boolean) => withSession(db, { tenantId: f.tenantId, userId: f.ids[who] },
      (tx) => sql`insert into channel_members (tenant_id, channel_id, user_id, role, exception)
        values (${f.tenantId}, ${dept.channel}, ${f.ids.gus}, 'member', ${exception})`.execute(tx));
    const refused = (error: unknown) => (error as { code?: string }).code === '42501';
    await assert.rejects(insertAs('gina', true), refused);
    await assert.rejects(insertAs('gina', false), refused);
    assert.equal(await rowOf(f, dept.channel, 'gus'), undefined);
    await insertAs('alice', true);
    assert.deepEqual(await rowOf(f, dept.channel, 'gus'), { role: 'member', exception: true }, 'control: the workspace admin');
    // gina made the channel, reads its level, and is not in the unit.
    assert.deepEqual([await unitRole(f, dept.id, 'gina'), await readsMessages(f, 'gina', dept.channel)], [undefined, false]);
    assert.equal(await readsMessages(f, 'ivy', dept.channel), true, 'control: the lead is in the unit');
  });


const sweepPath = workspaceApiPaths.aboveTierRows.replace(/^\/api/, '');
const resolvePath = workspaceApiPaths.aboveTierResolve.replace(/^\/api/, '');
const resolveRow = (f: Fixture, who: string, channel: string, person: string, action: 'remove' | 'keep') =>
  f.call(who, resolvePath, 'POST', { channel_id: channel, member_id: f.ids[person], action });
/** A plain row of `person` in `channel`, written by the table owner as rows from before 117 were. */
async function oldRow(f: Fixture, channel: string, person: string, exception = false) {
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role, exception)
    values (${f.tenantId}, ${channel}, ${f.ids[person]}, 'member', ${exception})`.execute(admin);
}
/** Puts `person` in a unit and its channel straight, as rows from before 117. */
async function oldUnitRow(f: Fixture, unit: { id: string; channel: string }, person: string) {
  await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
    values (${f.tenantId}, ${unit.id}, 'user', ${f.ids[person]}, 'member', ${f.ids.alice})`.execute(admin);
  await oldRow(f, unit.channel, person);
}
async function ownersOf(f: Fixture, channel: string) {
  return (await sql<{ user_id: string }>`select user_id from channel_members where tenant_id = ${f.tenantId}
    and channel_id = ${channel} and role = 'owner' order by user_id`.execute(admin)).rows.map((row) => row.user_id);
}
async function sweepRecords(f: Fixture) {
  return (await sql<{ action: string; object_id: string; metadata: unknown }>`select action, object_id, metadata
    from audit_records where tenant_id = ${f.tenantId} and metadata->>'reason' = 'tier_sweep'
    order by action, object_id`.execute(admin)).rows;
}

void test('the workspace admin lists who is still above their tier, the name only of a channel the admin reads; others 403, '
  + 'another company sees none', async () => {
  const f = await fixture({ alice: 'core', gina: 'core', carol: 'inner', ivy: 'inner', bob: 'outer', otto: 'outer', gus: 'guest' });
  assert.equal(await adminOf(f), f.ids.alice);
  const theirs = await channelOf(f, 'carol', 'confidential', ['bob']);
  const mine = await channelOf(f, 'alice', 'confidential', ['bob']);
  const fits = await channelOf(f, 'carol', 'internal', ['bob']);
  await oldRow(f, theirs, 'otto', true);
  const dept = await unitOf(f, 'alice', 'internal', { lead_user_id: f.ids.ivy });
  await oldUnitRow(f, dept, 'gus');
  const listed = await f.call('alice', sweepPath);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const person = (name: string, extra: object = {}) => ({ id: f.ids[name], name, ...extra });
  const deptName = await readsMessages(f, 'alice', dept.channel) ? (await sql<{ name: string }>`select name from channels
    where tenant_id = ${f.tenantId} and id = ${dept.channel}`.execute(admin)).rows[0].name : null;
  const deptOwners = await ownersOf(f, dept.channel);
  assert.deepEqual(aboveTierRowList.parse(listed.body).items, [
    { channel_id: theirs, channel_name: null, in_unit: false, data_level: 'confidential',
      member: person('bob', { tier: 'outer', role: 'member' }), owners: [person('carol')] },
    { channel_id: mine, channel_name: 'S6p-159 confidential', in_unit: false, data_level: 'confidential',
      member: person('bob', { tier: 'outer', role: 'member' }), owners: [person('alice')] },
    { channel_id: dept.channel, channel_name: deptName, in_unit: true, data_level: 'internal',
      member: person('gus', { tier: 'guest', role: 'member' }),
      owners: deptOwners.map((id) => ({ id, name: Object.keys(f.ids).find((name) => f.ids[name] === id) })) },
  ].sort((a, b) => (a.channel_id < b.channel_id ? -1 : 1)));
  assert.ok(!JSON.stringify(listed.body).includes(fits), 'a row whose tier reads the channel is not listed');
  // Anyone but the workspace admin: 403, another core member and a channel owner too.
  for (const who of ['gina', 'carol']) assert.equal((await f.call(who, sweepPath)).status, 403, who);
  // Another company's admin sees none of ours, and cannot decide one.
  const other = await fixture({ alice: 'core' });
  const theirsSeen = await other.call('alice', sweepPath);
  assert.deepEqual([theirsSeen.status, theirsSeen.body], [200, { items: [] }]);
  const cross = await other.call('alice', resolvePath, 'POST', { channel_id: theirs, member_id: f.ids.bob, action: 'remove' });
  assert.equal(cross.status, 404, JSON.stringify(cross.body));
  assert.deepEqual(await rowOf(f, theirs, 'bob'), { role: 'member', exception: false });
});

void test('remove and keep, each audited with reason tier_sweep; the owners, else the admin, told; an exception row is not '
  + 'decided again', async () => {
  const f = await fixture({ alice: 'core', carol: 'inner', ivy: 'inner', bob: 'outer', gus: 'guest' });
  const theirs = await channelOf(f, 'carol', 'confidential', ['bob']);
  const solo = await channelOf(f, 'bob', 'confidential');
  await sql`update channels set name = 'only owner' where tenant_id = ${f.tenantId} and id = ${solo}`.execute(admin);
  const kept = await channelOf(f, 'carol', 'internal', ['gus']);
  const dept = await unitOf(f, 'alice', 'internal', { lead_user_id: f.ids.ivy });
  await oldUnitRow(f, dept, 'gus');
  const project = await unitOf(f, 'alice', 'internal', { kind: 'project', lead_user_id: f.ids.ivy });
  await oldUnitRow(f, project, 'gus');
  // Taken out: the row goes, the person stops reading; the other owner hears it with the name.
  const removed = await resolveRow(f, 'alice', theirs, 'bob', 'remove');
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(aboveTierRow.parse(removed.body).member.id, f.ids.bob);
  assert.deepEqual([await rowOf(f, theirs, 'bob'), await reads(f, 'bob', [theirs])], [undefined, [false]]);
  assert.deepEqual(await notices(f, ['carol', 'bob'], '主要管理員清查後已讓這位成員退出頻道「S6p-159 confidential」'), [1, 0]);
  assert.equal((await resolveRow(f, 'alice', theirs, 'bob', 'remove')).status, 404, 'gone: nothing to decide');
  // Its only owner taken out: the workspace admin hears it, without the name of a channel the admin does not read.
  assert.deepEqual(await readsMessages(f, 'alice', solo), false);
  assert.equal((await resolveRow(f, 'alice', solo, 'bob', 'remove')).status, 200);
  assert.deepEqual(await notices(f, ['alice'], '一個你沒加入的頻道'), [1]);
  assert.deepEqual(await notices(f, ['alice'], 'only owner'), [0]);
  // Kept: an exception row, no longer listed, and not decided again either way.
  const keep = await resolveRow(f, 'alice', kept, 'gus', 'keep');
  assert.equal(keep.status, 200, JSON.stringify(keep.body));
  assert.deepEqual(await rowOf(f, kept, 'gus'), { role: 'member', exception: true });
  assert.deepEqual(await reads(f, 'gus', [kept]), [true]);
  for (const action of ['keep', 'remove'] as const) {
    assert.equal((await resolveRow(f, 'alice', kept, 'gus', action)).status, 404, action + ' on an exception row');
  }
  assert.deepEqual(await rowOf(f, kept, 'gus'), { role: 'member', exception: true });
  // A unit's channel, both ways: out of the channel, still in the unit; or kept as an exception.
  assert.equal((await resolveRow(f, 'alice', dept.channel, 'gus', 'remove')).status, 200);
  assert.deepEqual([await rowOf(f, dept.channel, 'gus'), await unitRole(f, dept.id, 'gus')], [undefined, 'member']);
  assert.equal((await resolveRow(f, 'alice', project.channel, 'gus', 'keep')).status, 200);
  assert.deepEqual(await rowOf(f, project.channel, 'gus'), { role: 'member', exception: true });
  const listed = await f.call('alice', sweepPath);
  assert.deepEqual([listed.status, listed.body], [200, { items: [] }]);
  assert.deepEqual(await sweepRecords(f), [
    ...[[dept.channel, 'gus'], [solo, 'bob'], [theirs, 'bob']].map(([id, who]) => ({ action: 'channel.member_removed', object_id: id,
      metadata: { conversation_id: id, member_id: f.ids[who], reason: 'tier_sweep' } })),
    ...[[kept, 'gus'], [project.channel, 'gus']].map(([id, who]) => ({ action: 'channel.member_added', object_id: id,
      metadata: { conversation_id: id, member_id: f.ids[who], exception: true, reason: 'tier_sweep' } })),
  ].sort((a, b) => (a.action === b.action ? (a.object_id < b.object_id ? -1 : 1) : a.action < b.action ? -1 : 1)));
  await f.auditActions();
});

void test('a row is checked again when decided: a member raised since, or a caller who is not the admin, changes nothing',
  async () => {
    const f = await fixture({ alice: 'core', gina: 'core', bob: 'outer' });
    const mine = await channelOf(f, 'alice', 'confidential', ['bob']);
    const secret = await channelOf(f, 'alice', 'secret', ['bob']);
    const before = aboveTierRowList.parse((await f.call('alice', sweepPath)).body).items;
    assert.equal(before.filter((row) => row.member.id === f.ids.bob).length, 2);
    assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'inner' })).status, 200);
    const late = await resolveRow(f, 'alice', mine, 'bob', 'remove');
    assert.equal(late.status, 404, JSON.stringify(late.body));
    assert.deepEqual(await rowOf(f, mine, 'bob'), { role: 'member', exception: false });
    assert.equal((await resolveRow(f, 'gina', secret, 'bob', 'remove')).status, 403, 'another core member');
    assert.deepEqual(await rowOf(f, secret, 'bob'), { role: 'member', exception: false });
    assert.equal((await resolveRow(f, 'alice', secret, 'bob', 'remove')).status, 200, 'control: still above inner');
    assert.deepEqual(await sweepRecords(f), [{ action: 'channel.member_removed', object_id: secret,
      metadata: { conversation_id: secret, member_id: f.ids.bob, reason: 'tier_sweep' } }]);
  });

void test('the database alone: another core member lists and decides nothing', async () => {
  const f = await fixture({ alice: 'core', gina: 'core', bob: 'outer' });
  const theirs = await channelOf(f, 'gina', 'confidential', ['bob']);
  const asUserDo = (who: string, query: ReturnType<typeof sql>) => withSession(db, { tenantId: f.tenantId, userId: f.ids[who] },
    async (tx) => (await query.execute(tx)).rows.length);
  const list = sql`select * from br_admin_channel_rows_above_tier()`;
  const decide = sql`select * from br_admin_resolve_channel_row(${theirs}, ${f.ids.bob}, false)`;
  assert.deepEqual([await asUserDo('gina', list), await asUserDo('gina', decide)], [0, 0]);
  assert.deepEqual(await rowOf(f, theirs, 'bob'), { role: 'member', exception: false });
  assert.equal(await asUserDo('alice', list), 1, 'control: the workspace admin');
});

void test('the inviter check answers only the invitee, verified, in the company of the invitation', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const other = await fixture({ alice: 'core' });
  const inv = await invitationFrom(f, 'bob', 'outer');
  const stranger = 'usr_s6p157_x_' + randomUUID().slice(0, 8);
  await sql`insert into "user" (id, name, email, "emailVerified") values (${stranger}, 'S6p-157', ${stranger + '@example.test'},
    true)`.execute(admin);
  const ask = (tenantId: string, userId: string) => withSession(db, { tenantId, userId }, async (tx) =>
    (await sql<{ ok: boolean }>`select br_invitation_inviter_may_invite(${inv.id}) as ok`.execute(tx)).rows[0].ok);
  assert.equal(await ask(f.tenantId, inv.invitee), true, 'the invitee');
  assert.equal(await ask(f.tenantId, stranger), false, 'someone else, verified');
  assert.equal(await ask(other.tenantId, inv.invitee), false, 'another company\'s session');
  await sql`update "user" set "emailVerified" = false where id = ${inv.invitee}`.execute(admin);
  assert.equal(await ask(f.tenantId, inv.invitee), false, 'unverified');
});


void test('the first sweep cancels and audits every pending invitation its inviter lost the right to, once', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'core', dan: 'inner', erin: 'inner' });
  const lowered = [await invitationFrom(f, 'bob', 'outer'), await invitationFrom(f, 'bob', 'guest')];
  const fromCarol = await invitationFrom(f, 'carol', 'inner');
  const fromDan = await invitationFrom(f, 'dan', 'outer');
  const kept = [await invitationFrom(f, 'carol', 'outer'), await invitationFrom(f, 'erin', 'guest'), await invitationFrom(f, 'alice', 'core')];
  assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'outer' })).status, 200);
  assert.equal((await f.call('alice', tierPath(f.ids.carol), 'PUT', { tier: 'inner' })).status, 200);
  assert.equal((await f.call('alice', member(f.ids.dan), 'DELETE')).status, 204);
  // As before 116: those four are still pending, though their inviters were lowered or are gone.
  const dead = [...lowered, fromCarol, fromDan];
  for (const inv of dead) await reopen(inv);
  const before = await cancelRecords(f);
  const pending = async () => (await sql<{ id: string }>`select id from "invitation" where "organizationId" = ${f.tenantId}
    and status = 'pending'`.execute(admin)).rows.map((row) => row.id).sort();
  assert.equal((await pending()).length, 7);
  await tierChanges.sweep();
  assert.deepEqual(await pending(), kept.map((inv) => inv.id).sort());
  assert.deepEqual(await Promise.all(dead.map(invitationStatus)), dead.map(() => 'canceled'));
  // One record each, by no one, with the reason.
  const written = (await cancelRecords(f)).filter((row) => row.reason === 'inviter_lost_right');
  assert.deepEqual(written, dead.map((inv) => ({ actor_id: null, object_id: inv.id, reason: 'inviter_lost_right' }))
    .sort((x, y) => x.object_id.localeCompare(y.object_id)));
  assert.equal((await cancelRecords(f)).length, before.length + dead.length);
  await tierChanges.sweep();
  assert.equal((await cancelRecords(f)).length, before.length + dead.length, 'a second sweep finds nothing');
  for (const inv of kept.slice(0, 2)) await acceptInDb(f, inv);
  await f.auditActions();
});

void test('the cleanup reaches only the company of the session, and a core one carries the reason too', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const other = await fixture({ alice: 'core', carol: 'core' });
  const inv = await invitationFrom(f, 'bob', 'outer');
  assert.equal((await f.call('alice', tierPath(f.ids.bob), 'PUT', { tier: 'outer' })).status, 200);
  await reopen(inv);
  const cancelAs = async (tenantId: string) => (await withSystemTenant(db, tenantId, (tx) =>
    sql<{ id: string }>`select br_cancel_stale_invitations() as id`.execute(tx))).rows.map((row) => row.id);
  assert.deepEqual(await cancelAs(other.tenantId), []);
  assert.equal(await invitationStatus(inv), 'pending', 'another company\'s session changes nothing here');
  assert.deepEqual(await cancelAs(f.tenantId), [inv.id]);
  const core = await invitationFrom(other, 'carol', 'core');
  await tierChanges.sweep();
  assert.deepEqual(await cancelRecords(other), [{ actor_id: null, object_id: core.id, reason: 'inviter_lost_right' }]);
});

void test('one invitation from someone who left is enough for the sweep to find the company', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner' });
  const inv = await invitationFrom(f, 'dan', 'outer');
  assert.equal((await leaveAs(f, 'dan')).status, 204);
  await reopen(inv);
  await tierChanges.sweep();
  assert.equal(await invitationStatus(inv), 'canceled');
  assert.ok((await cancelRecords(f)).some((row) => row.object_id === inv.id && row.reason === 'inviter_lost_right'));
});
