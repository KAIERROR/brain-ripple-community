import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { memoryAuthz, withTimeout } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import { openDb, withSession } from '../src/db.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';

// The database's own reading of who may approve a high-risk action of an agent (migration 207), next to the
// permission service's: the same people, for every way the rule says no.
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
const openFgaUrl = process.env.OPENFGA_TEST_URL;
const fga = openFgaUrl ? openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions }) : memoryAuthz();
const sync = new TestAuthzSync(db, withTimeout(fga, openFgaUrl ? 2500 : 1000), () => undefined,
  { retry: { off: 'the test pushes every object itself, once, in a fixed order' } });

const s = randomUUID().slice(0, 8);
const tenantId = 'tnt_apc_' + s;
const otherTenant = 'tnt_apc_other_' + s;
const person = (name: string) => 'usr_apc_' + name + '_' + s;
// boss: core. ann: inner. ben: inner, left out of the open Agent by name. cat: inner, left out through a group.
// dan: outer. gil: guest. kim: inner, not in the scoped Agent's channel.
const people = {
  boss: person('boss'), ann: person('ann'), ben: person('ben'), cat: person('cat'), dan: person('dan'), gil: person('gil'),
  kim: person('kim'),
};
type Who = keyof typeof people;
const everyone = Object.keys(people) as Who[];
const tiers: Record<Who, string> = { boss: 'core', ann: 'inner', ben: 'inner', cat: 'inner', dan: 'outer', gil: 'guest', kim: 'inner' };
const room = 'chn_apc_room_' + s;
const scopeRoom = 'chn_apc_scope_' + s;
const group = 'grp_apc_' + s;
// Company Agents: position outer; position core; no position; position inner, only for the members of scopeRoom.
const agents = {
  open: 'agt_apc_open_' + s, high: 'agt_apc_high_' + s, none: 'agt_apc_none_' + s, scoped: 'agt_apc_scoped_' + s,
  annPersonal: 'agt_apc_annp_' + s, danPersonal: 'agt_apc_danp_' + s, elsewhere: 'agt_apc_elsewhere_' + s,
};
let annStaff = '';

const asks = (tenant: string, who: string, agent: string) => withSession(db, { tenantId: tenant, userId: who }, async (tx) =>
  (await sql<{ yes: boolean | null }>`select br_agent_may_approve(${agent}) as yes`.execute(tx)).rows[0]?.yes);
const may = (who: Who, agent: string) => asks(tenantId, people[who], agent);
const approverMay = (tenant: string, who: string, card: string) => withSession(db, { tenantId: tenant, userId: who }, async (tx) =>
  (await sql<{ yes: boolean | null }>`select br_approval_approver_may(${card}) as yes`.execute(tx)).rows[0]?.yes);

const model = JSON.stringify({ engine: 'claude', model: '' });
const scope = JSON.stringify({ space_ids: [], channel_ids: [], tools: [] });
const capability = JSON.stringify({ summary: '假資料', skills: [], examples: [] });
const agent = (tenant: string, id: string, kind: 'team' | 'personal', owner: string, home: string | null,
  position: string | null = null, channelScope: string | null = null) => sql`insert into agents
    (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability, home_channel_id, position_tier,
      channel_scope_id)
  values (${id}, ${tenant}, ${kind}, ${id}, ${owner}, '假資料。', 'bridge', ${model}::jsonb, ${scope}::jsonb, ${capability}::jsonb,
    ${home}, ${position}, ${channelScope})`.execute(admin);

