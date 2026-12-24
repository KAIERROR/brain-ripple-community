import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { channelList, channelRecord } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { orgUnitDetail, orgUnitList, orgUnitNameOnly } from '@brain-ripple/contracts/org-units';
import { createApp } from '../src/app.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession } from '../src/db.ts';
import { sharesUnit } from '../src/org-unit-routes.ts';
import { TestAuthzSync } from './fga-test.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz, saveSpace } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : previewingMemoryAuthz(),
  () => undefined);
const tenantOf = new Map<string, string>();
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, sourceEmailHmacKey: fakeSourceEmailKey, bridgeTokenPepper: 'test-pepper-' + randomUUID() });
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

/** A workspace of fake people, one per name; the first person given as core is the workspace admin. */
async function fixture(tiers: Record<string, Tier>) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b101_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s5b101_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-01 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-01 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  async function call(who: string, path: string, body?: object, method = body ? 'POST' : 'GET') {
    const response = await fetch('http://' + base + '/api' + path, {
      method, headers: { cookie: ids[who] ?? '', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
  }
  /** Create a unit as `who`; defaults give a plain department with the creator as lead. */
  const make = async (who: string, extra: Record<string, unknown> = {}) => call(who, '/org-units', {
    kind: 'department', name: '部門-' + randomUUID().slice(0, 8), description: '', due_on: null, data_level: 'internal',
    member_ids: [], agent_ids: [], ...extra,
  });
  const made = async (who: string, extra: Record<string, unknown> = {}) => {
    const created = await make(who, extra);
    assert.equal(created.status, 201, created.text);
    return orgUnitDetail.parse(created.json);
  };
  const audits = async (action: string) => (await sql<{ metadata: Record<string, unknown> | null; object_id: string | null }>`
    select metadata, object_id from audit_records where tenant_id = ${tenantId} and action = ${action} order by seq`.execute(admin)).rows;
  const unitMembers = async (unit: string) => (await sql<{ member_id: string; role: string; member_kind: string }>`
    select member_id, role, member_kind from org_unit_members where tenant_id = ${tenantId} and unit_id = ${unit}
    order by member_kind, member_id`.execute(admin)).rows;
  const channelMembers = async (channel: string) => (await sql<{ user_id: string; role: string }>`
    select user_id, role from channel_members where tenant_id = ${tenantId} and channel_id = ${channel} order by user_id`.execute(admin)).rows;
  const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
  const who = (id: string) => names.get(id) ?? id;
  const teamAgent = async (creator: string) => {
    const home = await call(creator, '/channels', { name: '頻道-' + randomUUID().slice(0, 8), visibility: 'private', member_ids: [] });
    const created = await call(creator, '/agents', {
      kind: 'team', name: '公司助理-' + randomUUID().slice(0, 8), system_prompt: '你是測試 Agent。', runtime: 'bridge',
      model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: channelRecord.parse(home.json).id, position: 'outer',
    });
    assert.equal(created.status, 201, created.text);
    return agentDetail.parse(created.json).id;
  };
  const session = (name: string) => ({ tenantId, userId: ids[name] });
  /** Run `work` straight on the database as the app role signed in as `name`: no API in between. */
  const asApp = async <T>(name: string, work: Parameters<typeof withSession<T>>[2]) => {
    // A refused statement leaves its transaction aborted: that is the point, so the commit that follows is allowed to say so.
    let result: { value: T } | undefined;
    try {
      await withSession(db, session(name), async (tx) => { result = { value: await work(tx) }; });
    } catch (error) {
      if (!result || !(error instanceof Error && error.message.includes('rolled back'))) throw error;
    }
    if (!result) throw new Error('no result');
    return result.value;
  };
  return { tenantId, ids, call, make, made, audits, unitMembers, channelMembers, who, teamAgent, session, asApp };
}

/** The Postgres error code of a refused database call (42501 no right, 23514 check, 23505 unique), or 'ok'. */
async function dbCode(work: () => Promise<unknown>) {
  try {
    await work();
    return 'ok';
  } catch (error) {
    return error instanceof Object && 'code' in error ? String(error.code) : String(error);
  }
}

const errorCode = (response: { json: unknown }) => (response.json as { error?: { code?: string } } | null)?.error?.code;

void test('(1) core makes a department: its private channel, the creator as lead, an audit record with no name', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carl: 'outer' });
  const unit = await f.made('alice', { name: '工程部', member_ids: [f.ids.bob, f.ids.carl] });
  assert.equal(unit.kind, 'department');
  assert.equal(unit.data_level, 'internal');
  assert.equal(unit.created_by, f.ids.alice);
  assert.equal(unit.my_role, 'lead');
  assert.equal(unit.member_count, 3);
  assert.deepEqual((await f.unitMembers(unit.id)).map((row) => [f.who(row.member_id), row.role]), [['alice', 'lead'], ['bob', 'member'], ['carl', 'member']]);
  const channel = channelRecord.parse((await f.call('alice', '/channels/' + String(unit.channel_id))).json);
  assert.deepEqual([channel.name, channel.visibility, channel.unit], ['工程部', 'private', { id: unit.id, kind: 'department' }]);
  assert.deepEqual((await f.channelMembers(unit.channel_id ?? '')).map((row) => [f.who(row.user_id), row.role]),
    [['alice', 'owner'], ['bob', 'member'], ['carl', 'member']]);
  const [created] = await f.audits('org_unit.created');
  assert.equal(created.object_id, unit.id);
  assert.equal(JSON.stringify(created.metadata).includes('工程部'), false, 'the name is not in the audit log');
});

void test('(2) who may create: core makes both kinds, inner makes projects only, outer and guest nothing', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', otto: 'outer', gus: 'guest' });
  assert.equal((await f.make('ina')).status, 403, 'inner: no department');
  assert.equal((await f.make('otto', { kind: 'project' })).status, 403);
  assert.equal((await f.make('gus', { kind: 'project' })).status, 403);
  const project = await f.made('ina', { kind: 'project', due_on: '2027-03-31', name: '新專案' });
  assert.equal(project.kind, 'project');
  assert.equal(project.due_on, '2027-03-31');
  assert.equal(project.my_role, 'lead', 'the creator is the lead unless they name someone else');
  assert.equal((await f.make('alice', { kind: 'department', due_on: '2027-03-31' })).status, 400, 'a department has no due date');
  assert.equal((await f.make('ina', { kind: 'project', agent_ids: [await f.teamAgent('alice')] })).status, 403, 'only core adds an agent');
});

void test('(3) a department name is unique in the company, a project name is not; the refusal names nobody', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner' });
  await f.made('alice', { name: 'Sales' });
  const clash = await f.make('alice', { name: 'sales' });
  assert.equal(clash.status, 409);
  assert.equal(errorCode(clash), 'NAME_TAKEN');
  await f.made('ina', { kind: 'project', name: '機密案' });
  const same = await f.make('ivy', { kind: 'project', name: '機密案' });
  assert.equal(same.status, 201, 'ivy cannot see ina\'s project, so a clash would tell them it exists');
  const privateClash = await f.make('ina', { kind: 'project', name: '機密案' });
  assert.equal(privateClash.status, 409, 'your own channel names do clash');
  assert.equal(privateClash.text.includes('機密案'), false);
});

void test('(4) who sees which unit: core all, inner every department by name and its own projects, outer and guest their own, another company none', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer', gus: 'guest' });
  const other = await fixture({ zed: 'core' });
  const dept = await f.made('alice', { name: '財務部', description: '機密說明', member_ids: [f.ids.otto] });
  const mine = await f.made('ina', { kind: 'project', name: 'ina專案', member_ids: [f.ids.otto] });
  const hidden = await f.made('ivy', { kind: 'project', name: 'ivy專案' });
  const foreign = await other.made('zed', { name: '別家部門' });
  const listed = async (who: string) => orgUnitList.parse((await f.call(who, '/org-units')).json).items.map((item) => item.id).sort();
  assert.deepEqual(await listed('alice'), [dept.id, hidden.id, mine.id].sort(), 'core: everything of this company only');
  assert.deepEqual(await listed('ina'), [dept.id, mine.id].sort(), 'inner: every department, its own project');
  assert.deepEqual(await listed('ivy'), [dept.id, hidden.id].sort());
  assert.deepEqual(await listed('otto'), [dept.id, mine.id].sort(), 'outer: the units they are in');
  assert.deepEqual(await listed('gus'), []);
  // An inner reader of a department they are not in gets the name and nothing else.
  const row = orgUnitList.parse((await f.call('ina', '/org-units')).json).items.find((item) => item.id === dept.id);
  assert.deepEqual(row, orgUnitNameOnly.parse({ id: dept.id, tenant_id: f.tenantId, kind: 'department', name: '財務部', archived: false, name_only: true }));
  const detail = await f.call('ina', '/org-units/' + dept.id);
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.json as object).sort(), ['archived', 'id', 'kind', 'name', 'name_only', 'tenant_id']);
  assert.equal(detail.text.includes('機密說明'), false);
  // Hidden units answer exactly like units that do not exist.
  const gone = await f.call('ina', '/org-units/ou_nope');
  for (const [who, id] of [['ina', hidden.id], ['otto', hidden.id], ['gus', dept.id], ['ina', foreign.id]] as const) {
    const answer = await f.call(who, '/org-units/' + id);
    assert.equal(answer.status, 404, who + ' ' + id);
    assert.deepEqual(answer.json, gone.json);
  }
  assert.equal((await other.call('zed', '/org-units/' + dept.id)).status, 404, 'another company cannot read it');
  const filtered = orgUnitList.parse((await f.call('alice', '/org-units?kind=project')).json).items.map((item) => item.id).sort();
  assert.deepEqual(filtered, [hidden.id, mine.id].sort());
  assert.equal((await f.call('alice', '/org-units?kind=team')).status, 400);
});

void test('(5) members: the lead adds plain people, only the overseer names a lead, only core adds an Agent or a guest', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer', gus: 'guest', pam: 'outer' });
  const agent = await f.teamAgent('alice');
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy });
  const add = (who: string, unit: string, kind: string, id: string, role = 'member') =>
    f.call(who, '/org-units/' + unit + '/members', { member_kind: kind, member_id: id, role });
  assert.equal((await add('otto', dept.id, 'user', f.ids.pam)).status, 404, 'outer, not in the unit: nothing to see');
  assert.equal((await add('ivy', dept.id, 'user', f.ids.otto)).status, 201, 'the lead adds a plain person');
  assert.equal((await add('ivy', dept.id, 'user', f.ids.otto)).status, 200, 'again: no change');
  assert.equal((await add('ivy', dept.id, 'user', f.ids.gus)).status, 403, 'a lead does not bring in a guest');
  assert.equal((await add('ivy', dept.id, 'agent', agent)).status, 403, 'a lead does not add an Agent');
  assert.equal((await add('ivy', dept.id, 'user', f.ids.ina, 'lead')).status, 403, 'a lead does not name a lead');
  assert.equal((await add('otto', dept.id, 'user', f.ids.pam)).status, 403, 'a plain member does not add');
  assert.equal((await add('ina', dept.id, 'user', f.ids.pam)).status, 403, 'inner, only seeing the name');
  assert.equal((await add('alice', dept.id, 'user', f.ids.gus)).status, 201, 'core may add a guest');
  assert.equal((await add('alice', dept.id, 'agent', agent)).status, 201, 'core adds a company Agent');
  assert.equal((await add('alice', dept.id, 'agent', 'agt_not_a_company_agent')).status, 422);
  assert.equal(errorCode(await add('alice', dept.id, 'agent', 'agt_not_a_company_agent')), 'NOT_COMPANY_AGENT');
  assert.equal((await add('alice', dept.id, 'user', 'usr_nobody_at_all')).status, 400, 'not in this company');
  assert.equal((await add('alice', dept.id, 'user', f.ids.gus, 'lead')).status, 409, 'a guest cannot lead');
  assert.equal((await add('alice', dept.id, 'user', f.ids.ina, 'lead')).status, 201, 'core names a second lead');
  // Channel members are people only, exactly the unit's people.
  assert.deepEqual((await f.channelMembers(dept.channel_id ?? '')).map((row) => [f.who(row.user_id), row.role]),
    [['gus', 'member'], ['ina', 'owner'], ['ivy', 'owner'], ['otto', 'member']]);
  assert.deepEqual((await f.unitMembers(dept.id)).filter((row) => row.member_kind === 'agent').map((row) => row.member_id), [agent]);
  const detail = orgUnitDetail.parse((await f.call('ivy', '/org-units/' + dept.id)).json);
  assert.equal(detail.members.length, 5);
});

void test('(6) a project is run by its overseer (the inner creator): names its lead, adds people, archives; the lead may not archive', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer', gus: 'guest' });
  const project = await f.made('ina', { kind: 'project', lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  assert.equal(project.my_role, null, 'the overseer is not a member');
  assert.equal(orgUnitDetail.parse((await f.call('ina', '/org-units/' + project.id)).json).members.length, 2, 'the overseer sees the members');
  assert.equal((await f.call('ina', '/channels/' + String(project.channel_id))).status, 404, 'but not the channel: only the unit\'s people read it');
  assert.equal((await f.call('ina', '/channels/' + String(project.channel_id) + '/messages')).status, 404);
  const add = (who: string, id: string, role = 'member') => f.call(who, '/org-units/' + project.id + '/members', { member_kind: 'user', member_id: id, role });
  assert.equal((await add('ina', f.ids.gus)).status, 403, 'not even the overseer brings in a guest');
  assert.equal((await add('ivy', f.ids.gus)).status, 403);
  assert.equal((await add('ina', f.ids.alice, 'lead')).status, 201, 'the overseer names another lead');
  const rename = await f.call('ivy', '/org-units/' + project.id, { name: '新名字' }, 'PATCH');
  assert.equal(rename.status, 200, 'the lead renames');
  assert.equal(channelRecord.parse((await f.call('alice', '/channels/' + String(project.channel_id))).json).name, '新名字', 'the channel follows');
  assert.equal((await f.call('ivy', '/org-units/' + project.id, { archived: true }, 'PATCH')).status, 403, 'the lead does not archive');
  assert.equal((await f.call('otto', '/org-units/' + project.id, { name: '亂改' }, 'PATCH')).status, 403, 'a member does not rename');
  assert.equal((await f.call('ina', '/org-units/' + project.id, { archived: true }, 'PATCH')).status, 200, 'the overseer archives');
  assert.equal(channelRecord.parse((await f.call('alice', '/channels/' + String(project.channel_id))).json).archived, true, 'its channel too');
  assert.equal((await add('ina', f.ids.otto)).status, 409, 'archived: no new members');
  assert.equal(errorCode(await add('ina', f.ids.otto)), 'UNIT_ARCHIVED');
  assert.equal((await f.call('ina', '/org-units/' + project.id, { archived: false }, 'PATCH')).status, 200, 'and it can come back');
});

void test('(7) removing: leads take out members, only the overseer or core a lead, never the last lead; the channel row goes with it', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer', pam: 'outer' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto, f.ids.pam] });
  const del = (who: string, id: string, kind = 'user') => f.call(who, '/org-units/' + dept.id + '/members/' + kind + '/' + id, undefined, 'DELETE');
  assert.equal((await del('otto', f.ids.pam)).status, 403, 'a member does not remove another');
  assert.equal((await del('ivy', f.ids.otto)).status, 204);
  assert.deepEqual((await f.channelMembers(dept.channel_id ?? '')).map((row) => f.who(row.user_id)), ['ivy', 'pam']);
  assert.equal((await f.call('otto', '/channels/' + String(dept.channel_id))).status, 404, 'they no longer read the channel');
  assert.equal((await del('ivy', f.ids.otto)).status, 404, 'already gone');
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members', { member_kind: 'user', member_id: f.ids.ina, role: 'lead' })).status, 201);
  assert.equal((await del('ivy', f.ids.ina)).status, 403, 'a lead does not remove another lead');
  assert.equal((await del('ivy', f.ids.ivy)).status, 403, 'nor themselves: a lead leaves by core or the overseer');
  assert.equal((await del('alice', f.ids.ina)).status, 204);
  const last = await del('alice', f.ids.ivy);
  assert.equal(last.status, 409, 'the last lead is replaced, not removed');
  assert.equal(errorCode(last), 'LAST_LEAD');
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members', { member_kind: 'user', member_id: f.ids.ina, role: 'lead' })).status, 201);
  assert.equal((await del('alice', f.ids.ivy)).status, 204, 'core takes out a lead once another is there');
  const seen = (await f.call('ivy', '/org-units/' + dept.id)).json as object;
  assert.equal('name_only' in seen, true, 'inner still sees the department name');
  assert.equal('members' in seen, false, 'and nothing more');
  assert.equal(errorCode(await del('ina', f.ids.ina)), 'LAST_LEAD', 'ina is the last lead now');
});