before(async () => {
  for (const tenant of [tenantId, otherTenant]) {
    await sql`insert into tenants (id, name) values (${tenant}, 'FAKE approve check')`.execute(admin);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'FAKE approve check', ${tenant}, now())`
      .execute(admin);
  }
  for (const who of everyone) {
    const id = people[who];
    await admin.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    await admin.insertInto('member').values({
      id: randomUUID(), organizationId: tenantId, userId: id, role: who === 'boss' ? 'admin' : 'member', createdAt: new Date(),
    }).execute();
    await sql`update member_tiers set tier = ${tiers[who]} where tenant_id = ${tenantId} and user_id = ${id}`.execute(admin);
  }
  // Boss is core in another company too.
  await admin.insertInto('member').values({
    id: randomUUID(), organizationId: otherTenant, userId: people.boss, role: 'admin', createdAt: new Date(),
  }).execute();
  await sql`update member_tiers set tier = 'core' where tenant_id = ${otherTenant} and user_id = ${people.boss}`.execute(admin);
  const channel = async (tenant: string, id: string, members: string[]) => {
    await sql`insert into channels (id, tenant_id, name, visibility, created_by) values (${id}, ${tenant}, ${id}, 'private',
      ${people.boss})`.execute(admin);
    for (const [index, member] of members.entries()) {
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenant}, ${id}, ${member}, ${index === 0 ? 'owner' : 'member'})`.execute(admin);
    }
  };
  await channel(tenantId, room, everyone.map((who) => people[who]));
  await channel(tenantId, scopeRoom, [people.boss, people.ann, people.dan]);
  await channel(otherTenant, 'chn_apc_other_' + s, [people.boss]);
  await sql`insert into groups (id, tenant_id, name, created_by) values (${group}, ${tenantId}, ${group}, ${people.boss})`.execute(admin);
  await sql`insert into group_members (tenant_id, group_id, user_id) values (${tenantId}, ${group}, ${people.cat})`.execute(admin);
  await agent(tenantId, agents.open, 'team', people.boss, room, 'outer');
  await agent(tenantId, agents.high, 'team', people.boss, room, 'core');
  await agent(tenantId, agents.none, 'team', people.boss, room);
  await agent(tenantId, agents.scoped, 'team', people.boss, room, 'inner', scopeRoom);
  await agent(tenantId, agents.annPersonal, 'personal', people.ann, null);
  await agent(tenantId, agents.danPersonal, 'personal', people.dan, null);
  await agent(otherTenant, agents.elsewhere, 'team', people.boss, 'chn_apc_other_' + s, 'outer');
  for (const [subject, subjectId] of [['user', people.ben], ['group', group]] as const) {
    await sql`insert into agent_exclusions (tenant_id, agent_id, subject, subject_id)
      values (${tenantId}, ${agents.open}, ${subject}, ${subjectId})`.execute(admin);
  }
  await withSession(db, { tenantId, userId: people.ann }, (tx) => sql`select br_create_staff(${tenantId}, ${people.ann})`.execute(tx));
  annStaff = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and kind = 'staff'
    and owner_id = ${people.ann}`.execute(admin)).rows[0]?.id ?? '';
  assert.ok(annStaff, 'Ann has a 幕僚');
  // The permission service gets the same company, in the order a check needs it.
  const objects: AuthzObject[] = [{ type: 'tenant', id: tenantId }, { type: 'group', id: group }, { type: 'channel', id: room },
    { type: 'channel', id: scopeRoom }, ...[agents.open, agents.high, agents.none, agents.scoped]
      .map((id) => ({ type: 'agent' as const, id }))];
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  for (const object of objects) assert.equal(await sync.flush(tenantId, [object]), true, object.type + ' ' + object.id);
});

after(async () => {
  await sync.stop();
  await db.destroy();
  await admin.destroy();
});

const expected: Record<'open' | 'high' | 'none' | 'scoped', Who[]> = {
  open: ['boss', 'ann', 'kim'],
  high: ['boss'],
  none: [],
  scoped: ['boss', 'ann'],
};

void test('a company Agent: inner or higher, at least its position, in its channel when it has one, and not left out', async () => {
  for (const [name, yes] of Object.entries(expected) as [keyof typeof expected, Who[]][]) {
    const answers: Who[] = [];
    for (const who of everyone) if (await may(who, agents[name]) === true) answers.push(who);
    assert.deepEqual(answers, yes, name);
  }
});

void test('the database and the permission service name the same people for every company Agent', async () => {
  for (const name of Object.keys(expected) as (keyof typeof expected)[]) {
    for (const who of everyone) {
      const service = await fga.useLevel(tenantId, people[who], agents[name]) === 'approve'
        && await fga.checkTenant(tenantId, people[who], 'approve_high_risk');
      assert.equal(await may(who, agents[name]), service, name + ' ' + who);
    }
  }
});

void test('a personal Agent or a 幕僚: only its owner, inner or higher', async () => {
  assert.equal(await may('ann', agents.annPersonal), true);
  assert.equal(await may('ann', annStaff), true);
  for (const who of ['boss', 'kim', 'dan'] as const) {
    assert.equal(await may(who, agents.annPersonal), false, who);
    assert.equal(await may(who, annStaff), false, who);
  }
  assert.equal(await may('dan', agents.danPersonal), false, 'an outer owner');
});

void test('an Agent of another company, or none, is a no', async () => {
  assert.equal(await asks(otherTenant, people.boss, agents.elsewhere), true, 'in its own company');
  assert.equal(await may('boss', agents.elsewhere), false, 'asked from the other company');
  assert.equal(await may('boss', 'agt_apc_missing_' + s), false);
});

/** An approved card of `asker`'s for the open Agent, decided by `approver` (null: still waiting). */
async function card(tenant: string, agentId: string, asker: string, approver: string | null) {
  const handoff = 'hnd_apc_' + randomUUID();
  const task = 'tsk_apc_' + randomUUID();
  const id = 'apr_apc_' + randomUUID();
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoff}, ${tenant}, ${asker}, ${agentId}, 1, '{}'::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id, origin)
    values (${task}, ${tenant}, ${handoff}, ${agentId}, ${asker}, 'running', 'bridge', 'public', ${'req_' + randomUUID()}, 'person')`
    .execute(admin);
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, decided_by, decided_at)
    values (${id}, ${tenant}, ${task}, ${agentId}, ${asker}, 'fixture.action', '假資料', ${approver ? 'approved' : 'pending'},
      ${approver}, ${approver ? sql`now()` : null})`.execute(admin);
  return id;
}

void test('whoever approved a card: asked only about the caller\'s own cards, in the caller\'s company', async () => {
  const byBoss = await card(tenantId, agents.open, people.ann, people.boss);
  assert.equal(await approverMay(tenantId, people.ann, byBoss), true);
  assert.equal(await approverMay(tenantId, people.ann, await card(tenantId, agents.open, people.ann, people.ben)), false, 'left out');
  assert.equal(await approverMay(tenantId, people.ann, await card(tenantId, agents.open, people.ann, people.dan)), false, 'outer');
  assert.equal(await approverMay(tenantId, people.ann, await card(tenantId, agents.open, people.ann, null)), false, 'not decided');
  assert.equal(await approverMay(tenantId, people.boss, byBoss), false, 'someone else\'s card');
  assert.equal(await approverMay(tenantId, people.ann, 'apr_apc_missing_' + s), false);
  const bossOwn = await card(tenantId, agents.open, people.boss, people.boss);
  assert.equal(await approverMay(tenantId, people.boss, bossOwn), true);
  assert.equal(await approverMay(otherTenant, people.boss, bossOwn), false, 'asked from the other company');
});

void test('the rule is run by no role; the two questions only by the app role, never by PUBLIC', async () => {
  const roles = ['brain_ripple_app', 'brain_ripple_knowledge', 'brain_ripple_sync'];
  const { rows } = await sql<{ name: string; definer: boolean; pinned: boolean; roles: string[]; public: boolean }>`select
      p.oid::regprocedure::text as name, p.prosecdef as definer,
      coalesce('search_path=pg_catalog, public, pg_temp' = any(p.proconfig), false) as pinned,
      array(select r from unnest(${sql.val(roles)}::text[]) r where has_function_privilege(r, p.oid, 'execute') order by r) as roles,
      exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public
    from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname in ('br_agent_approver_ok', 'br_agent_may_approve', 'br_approval_approver_may')
    order by p.oid::regprocedure::text collate "C"`.execute(admin);
  const app = { definer: true, pinned: true, roles: ['brain_ripple_app'], public: false };
  assert.deepEqual(rows, [
    { name: 'br_agent_approver_ok(text,text,text)', definer: false, pinned: true, roles: [], public: false },
    { name: 'br_agent_may_approve(text)', ...app },
    { name: 'br_approval_approver_may(text)', ...app },
  ]);
});