void test('(8) the unit channel is managed through the unit only: no member add, rename or archive of its own', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer', pam: 'outer' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  const channel = dept.channel_id ?? '';
  const viaChannel = await f.call('ivy', '/channels/' + channel + '/members', { user_id: f.ids.pam });
  assert.equal(viaChannel.status, 409);
  assert.equal(errorCode(viaChannel), 'UNIT_CHANNEL');
  assert.equal((await f.call('alice', '/channels/' + channel + '/members', { user_id: f.ids.pam })).status, 404, 'core is not in that channel: it does not see it, and the unit routes are the way');
  // Direct database: a unit channel row cannot be renamed, archived or joined except as the unit does it.
  assert.equal(await f.asApp('otto', (tx) => dbCode(() => sql`update channels set name = 'x' where id = ${channel}`.execute(tx))), '42501', 'a plain member');
  assert.equal((await sql<{ name: string }>`select name from channels where id = ${channel}`.execute(admin)).rows[0].name, dept.name);
  assert.equal(await f.asApp('ivy', (tx) => dbCode(() => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${channel}, ${f.ids.pam}, 'member')`.execute(tx))), '42501', 'pam is not in the unit');
  assert.equal(await f.asApp('ivy', (tx) => dbCode(() => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${channel}, ${f.ids.otto}, 'owner')`.execute(tx))), '42501', 'a plain member is never made owner');
  // Core's sidebar stays what core may read: a unit channel core is not in stays out of it, the lead's own list shows it.
  assert.equal(channelList.parse((await f.call('alice', '/channels')).json).items.some((item) => item.id === channel), false);
  assert.equal(channelList.parse((await f.call('ivy', '/channels')).json).items.find((item) => item.id === channel)?.unit?.kind, 'department');
  const mine = await f.made('alice');
  assert.equal(channelList.parse((await f.call('alice', '/channels')).json).items.find((item) => item.id === mine.channel_id)?.unit?.id, mine.id);
});

void test('(9) data level: starts at internal, never above what the lead may read, only ever raised', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', otto: 'outer', pam: 'outer' });
  const dept = await f.made('alice');
  assert.equal(dept.data_level, 'internal');
  assert.equal((await f.make('alice', { data_level: 'secret', lead_user_id: f.ids.otto })).status, 409, 'the lead may not read secret');
  assert.equal((await f.make('alice', { data_level: 'confidential', lead_user_id: f.ids.otto })).status, 409, 'nor confidential');
  assert.equal((await f.make('ina', { kind: 'project', data_level: 'secret' })).status, 403, 'inner cannot make a unit above their own level');
  const confidential = await f.made('ina', { kind: 'project', data_level: 'confidential' });
  assert.equal(channelRecord.parse((await f.call('ina', '/channels/' + String(confidential.channel_id))).json).unit?.kind, 'project');
  assert.equal((await sql<{ data_level: string }>`select data_level from channels where id = ${confidential.channel_id}`.execute(admin)).rows[0].data_level,
    'confidential', 'the channel is at the unit level');
  // A lead who may not read the new level blocks a raise; nobody lowers one (the owner connection is no exception).
  assert.equal(await dbCode(() => sql`update org_units set data_level = 'secret' where id = ${dept.id}`.execute(admin)), 'ok', 'raised: alice leads');
  assert.equal(await dbCode(() => sql`update org_units set data_level = 'internal' where id = ${dept.id}`.execute(admin)), '23514', 'lowered');
  assert.equal(await dbCode(() => sql`update org_units set data_level = 'confidential' where id = ${dept.id}`.execute(admin)), '23514');
  const small = await f.made('alice', { lead_user_id: f.ids.otto });
  assert.equal(await dbCode(() => sql`update org_units set data_level = 'confidential' where id = ${small.id}`.execute(admin)), '23514', 'the lead is outer');
  assert.equal(await f.asApp('alice', (tx) => dbCode(() => sql`update org_units set data_level = 'public' where id = ${dept.id}`.execute(tx))), '42501',
    'the app role has no right on the column');
});

void test('(10) the database refuses what the API would: direct writes as the app role', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer', gus: 'guest' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  const insertUnit = (who: string, kind: string) => f.asApp(who, (tx) => dbCode(() => sql`insert into org_units (id, tenant_id, kind, name, created_by)
    values (${'ou_' + randomUUID()}, ${f.tenantId}, ${kind}, 'direct', ${f.ids[who]})`.execute(tx)));
  assert.equal(await insertUnit('otto', 'project'), '42501');
  assert.equal(await insertUnit('gus', 'project'), '42501');
  assert.equal(await insertUnit('ina', 'department'), '42501');
  assert.equal(await insertUnit('ina', 'project'), 'ok');
  assert.equal(await insertUnit('alice', 'department'), 'ok');
  const addRow = (who: string, id: string, role: string, unit = dept.id) => f.asApp(who, (tx) => dbCode(() => sql`insert into org_unit_members
    (tenant_id, unit_id, member_kind, member_id, role, added_by) values (${f.tenantId}, ${unit}, 'user', ${id}, ${role}, ${f.ids[who]})`.execute(tx)));
  assert.equal(await addRow('otto', f.ids.ina, 'member'), '42501', 'a plain member adds nobody');
  assert.equal(await addRow('ivy', f.ids.gus, 'member'), '42501', 'a lead adds no guest');
  assert.equal(await addRow('ivy', f.ids.ina, 'lead'), '42501', 'a lead names no lead');
  assert.equal(await addRow('ivy', f.ids.ina, 'member'), 'ok');
  const agent = await f.teamAgent('alice');
  const addAgent = (who: string, id: string) => f.asApp(who, (tx) => dbCode(() => sql`insert into org_unit_members
    (tenant_id, unit_id, member_kind, member_id, role, added_by) values (${f.tenantId}, ${dept.id}, 'agent', ${id}, 'member', ${f.ids[who]})`.execute(tx)));
  assert.equal(await addAgent('ivy', agent), '42501', 'a lead adds no Agent');
  assert.equal(await addAgent('alice', 'agt_not_here'), '23514', 'core adds no stranger: the trigger refuses first');
  assert.equal(await addAgent('alice', agent), 'ok', 'core adds a company Agent');
  const del = (who: string, id: string) => f.asApp(who, (tx) => sql`delete from org_unit_members where unit_id = ${dept.id} and member_id = ${id}`.execute(tx)
    .then((result) => String(result.numAffectedRows ?? 0n)));
  assert.equal(await del('otto', f.ids.ina), '0', 'a plain member removes nobody (the row is not theirs to delete)');
  assert.equal(await del('ivy', f.ids.ivy), '0', 'a lead does not remove a lead');
  assert.equal(await del('ivy', f.ids.ina), '1');
  const update = (who: string, column: string, value: string) => f.asApp(who, (tx) => dbCode(() => sql`update org_units set ${sql.raw(column)} = ${value}
    where id = ${dept.id}`.execute(tx)));
  assert.equal(await update('alice', 'created_by', f.ids.ina), '42501', 'no right on created_by');
  assert.equal(await update('alice', 'kind', 'project'), '42501');
  assert.equal(await update('ivy', 'archived', 'true'), '42501', 'a lead does not archive');
  assert.equal(await update('ivy', 'name', 'ok name'), 'ok');
  assert.equal(await f.asApp('otto', (tx) => sql`select id from org_units where id = ${dept.id}`.execute(tx).then((r) => r.rows.length)), 1, 'a member reads it');
  assert.equal(await f.asApp('gus', (tx) => sql`select id from org_units where id = ${dept.id}`.execute(tx).then((r) => r.rows.length)), 0, 'a guest outside does not');
  assert.equal(await f.asApp('ina', (tx) => sql`select * from org_unit_members where unit_id = ${dept.id}`.execute(tx).then((r) => r.rows.length)), 0, 'inner not in: no members');
});

void test('(11) channel rows of a unit: only its managers rename, plain channels cannot be touched', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto, f.ids.ina] });
  const plain = channelRecord.parse((await f.call('ina', '/channels', { name: '普通', visibility: 'public', member_ids: [f.ids.otto] })).json).id;
  const rename = (who: string, id: string, column: string, value: string | boolean) => f.asApp(who, (tx) => dbCode(() => sql`update channels
    set ${sql.raw(column)} = ${value} where id = ${id}`.execute(tx)));
  assert.equal(await rename('ina', plain, 'name', '改名'), '42501', 'the owner of a plain channel has no right to rename it either');
  assert.equal(await rename('ina', plain, 'archived', true), '42501');
  assert.equal(await rename('ivy', dept.channel_id ?? '', 'archived', true), '42501', 'a lead does not archive a unit channel');
  assert.equal(await rename('ivy', dept.channel_id ?? '', 'name', '部門改名'), 'ok');
  assert.equal(await rename('alice', dept.channel_id ?? '', 'archived', true), 'ok');
  assert.equal(await rename('otto', dept.channel_id ?? '', 'name', '亂改'), '42501', 'a plain member');
  assert.equal((await sql<{ name: string }>`select name from channels where id = ${dept.channel_id}`.execute(admin)).rows[0].name, '部門改名');
  const drop = (who: string, channel: string, member: string) => f.asApp(who, (tx) => sql`delete from channel_members where channel_id = ${channel}
    and user_id = ${member}`.execute(tx).then((result) => String(result.numAffectedRows ?? 0n)));
  assert.equal(await drop('otto', plain, f.ids.ina), '0', 'a plain member does not take the owner out of a plain channel');
  assert.equal(await drop('ina', plain, f.ids.otto), '1', 'the owner takes a plain member out of a plain channel');
  assert.equal(await drop('ivy', dept.channel_id ?? '', f.ids.otto), '1', 'a lead takes a plain member out of the unit channel');
  assert.equal(await drop('ivy', dept.channel_id ?? '', f.ids.ivy), '0', 'but not an owner');
});

void test('(12) leaving the workspace takes a person out of every unit; a unit left without a lead is recorded', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer', pam: 'outer' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto, f.ids.pam] });
  const left = await f.call('otto', '/workspace/leave', {}, 'POST');
  assert.equal(left.status, 204, left.text);
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)).sort(), ['ivy', 'pam'].sort());
  assert.deepEqual(await f.audits('org_unit.lead_vacated'), [], 'a plain member leaving vacates nothing');
  assert.equal((await f.call('ivy', '/workspace/leave', {}, 'POST')).status, 204);
  const vacated = await f.audits('org_unit.lead_vacated');
  assert.deepEqual(vacated.map((row) => row.object_id), [dept.id]);
  assert.equal(orgUnitDetail.parse((await f.call('alice', '/org-units/' + dept.id)).json).has_lead, false, 'core sees a unit that needs a lead');
  assert.equal((await f.call('alice', '/members/' + f.ids.pam, undefined, 'DELETE')).status, 204, 'core removes a member');
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), []);
});

void test('(13) br_shares_unit and sharesUnit: yes for people in one open unit, no across archive or company; asked only about oneself', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer', pam: 'outer' });
  const other = await fixture({ zed: 'core' });
  const agent = await f.teamAgent('alice');
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto], agent_ids: [agent] });
  const user = (name: string) => ({ kind: 'user' as const, id: f.ids[name] });
  const shared = (asker: string, a: { kind: 'user' | 'agent'; id: string }, b: { kind: 'user' | 'agent'; id: string }, mayUse = false) =>
    f.asApp(asker, (tx) => sharesUnit(tx, f.session(asker), a, b, { mayUseAgent: () => Promise.resolve(mayUse) }));
  assert.equal(await shared('ivy', user('ivy'), user('otto')), true);
  assert.equal(await shared('otto', user('otto'), user('ivy')), true);
  assert.equal(await shared('ivy', user('ivy'), user('pam')), false, 'pam is in no unit');
  assert.equal(await shared('otto', user('otto'), { kind: 'agent', id: agent }), true, 'a unit Agent');
  await assert.rejects(shared('ivy', user('otto'), user('alice')), /FORBIDDEN|禁止|權限/, 'two other people: not answered');
  await assert.rejects(shared('ivy', { kind: 'agent', id: agent }, user('otto')), /./, 'an Agent the caller may not use');
  assert.equal(await shared('ivy', { kind: 'agent', id: agent }, user('otto'), true), true, 'an Agent the caller may use');
  assert.equal(await f.asApp('ivy', (tx) => sql<{ s: boolean }>`select br_shares_unit(${f.ids.ivy}, 'user', ${other.ids.zed}, 'user') as s`.execute(tx).then((r) => r.rows[0].s)),
    false, 'a person of another company');
  // Two people of ANOTHER company who do share a unit there: the caller's company is the only one it may ask about.
  const zoeFixture = await fixture({ zed: 'core', zoe: 'outer' });
  await zoeFixture.made('zed', { member_ids: [zoeFixture.ids.zoe] });
  assert.equal(await f.asApp('ivy', (tx) => sql<{ s: boolean }>`select br_shares_unit(${zoeFixture.ids.zed}, 'user', ${zoeFixture.ids.zoe}, 'user') as s`
    .execute(tx).then((r) => r.rows[0].s)), false, 'a unit of another company answers false');
  assert.equal((await f.call('alice', '/org-units/' + dept.id, { archived: true }, 'PATCH')).status, 200);
  assert.equal(await shared('ivy', user('ivy'), user('otto')), false, 'an archived unit shares nothing');
});

void test('(14) a creator taken out of the unit reads nothing in its channel any more', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer' });
  const dept = await f.made('alice', { member_ids: [f.ids.otto] });
  const channel = dept.channel_id ?? '';
  assert.equal((await f.call('alice', '/channels/' + channel)).status, 200, 'alice leads it');
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members', { member_kind: 'user', member_id: f.ids.ivy, role: 'lead' })).status, 201);
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members/user/' + f.ids.alice, undefined, 'DELETE')).status, 204);
  assert.equal((await f.call('alice', '/channels/' + channel)).status, 404, 'the creator is out: the channel is not hers');
  assert.equal((await f.call('alice', '/channels/' + channel + '/messages')).status, 404);
  assert.equal(await f.asApp('alice', (tx) => sql`select id from messages where channel_id = ${channel}`.execute(tx).then((r) => r.rows.length)), 0);
  assert.equal((await f.call('alice', '/org-units/' + dept.id)).status, 200, 'core still manages the unit');
  assert.equal((await f.call('alice', '/org-units/' + dept.id, { name: '改名後' }, 'PATCH')).status, 200, 'and renames it (the channel follows)');
  assert.equal((await sql<{ name: string }>`select name from channels where id = ${channel}`.execute(admin)).rows[0].name, '改名後');
});

void test('(15) a knowledge space is bound to a project, never to a department', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  const dept = await f.made('alice');
  const project = await f.made('ivy', { kind: 'project', due_on: '2027-03-31' });
  const created = await f.call('alice', '/kb/sources', { name: '公司知識庫', repo: 'belltech/s5b101-' + randomUUID().slice(0, 8), sync_user_id: f.ids.alice, interval_minutes: 60 });
  assert.equal(created.status, 201, created.text);
  const source = (created.json as { id: string }).id;
  const space = async (folder: string) => {
    const id = 'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, awaiting_setup)
      values (${id}, ${f.tenantId}, ${source}, ${folder}, true)`.execute(admin);
    return id;
  };
  const folder = 'p-' + randomUUID().slice(0, 6);
  const spaceId = await space(folder);
  const refused = await f.call('alice', '/kb/sources/' + source + '/spaces', { folder, kind: 'unit', unit_id: dept.id }, 'PUT');
  assert.equal(refused.status, 422);
  assert.equal(errorCode(refused), 'UNIT_NOT_PROJECT');
  assert.equal((await sql<{ kind: string }>`select kind from kb_spaces where id = ${spaceId}`.execute(admin)).rows[0].kind, 'tenant', 'nothing was written');
  assert.equal((await f.call('alice', '/kb/sources/' + source + '/spaces', { folder, kind: 'unit', unit_id: 'ou_' + '0'.repeat(24) }, 'PUT')).status, 404);
  assert.equal((await f.call('ivy', '/kb/sources/' + source + '/spaces', { folder, kind: 'unit', unit_id: project.id }, 'PUT')).status, 403, 'core only');
  const bound = await saveSpace((path, body, method) => f.call('alice', path, body, method), source,
    { folder, kind: 'unit', unit_id: project.id });
  assert.equal(bound.status, 200, bound.text);
  assert.equal((await f.call('ivy', '/org-units/' + project.id)).status, 200);
  assert.equal(orgUnitDetail.parse((await f.call('ivy', '/org-units/' + project.id)).json).space_id, spaceId);
  assert.equal(orgUnitDetail.parse((await f.call('alice', '/org-units/' + dept.id)).json).space_id, null, 'a department has no space');
  // The database refuses the same from any other path (the owner role included).
  const other = await space('d-' + randomUUID().slice(0, 6));
  const insert = async () => dbCode(() => sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, unit_id, awaiting_setup)
    values (${'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24)}, ${f.tenantId}, ${source}, ${'x-' + randomUUID().slice(0, 6)}, 'unit', ${dept.id}, true)`.execute(admin));
  assert.equal(await insert(), '23514', 'insert bound to a department');
  assert.equal(await dbCode(() => sql`update kb_spaces set kind = 'unit', unit_id = ${dept.id} where id = ${other}`.execute(admin)), '23514', 'update bound to a department');
  assert.equal(await dbCode(() => sql`update org_units set kind = 'department', due_on = null where id = ${project.id}`.execute(admin)), '23514', 'a project never turns into a department');
  assert.equal(await dbCode(() => sql`update org_units set kind = 'project' where id = ${dept.id}`.execute(admin)), '23514', 'nor the other way round');
});

void test('(16) the database alone refuses members in an archived unit and a unit channel that breaks the rules', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy });
  const addRow = () => f.asApp('alice', (tx) => dbCode(() => sql`insert into org_unit_members
    (tenant_id, unit_id, member_kind, member_id, role, added_by) values (${f.tenantId}, ${dept.id}, 'user', ${f.ids.otto}, 'member', ${f.ids.alice})`.execute(tx)));
  const channelRow = (who: string, visibility: string, level: string) => f.asApp(who, (tx) => dbCode(() => sql`insert into channels
    (id, tenant_id, name, visibility, created_by, unit_id, data_level) values (${'ch_' + randomUUID().replaceAll('-', '')}, ${f.tenantId},
    'direct', ${visibility}, ${f.ids[who]}, ${dept.id}, ${level})`.execute(tx)));
  // The unit already has its channel, so even a well formed second one fails: only the trigger's code (42501) tells the rule from the index (23505).
  assert.equal(await channelRow('alice', 'public', 'internal'), '42501', 'a unit channel is private');
  assert.equal(await channelRow('alice', 'private', 'confidential'), '42501', 'and at the unit level');
  assert.equal(await channelRow('ivy', 'private', 'internal'), '42501', 'and made by the creator of the unit');
  assert.equal(await addRow(), 'ok', 'an open unit takes a member');
  assert.equal(await f.asApp('alice', (tx) => sql`delete from org_unit_members where unit_id = ${dept.id} and member_id = ${f.ids.otto}`.execute(tx).then(() => 'ok')), 'ok');
  assert.equal((await f.call('alice', '/org-units/' + dept.id, { archived: true }, 'PATCH')).status, 200);
  assert.equal(await addRow(), '23514', 'an archived unit takes nobody, even from core (the member trigger speaks before the policy)');
  assert.equal(await channelRow('alice', 'private', 'internal'), '42501', 'nor a channel');
});

void test('(15) a creator moved down to outer or guest loses every overseer right', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer' });
  // One project ina only oversees (not a member), one ina also leads.
  const watched = await f.made('ina', { kind: 'project', lead_user_id: f.ids.ivy });
  const led = await f.made('ina', { kind: 'project' });
  const listed = async () => orgUnitList.parse((await f.call('ina', '/org-units')).json).items.map((item) => item.id).sort();
  assert.deepEqual(await listed(), [watched.id, led.id].sort());
  for (const tier of ['outer', 'guest']) {
    await sql`update member_tiers set tier = ${tier}, updated_at = now() where tenant_id = ${f.tenantId} and user_id = ${f.ids.ina}`.execute(admin);
    assert.deepEqual(await listed(), [led.id], tier + ': only the unit ina is still in');
    assert.equal((await f.call('ina', '/org-units/' + watched.id)).status, 404);
    assert.equal((await f.call('ina', '/org-units/' + watched.id, { archived: true }, 'PATCH')).status, 404);
    assert.equal(await f.asApp('ina', (tx) => sql`select id from org_units where id = ${watched.id}`.execute(tx).then((r) => r.rows.length)), 0);
    assert.equal(await f.asApp('ina', (tx) => sql`select * from org_unit_members where unit_id = ${watched.id}`.execute(tx).then((r) => r.rows.length)), 0);
    const addRow = (unit: string, role: string) => f.asApp('ina', (tx) => dbCode(() => sql`insert into org_unit_members
      (tenant_id, unit_id, member_kind, member_id, role, added_by) values (${f.tenantId}, ${unit}, 'user', ${f.ids.otto}, ${role}, ${f.ids.ina})`.execute(tx)));
    assert.equal(await addRow(watched.id, 'member'), '42501', tier + ': adds nobody to a unit only overseen');
    assert.equal(await addRow(led.id, 'lead'), '42501', tier + ': a lead who created it names no lead any more');
    let archived = '';
    const code = await f.asApp('ina', (tx) => dbCode(async () => {
      archived = String((await sql`update org_units set archived = true where id = ${led.id}`.execute(tx)).numAffectedRows ?? 0n);
    }));
    assert.equal(code === 'ok' ? archived : code, tier === 'outer' ? '42501' : '0', tier + ': archiving was the overseer right');
    assert.equal((await sql<{ archived: boolean }>`select archived from org_units where id = ${led.id}`.execute(admin)).rows[0].archived, false);
    assert.equal((await f.call('ina', '/org-units/' + led.id, { archived: true }, 'PATCH')).status, 403);
  }
});

void test('(16) a unit channel row is refused for anyone not in the unit, whoever writes it', async () => {
  const f = await fixture({ alice: 'core', otto: 'outer', pam: 'outer' });
  const dept = await f.made('alice', { member_ids: [f.ids.otto] });
  const channel = dept.channel_id ?? '';
  // The owner is what every definer function runs as.
  const put = (who: string, role: string) => dbCode(() => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${channel}, ${f.ids[who]}, ${role})`.execute(admin));
  assert.equal(await put('pam', 'member'), '42501', 'not in the unit');
  await sql`delete from channel_members where tenant_id = ${f.tenantId} and channel_id = ${channel} and user_id = ${f.ids.otto}`.execute(admin);
  assert.equal(await put('otto', 'owner'), '42501', 'a plain member is not an owner');
  assert.equal(await put('otto', 'member'), 'ok');
});

void test('(17) a company Agent that is deleted or stops being one leaves every unit', async () => {
  const f = await fixture({ alice: 'core' });
  const gone = await f.teamAgent('alice');
  const moved = await f.teamAgent('alice');
  const first = await f.made('alice', { agent_ids: [gone, moved] });
  const second = await f.made('alice', { agent_ids: [gone, moved] });
  const agentsIn = async (unit: string) => (await f.unitMembers(unit)).filter((row) => row.member_kind === 'agent').map((row) => row.member_id).sort();
  // The OpenFGA queue keeps one row per unit; a new version means it is pushed again.
  const versions = async () => new Map((await sql<{ object_id: string; version: string }>`select object_id, version from authz_sync
    where tenant_id = ${f.tenantId} and object_type = 'org_unit'`.execute(admin)).rows.map((row) => [row.object_id, Number(row.version)]));
  const pushedAgain = async (before: Map<string, number>, why: string) => {
    const now = await versions();
    for (const unit of [first.id, second.id]) assert.ok((now.get(unit) ?? 0) > (before.get(unit) ?? 0), why + ': unit pushed again');
  };
  assert.deepEqual(await agentsIn(first.id), [gone, moved].sort());
  let before = await versions();
  await sql`update agents set kind = 'personal', home_channel_id = null, position_tier = null, channel_scope_id = null where tenant_id = ${f.tenantId} and id = ${moved}`.execute(admin);
  assert.deepEqual(await agentsIn(first.id), [gone]);
  assert.deepEqual(await agentsIn(second.id), [gone]);
  await pushedAgain(before, 'kind changed');
  before = await versions();
  await sql`delete from agents where tenant_id = ${f.tenantId} and id = ${gone}`.execute(admin);
  assert.deepEqual(await agentsIn(first.id), []);
  assert.deepEqual(await agentsIn(second.id), []);
  await pushedAgain(before, 'deleted');
});

void test('(18) a project knowledge space opens to the project\'s people only: not to others, not through an Agent, still after archiving', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ina: 'inner', otto: 'outer' });
  const agent = await f.teamAgent('alice');
  // alice oversees the project without being in it; ivy leads it, otto is a plain member, the Agent is in it too.
  // It is a confidential project: one at the default level does not take a folder with a confidential document.
  const project = await f.made('alice', { kind: 'project', due_on: '2027-03-31', data_level: 'confidential', lead_user_id: f.ids.ivy,
    member_ids: [f.ids.otto], agent_ids: [agent] });
  assert.equal(project.my_role, null, 'alice is not in the project');
  const created = await f.call('alice', '/kb/sources', { name: '專案知識庫', repo: 'belltech/s5b101-' + randomUUID().slice(0, 8), sync_user_id: f.ids.alice, interval_minutes: 60 });
  assert.equal(created.status, 201, created.text);
  const source = (created.json as { id: string }).id;
  const folder = 'p-' + randomUUID().slice(0, 6);
  const spaceId = 'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24);
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, awaiting_setup)
    values (${spaceId}, ${f.tenantId}, ${source}, ${folder}, true)`.execute(admin);
  const doc = async (level: string) => {
    const id = 'kbd_s5b101_' + randomUUID().replaceAll('-', '').slice(0, 16);
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
      values (${id}, ${f.tenantId}, ${source}, ${spaceId}, ${folder + '/' + id + '.md'}, '專案筆記', '假資料內文', ${level}, ${level}, ${'0'.repeat(40)})`.execute(admin);
    return id;
  };
  const internal = await doc('internal');
  const confidential = await doc('confidential');
  // Binding the folder to the project pushes the space and its documents to OpenFGA.
  const bound = await saveSpace((path, body, method) => f.call('alice', path, body, method), source,
    { folder, kind: 'unit', unit_id: project.id });
  assert.equal(bound.status, 200, bound.text);
  // The API keeps what both OpenFGA and RLS allow; the database alone (RLS on kb_docs, br_kb_can_read) must hold too.
  const viaApi = async (who: string, id: string) => (await f.call(who, '/kb/docs/' + id)).status;
  const viaDb = (userId: string, id: string) => withSession(db, { tenantId: f.tenantId, userId }, async (tx) => ({
    rows: (await sql`select id from kb_docs where id = ${id}`.execute(tx)).rows.length,
    can: (await sql<{ can: boolean }>`select br_kb_can_read(${f.tenantId}, ${id}) as can`.execute(tx)).rows[0].can,
  }));
  const reads = async (who: string, id: string) => {
    const direct = await viaDb(f.ids[who], id);
    return { api: await viaApi(who, id), rows: direct.rows, can: direct.can };
  };
  const yes = { api: 200, rows: 1, can: true };
  const no = { api: 404, rows: 0, can: false };
  assert.deepEqual(await reads('otto', internal), yes, 'a plain member reads it');
  assert.deepEqual(await reads('ivy', internal), yes, 'the lead reads it');
  assert.deepEqual(await reads('ina', internal), no, 'inner, same company, not in the project');
  assert.deepEqual(await reads('alice', internal), no, 'core overseeing the project is not in it either');
  // The level still applies inside the project: otto is outer, the document is confidential.
  assert.deepEqual(await reads('otto', confidential), no, 'a member below the document level');
  assert.deepEqual(await reads('ivy', confidential), yes, 'a member at the level');
  // An Agent row opens nothing: a person whose id is the Agent's id (fake, cleared for everything) reads no document.
  await admin.transaction().execute(async (tx) => {
    await tx.insertInto('user').values({ id: agent, name: 'agent-id person', email: agent + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: f.tenantId, userId: agent, role: 'member', createdAt: new Date() }).execute();
    await sql`update member_tiers set tier = 'core' where tenant_id = ${f.tenantId} and user_id = ${agent}`.execute(tx);
  });
  assert.deepEqual(await f.unitMembers(project.id).then((rows) => rows.filter((row) => row.member_id === agent).map((row) => row.member_kind)), ['agent']);
  assert.deepEqual(await viaDb(agent, internal), { rows: 0, can: false }, 'the Agent in the project is not one of its people');
  // Archived: the project's people still read its knowledge, everyone else still does not.
  assert.equal((await f.call('alice', '/org-units/' + project.id, { archived: true }, 'PATCH')).status, 200);
  assert.deepEqual(await reads('otto', internal), yes, 'archived: a member still reads');
  assert.deepEqual(await reads('ina', internal), no, 'archived: an outsider still does not');
});

void test('(19) a lead moved down to guest, or below the unit level, runs nothing in it until moved back up', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ina: 'inner', otto: 'outer', pam: 'inner' });
  // A public unit: a guest could still read its level, so only "not a guest" stops ivy there. A confidential unit led by
  // ina: an outer person is no guest, so only "may read the level" stops ina there.
  const open = await f.made('alice', { data_level: 'public', lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  const secretish = await f.made('alice', { data_level: 'confidential', lead_user_id: f.ids.ina, member_ids: [f.ids.otto] });
  const setTier = (name: string, tier: Tier) => sql`update member_tiers set tier = ${tier}, updated_at = now()
    where tenant_id = ${f.tenantId} and user_id = ${f.ids[name]}`.execute(admin);
  const rename = (who: string, unit: string) => f.call(who, '/org-units/' + unit, { name: '改名-' + randomUUID().slice(0, 6) }, 'PATCH');
  const addPam = (who: string, unit: string) => f.call(who, '/org-units/' + unit + '/members', { member_kind: 'user', member_id: f.ids.pam, role: 'member' });
  const dropPam = (who: string, unit: string) => f.call(who, '/org-units/' + unit + '/members/user/' + f.ids.pam, undefined, 'DELETE');
  // 'ok' only when the row was renamed: a channel the caller cannot even see renames nothing and reads 'no row'.
  const renameChannel = (who: string, channel: string | null) => f.asApp(who, (tx) => dbCode(async () => {
    const result = await sql`update channels set name = ${'頻道-' + randomUUID().slice(0, 6)} where id = ${channel}`.execute(tx);
    if (!result.numAffectedRows) throw Object.assign(new Error('no row'), { code: 'no row' });
  }));
  const dropOtto = (who: string, channel: string | null) => f.asApp(who, (tx) => sql`delete from channel_members where channel_id = ${channel}
    and user_id = ${f.ids.otto}`.execute(tx).then((result) => String(result.numAffectedRows ?? 0n)));
  const putOtto = (channel: string | null) => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${channel}, ${f.ids.otto}, 'member') on conflict do nothing`.execute(admin);
  const runs = async (who: string, unit: typeof open) => ({
    unit: (await rename(who, unit.id)).status,
    add: (await addPam(who, unit.id)).status,
    channel: await renameChannel(who, unit.channel_id),
    channelMember: await dropOtto(who, unit.channel_id),
  });
  const allowed = { unit: 200, add: 201, channel: 'ok', channelMember: '1' };
  const refused = { unit: 403, add: 403, channel: '42501', channelMember: '0' };
  for (const [who, unit] of [['ivy', open], ['ina', secretish]] as const) {
    assert.deepEqual(await runs(who, unit), allowed, who + ' leads ' + unit.data_level);
    assert.equal((await dropPam(who, unit.id)).status, 204);
    await putOtto(unit.channel_id);
  }
  await setTier('ivy', 'guest');
  await setTier('ina', 'outer');
  assert.deepEqual(await runs('ivy', open), refused, 'a lead moved down to guest (the unit is public)');
  assert.deepEqual(await runs('ina', secretish), { ...refused, channel: 'no row' }, 'a lead moved down to outer in a confidential unit');
  assert.equal(await f.asApp('ivy', (tx) => sql<{ lead: boolean }>`select br_unit_lead(${f.tenantId}, ${open.id}) as lead`.execute(tx)
    .then((r) => r.rows[0].lead)), false);
  assert.deepEqual((await f.unitMembers(open.id)).filter((row) => row.role === 'lead').map((row) => f.who(row.member_id)), ['ivy'],
    'the row stays: only the right goes');
  // Moved back up: the same lead runs the unit again.
  await setTier('ivy', 'inner');
  await setTier('ina', 'inner');
  assert.deepEqual(await runs('ivy', open), allowed, 'ivy is inner again');
  assert.deepEqual(await runs('ina', secretish), allowed, 'ina is inner again');
});

void test('(20) an effective lead is the one that counts: a moved-down sole lead is no lead, core takes them out', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ina: 'inner', pam: 'inner', otto: 'outer' });
  const hasLead = async (unit: string) => orgUnitDetail.parse((await f.call('alice', '/org-units/' + unit)).json).has_lead;
  const setTier = (name: string, tier: Tier) => sql`update member_tiers set tier = ${tier}, updated_at = now()
    where tenant_id = ${f.tenantId} and user_id = ${f.ids[name]}`.execute(admin);
  const del = (unit: string, name: string) => f.call('alice', '/org-units/' + unit + '/members/user/' + f.ids[name], undefined, 'DELETE');
  // ivy, the only lead, moved down to guest: the unit has no lead, and core takes ivy out without naming someone first.
  const alone = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  assert.equal(await hasLead(alone.id), true);
  await setTier('ivy', 'guest');
  assert.equal(await hasLead(alone.id), false, 'core sees a unit that needs a lead');
  const out = await del(alone.id, 'ivy');
  assert.equal(out.status, 204, out.text);
  // Two lead rows in a confidential unit, pam moved down to outer: ina is its only lead, so ina is still the last one.
  const pair = await f.made('alice', { data_level: 'confidential', lead_user_id: f.ids.ina });
  assert.equal((await f.call('alice', '/org-units/' + pair.id + '/members', { member_kind: 'user', member_id: f.ids.pam, role: 'lead' })).status, 201);
  await setTier('pam', 'outer');
  const last = await del(pair.id, 'ina');
  assert.equal(last.status, 409, 'pam cannot read the unit level: ina is the last lead');
  assert.equal(errorCode(last), 'LAST_LEAD');
  assert.equal((await f.call('ina', '/workspace/leave', {}, 'POST')).status, 204);
  assert.deepEqual((await f.audits('org_unit.lead_vacated')).map((row) => row.object_id), [pair.id]);
  assert.equal(await hasLead(pair.id), false);
  assert.equal((await del(pair.id, 'pam')).status, 204, 'and core takes pam out too');
});

void test('(21) the overseer takes out a lead moved down to guest', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer' });
  // ina oversees the project without leading it; ivy is its only lead.
  const project = await f.made('ina', { kind: 'project', lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  await sql`update member_tiers set tier = 'guest', updated_at = now() where tenant_id = ${f.tenantId} and user_id = ${f.ids.ivy}`.execute(admin);
  const out = await f.call('ina', '/org-units/' + project.id + '/members/user/' + f.ids.ivy, undefined, 'DELETE');
  assert.equal(out.status, 204, out.text);
  assert.deepEqual((await f.unitMembers(project.id)).map((row) => f.who(row.member_id)), ['otto'], 'the guest lead row is gone');
  assert.deepEqual((await f.channelMembers(project.channel_id ?? '')).map((row) => f.who(row.user_id)), ['otto'], 'and its channel row');
});

void test('(22) an effective lead takes out a guest member', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', gus: 'guest' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy });
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members', { member_kind: 'user', member_id: f.ids.gus, role: 'member' })).status, 201, 'core adds the guest');
  const out = await f.call('ivy', '/org-units/' + dept.id + '/members/user/' + f.ids.gus, undefined, 'DELETE');
  assert.equal(out.status, 204, out.text);
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['ivy']);
  assert.deepEqual((await f.channelMembers(dept.channel_id ?? '')).map((row) => f.who(row.user_id)), ['ivy']);
});

void test('(23) a lead moved down to guest takes out nobody', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer', gus: 'guest' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members', { member_kind: 'user', member_id: f.ids.gus, role: 'member' })).status, 201);
  await sql`update member_tiers set tier = 'guest', updated_at = now() where tenant_id = ${f.tenantId} and user_id = ${f.ids.ivy}`.execute(admin);
  for (const name of ['otto', 'gus']) {
    assert.equal((await f.call('ivy', '/org-units/' + dept.id + '/members/user/' + f.ids[name], undefined, 'DELETE')).status, 403, name);
    assert.equal(await f.asApp('ivy', (tx) => sql`delete from org_unit_members where unit_id = ${dept.id} and member_id = ${f.ids[name]}`
      .execute(tx).then((result) => String(result.numAffectedRows ?? 0n))), '0', name + ': straight on the database');
  }
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['gus', 'ivy', 'otto'], 'nobody was taken out');
});

void test('(24) an inner person not in the unit takes out nobody', async () => {
  const f = await fixture({ alice: 'core', ina: 'inner', ivy: 'inner', otto: 'outer', gus: 'guest' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members', { member_kind: 'user', member_id: f.ids.gus, role: 'member' })).status, 201);
  for (const name of ['otto', 'gus']) {
    assert.equal((await f.call('ina', '/org-units/' + dept.id + '/members/user/' + f.ids[name], undefined, 'DELETE')).status, 403, name + ': ina sees the name only');
    assert.equal(await f.asApp('ina', (tx) => sql`delete from org_unit_members where unit_id = ${dept.id} and member_id = ${f.ids[name]}`
      .execute(tx).then((result) => String(result.numAffectedRows ?? 0n))), '0', name + ': straight on the database');
    // ina does not read the member rows, so the delete above never gets to the remove rule; ask the rule itself.
    assert.equal(await f.asApp('ina', async (tx) => (await sql<{ ok: boolean }>`select br_unit_remove_ok(${f.tenantId}, ${dept.id}, 'user',
      ${f.ids[name]}, 'member') as ok`.execute(tx)).rows[0].ok), false, name + ': the remove rule');
  }
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['gus', 'ivy', 'otto'], 'nobody was taken out');
});

void test('(25) my_role is lead only for an effective lead: a lead moved down to guest reads member, moved back up lead', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy });
  const role = async () => ({
    detail: orgUnitDetail.parse((await f.call('ivy', '/org-units/' + dept.id)).json).my_role,
    list: orgUnitList.parse((await f.call('ivy', '/org-units')).json).items.map((item) => 'my_role' in item ? item.my_role : null),
  });
  const setTier = (tier: Tier) => sql`update member_tiers set tier = ${tier}, updated_at = now()
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.ivy}`.execute(admin);
  assert.deepEqual(await role(), { detail: 'lead', list: ['lead'] });
  await setTier('guest');
  assert.deepEqual(await role(), { detail: 'member', list: ['member'] }, 'moved down to guest: the row stays, the role reads member');
  await setTier('inner');
  assert.deepEqual(await role(), { detail: 'lead', list: ['lead'] }, 'moved back up');
});

void test('an effective co-lead does not take out a lead moved down to guest, core does', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy });
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members', { member_kind: 'user', member_id: f.ids.ian, role: 'lead' })).status, 201);
  await sql`update member_tiers set tier = 'guest', updated_at = now() where tenant_id = ${f.tenantId} and user_id = ${f.ids.ivy}`.execute(admin);
  assert.equal((await f.call('ian', '/org-units/' + dept.id + '/members/user/' + f.ids.ivy, undefined, 'DELETE')).status, 403, 'the row still says lead');
  assert.equal(await f.asApp('ian', (tx) => sql`delete from org_unit_members where unit_id = ${dept.id} and member_id = ${f.ids.ivy}`
    .execute(tx).then((result) => String(result.numAffectedRows ?? 0n))), '0', 'straight on the database');
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['ian', 'ivy']);
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members/user/' + f.ids.ivy, undefined, 'DELETE')).status, 204);
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['ian']);
});

void test('a removal the channel refuses fails whole: the unit row stays too', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  const channel = dept.channel_id ?? '';
  // The unit row says member, the channel row says owner: the lead may take out the first and not the second.
  await sql`update channel_members set role = 'owner' where tenant_id = ${f.tenantId} and channel_id = ${channel}
    and user_id = ${f.ids.otto}`.execute(admin);
  const out = await f.call('ivy', '/org-units/' + dept.id + '/members/user/' + f.ids.otto, undefined, 'DELETE');
  assert.equal(out.status, 403, out.text);
  const plain = await f.call('otto', '/org-units/' + dept.id + '/members/user/' + f.ids.otto, undefined, 'DELETE');
  assert.equal(plain.status, 403, plain.text);
  assert.equal(out.text, plain.text, 'the same body as any refusal');
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['ivy', 'otto'], 'still in the unit');
  assert.deepEqual((await f.channelMembers(channel)).map((row) => f.who(row.user_id)), ['ivy', 'otto'], 'and in its channel');
  assert.equal((await f.call('alice', '/org-units/' + dept.id + '/members/user/' + f.ids.otto, undefined, 'DELETE')).status, 204, 'core takes out both');
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['ivy']);
  assert.deepEqual((await f.channelMembers(channel)).map((row) => f.who(row.user_id)), ['ivy']);
});

void test('someone who already left the channel (moved below the level) is still taken out of the unit', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', otto: 'outer' });
  const dept = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  const channel = dept.channel_id ?? '';
  await sql`delete from channel_members where tenant_id = ${f.tenantId} and channel_id = ${channel} and user_id = ${f.ids.otto}`.execute(admin);
  assert.deepEqual((await f.channelMembers(channel)).map((row) => f.who(row.user_id)), ['ivy'], 'no channel row to take out');
  const out = await f.call('ivy', '/org-units/' + dept.id + '/members/user/' + f.ids.otto, undefined, 'DELETE');
  assert.equal(out.status, 204, out.text);
  assert.deepEqual((await f.unitMembers(dept.id)).map((row) => f.who(row.member_id)), ['ivy']);
});

void test('a tier change that leaves a unit with no effective lead records org_unit.lead_vacated', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ina: 'inner', ian: 'inner', otto: 'outer' });
  const setTier = async (name: string, tier: Tier) => {
    const changed = await f.call('alice', '/members/' + f.ids[name] + '/tier', { tier }, 'PUT');
    assert.equal(changed.status, 200, changed.text);
  };
  const vacated = async () => (await f.audits('org_unit.lead_vacated')).map((row) => [row.object_id, row.metadata?.member_id]);
  const hasLead = async (unit: string) => orgUnitDetail.parse((await f.call('alice', '/org-units/' + unit)).json).has_lead;
  // ivy leads an internal unit alone, a confidential one alone, one with an effective co-lead, and an archived one.
  const plain = await f.made('alice', { lead_user_id: f.ids.ivy, member_ids: [f.ids.otto] });
  const secret = await f.made('alice', { data_level: 'confidential', lead_user_id: f.ids.ivy });
  const shared = await f.made('alice', { lead_user_id: f.ids.ivy });
  assert.equal((await f.call('alice', '/org-units/' + shared.id + '/members', { member_kind: 'user', member_id: f.ids.ian, role: 'lead' })).status, 201);
  const closed = await f.made('alice', { lead_user_id: f.ids.ivy });
  assert.equal((await f.call('alice', '/org-units/' + closed.id, { archived: true }, 'PATCH')).status, 200);
  // ina leads a confidential unit alone.
  const other = await f.made('alice', { data_level: 'confidential', lead_user_id: f.ids.ina });

  // Outer still reads internal, not confidential: only the confidential unit is left without a lead.
  await setTier('ivy', 'outer');
  assert.deepEqual(await vacated(), [[secret.id, f.ids.ivy]]);
  assert.equal(await hasLead(secret.id), false);
  assert.equal(await hasLead(plain.id), true);
  // Down to guest: the internal unit goes too; the confidential one, already without a lead, is not recorded again.
  await setTier('ivy', 'guest');
  assert.deepEqual(await vacated(), [[secret.id, f.ids.ivy], [plain.id, f.ids.ivy]]);
  assert.equal(await hasLead(shared.id), true, 'ian still leads it');
  // Back up records nothing (ivy leads both again); ina moved down to outer leaves that unit without a lead.
  await setTier('ivy', 'inner');
  await setTier('ina', 'outer');
  assert.deepEqual((await vacated()).map(([unit]) => unit), [secret.id, plain.id, other.id]);
  assert.equal((await f.audits('org_unit.lead_vacated')).length, 3, 'once per unit and change');
});
