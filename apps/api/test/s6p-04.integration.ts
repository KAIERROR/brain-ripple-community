import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentApiPaths, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail, agentRecord } from '@brain-ripple/contracts/agents';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { kbDocDetail, kbSearchResult, kbSourceList, kbSourceRecord, kbSpaceList, kbSyncRunList, kbTree } from '@brain-ripple/contracts/kb';
import { defaultTierLabels, memberWithTier } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { aiMayProcess } from '@brain-ripple/contracts/policy';
import { syncKnowledgeOnce } from '../../bridge/src/kb-sync.ts';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { TestAuthzSync } from './fga-test.ts';
import { openDb } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { TierChanges } from '../src/members.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz, saveSpace } from './kb-space-fixture.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : previewingMemoryAuthz(),
  () => undefined);
const kb = new KbService(db, sync, () => undefined);
const tenantOf = new Map<string, string>();
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined });
const tierChanges = new TierChanges(db, audit, sync, orchestrator);
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, kb, sourceEmailHmacKey: fakeSourceEmailKey, bridgeTokenPepper: 'test-pepper-' + randomUUID(), orchestrator, tierChanges });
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

type Fixture = Awaited<ReturnType<typeof fixture>>;
/** A workspace of fake people; `young` joined their tier a day ago, everyone else ten days ago. */
async function fixture(tiers: Record<string, Tier>, young: string[] = []) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p04_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s6p04_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-04 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-04 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - make_interval(days => ${young.includes(name) ? 1 : 10})
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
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
  const tierOf = async (who: string) => (await sql<{ tier: Tier }>`select tier from member_tiers
    where tenant_id = ${tenantId} and user_id = ${ids[who]}`.execute(admin)).rows.at(0)?.tier;
  /** Staff notices whose text contains `phrase`, as the sorted names of their owners. */
  const noticed = async (phrase: string) => {
    const owners = (await sql<{ owner_id: string }>`select owner_id from staff_messages where tenant_id = ${tenantId}
      and role = 'staff' and strpos(body, ${phrase}) > 0`.execute(admin)).rows.map((row) => row.owner_id);
    const nameOf = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    return owners.map((owner) => nameOf.get(owner) ?? owner).sort();
  };
  const audits = async (action: string) => (await sql<{ metadata: Record<string, unknown> | null; object_id: string | null }>`
    select metadata, object_id from audit_records where tenant_id = ${tenantId} and action = ${action} order by seq`.execute(admin)).rows;
  const channel = async (who: string, visibility: 'public' | 'private' = 'private') => {
    const created = await call(who, '/channels', { name: '頻道-' + randomUUID().slice(0, 8), visibility, member_ids: [] });
    assert.equal(created.status, 201, created.text);
    return channelRecord.parse(created.json).id;
  };
  const teamAgent = async (who: string, extra: object) => {
    const created = await call(who, '/agents', {
      kind: 'team', name: '公司助理-' + randomUUID().slice(0, 8), system_prompt: '你是測試 Agent。', runtime: 'bridge',
      model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: await channel(who), ...extra,
    });
    return created;
  };
  return { tenantId, ids, call, tierOf, noticed, audits, channel, teamAgent };
}

const tierPath = (f: Fixture, who: string) => '/members/' + f.ids[who] + '/tier';

void test('(1) 權 3, only the workspace admin promotes a person to core, at once; everyone in core hears', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', dan: 'inner', erin: 'outer' });
  assert.equal((await f.call('bob', tierPath(f, 'erin'), { tier: 'core' }, 'PUT')).status, 403, 'core, not the admin');
  const direct = await f.call('alice', tierPath(f, 'dan'), { tier: 'core' }, 'PUT');
  assert.equal(direct.status, 200, direct.text);
  assert.equal(memberWithTier.parse(direct.json).tier, 'core');
  assert.equal(await f.tierOf('dan'), 'core');
  assert.equal(await sync.authz.checkTenant(f.tenantId, f.ids.dan, 'read_secret'), true);
  assert.deepEqual(await f.noticed('調整為'), ['alice', 'bob', 'dan']);
  assert.deepEqual((await f.audits('member.tier_changed')).map((row) => row.metadata), [{ before: 'inner', after: 'core' }]);
  assert.deepEqual((await sql`select 1 from core_tier_changes where tenant_id = ${f.tenantId}`.execute(admin)).rows, []);
});

void test('(2) 權 11: a company agent needs a position; there is no default', async () => {
  const f = await fixture({ alice: 'core' });
  const missing = await f.teamAgent('alice', {});
  assert.equal(missing.status, 400, missing.text);
  const created = await f.teamAgent('alice', { position: 'outer' });
  assert.equal(created.status, 201, created.text);
  assert.equal(agentDetail.parse(created.json).position, 'outer');
});

void test('(3) 權 31: inner creates channels; outer and guest still cannot', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner', erin: 'outer', gus: 'guest' });
  const me = await f.call('dan', '/me');
  assert.equal((me.json as { permissions: { create_channel: boolean } }).permissions.create_channel, true);
  const created = await f.call('dan', '/channels', { name: '內圈專案', visibility: 'private', member_ids: [f.ids.erin] });
  assert.equal(created.status, 201, created.text);
  const channel = channelRecord.parse(created.json);
  assert.equal(channel.created_by, f.ids.dan);
  for (const who of ['erin', 'gus']) {
    assert.equal((await f.call(who, '/channels', { name: '不行-' + who, visibility: 'public', member_ids: [] })).status, 403);
  }
  // Row level security agrees with OpenFGA: an outer member cannot insert a channel row directly either.
  await assert.rejects(db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${f.tenantId}, true), set_config('app.user_id', ${f.ids.erin}, true)`.execute(tx);
    await sql`insert into channels (id, tenant_id, name, visibility, created_by)
      values (${'chn_' + randomUUID()}, ${f.tenantId}, '直接寫入', 'public', ${f.ids.erin})`.execute(tx);
  }), { code: '42501' });
});

void test('(6) 權 4, the admin\'s downgrade applies at once and tells the person and every core member', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'core', newbie: 'core', dan: 'inner' }, ['newbie']);
  assert.equal((await f.call('carol', tierPath(f, 'bob'), { tier: 'inner' }, 'PUT')).status, 403, 'core, not the admin');
  const lowered = await f.call('alice', tierPath(f, 'bob'), { tier: 'inner' }, 'PUT');
  assert.equal(lowered.status, 200, lowered.text);
  assert.equal(await f.tierOf('bob'), 'inner');
  assert.deepEqual(await f.noticed('調整為'), ['alice', 'bob', 'carol', 'newbie']);
  assert.equal((await f.call('carol', '/members/' + f.ids.alice, undefined, 'DELETE')).status, 403, 'nobody removes the admin');
  const removal = await f.call('alice', '/members/' + f.ids.carol, undefined, 'DELETE');
  assert.equal(removal.status, 204, removal.text);
  assert.deepEqual(await f.noticed('移出工作區'), ['alice', 'newbie']);
});

void test('(8) 權 19: a request without a level follows the agent position (更外圈 → 公開)', async () => {
  const f = await fixture({ alice: 'core' });
  const guestAgent = agentDetail.parse((await f.teamAgent('alice', { position: 'guest' })).json);
  const outerAgent = agentDetail.parse((await f.teamAgent('alice', { position: 'outer' })).json);
  const levelOf = async (agentId: string, extra: object = {}) => {
    const sent = await f.call('alice', agentApiPaths.agentDm(agentId).slice('/api'.length), { body: '請整理公告', ...extra });
    assert.equal(sent.status, 201, sent.text);
    return staffRequestResult.parse(sent.json).task?.handoff.data_level;
  };
  assert.equal(await levelOf(guestAgent.id), 'public', 'before: 內部, which an agent at 更外圈 refused');
  assert.equal(await levelOf(outerAgent.id), 'internal');
  assert.equal(await levelOf(outerAgent.id, { data_level: 'public' }), 'public', 'an explicit level still wins');
  // Through 幕僚 with an @ mention too.
  const viaStaff = await f.call('alice', '/staff/requests', { body: `@[${guestAgent.name}](${guestAgent.id}) 請整理公告` });
  assert.equal(viaStaff.status, 201, viaStaff.text);
  assert.equal(staffRequestResult.parse(viaStaff.json).tasks[0]?.handoff.data_level, 'public');
});

void test('(9) 權 12: exception list, exclusion list and 「更外圈可提問」 changes are audited and told to the other core members', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'core', dan: 'inner', erin: 'outer' });
  const agent = agentDetail.parse((await f.teamAgent('alice', { position: 'core' })).json);
  // Created above outer: a promotion request, which is not a list change.
  assert.deepEqual(await f.noticed('例外名單'), []);
  const path = '/agents/' + agent.id;
  const granted = await f.call('alice', path, { grants: [{ subject: 'user', user_id: f.ids.erin, level: 'assign' }] }, 'PATCH');
  assert.equal(granted.status, 200, granted.text);
  assert.deepEqual(await f.noticed('例外名單（可交辦／可提問）'), ['bob', 'carol']);
  const excluded = await f.call('bob', path, { excluded: [{ subject: 'user', user_id: f.ids.dan }] }, 'PATCH');
  assert.equal(excluded.status, 200, excluded.text);
  assert.deepEqual(await f.noticed('排除名單'), ['alice', 'carol']);
  const opened = await f.call('alice', path, { guest_ask: true }, 'PATCH');
  assert.equal(opened.status, 200, opened.text);
  assert.deepEqual(await f.noticed(`「${defaultTierLabels.guest}可提問」（已開啟）`), ['bob', 'carol']);
  // The same lists again: nothing changed, nobody is told again.
  assert.equal((await f.call('alice', path, { grants: [{ subject: 'user', user_id: f.ids.erin, level: 'assign' }] }, 'PATCH')).status, 200);
  assert.deepEqual(await f.noticed('例外名單（可交辦／可提問）'), ['bob', 'carol']);
  const records = await f.audits('agent.grants_changed');
  assert.equal(records.length, 4);
  assert.deepEqual(records[2]?.metadata, { grant_count: null, excluded_count: null, guest_ask_before: false, guest_ask_after: true });
  // The notice names the lists, never the people on them.
  const bodies = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId}
    and strpos(body, '公司 Agent') > 0`.execute(admin)).rows.map((row) => row.body);
  assert.ok(bodies.every((body) => !body.includes(f.ids.erin) && !body.includes('erin') && !body.includes('dan')));
});

void test('(10) 權 15 and 權 28: the only core member sets a high position directly; personal accounts may process every level', async () => {
  const f = await fixture({ alice: 'core', dan: 'inner' });
  const created = await f.teamAgent('alice', { position: 'core' });
  assert.equal(created.status, 201, created.text);
  const agent = agentDetail.parse(created.json);
  assert.equal(agent.position, 'core', 'no 409: there is no other core member to ask');
  assert.deepEqual((await f.audits('agent.position_changed')).map((row) => row.metadata),
    [{ position_before: null, position_after: 'core' }]);
  const lowered = await f.call('alice', '/agents/' + agent.id + '/position', { position: 'inner' }, 'PUT');
  assert.equal(lowered.status, 200, lowered.text);
  const raised = await f.call('alice', '/agents/' + agent.id + '/position', { position: 'core' }, 'PUT');
  assert.equal(raised.status, 200, raised.text);
  assert.equal(agentRecord.parse(raised.json).position, 'core');
  for (const level of ['public', 'internal', 'confidential', 'secret'] as const) assert.equal(aiMayProcess(level, 'personal'), true);
});

// ---- Knowledge base items: one workspace, one local vault, Alice's Bridge syncs. -----------------------------------
void test('(4)(5)(7) knowledge base: nobody reads a new folder until it is set; a removed member\'s shares end; unmatched share names are reported', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', dan: 'inner', erin: 'outer' });
  const vault = mkdtempSync(join(tmpdir(), 's6p04-kb-'));
  try {
    const write = (path: string, text: string) => {
      mkdirSync(join(vault, path, '..'), { recursive: true });
      writeFileSync(join(vault, path), text);
    };
    const git = (args: string[]) => execFileSync('git', args, { cwd: vault, stdio: 'pipe' }).toString().trim();
    const doc = (level: string, share: string[], body: string) => '---\nclassification: ' + level + '\n'
      + (share.length > 0 ? 'share:\n' + share.map((entry) => "  - '" + entry + "'\n").join('') : '') + '---\n\n' + body + '\n';
    write('公開/公告.md', doc('公開', [], '# 公告\n\n週五下午茶。'));
    write('個人/筆記.md', doc('內部', ['user:' + f.ids.dan + '@example.test'], '# 筆記\n\nerin 的個人筆記。'));
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'fixture@brain-ripple.test']);
    git(['config', 'user.name', 'S6p-04 test']);
    git(['add', '-A']);
    git(['commit', '-m', 'initial']);
    const paired = await f.call('alice', '/bridges', await confirmedPair((p, b) => f.call('alice', p, b), { device_name: '同步筆電' }));
    assert.equal(paired.status, 201, paired.text);
    const token = bridgePairResult.parse(paired.json).token;
    const created = await f.call('alice', '/kb/sources', {
      name: '測試知識庫', repo: 'example/kb-test', sync_user_id: f.ids.alice, interval_minutes: 60,
    });
    assert.equal(created.status, 201, created.text);
    const sourceId = kbSourceRecord.parse(created.json).id;
    const syncOnce = async () => {
      const beat = await fetch('http://' + base + '/api/bridge/heartbeat', { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ accounts: [], running_task_ids: [] }) });
      assert.equal(beat.status, 200);
      const triggered = await f.call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST');
      assert.equal(triggered.status, 202, triggered.text);
      await kb.sweep(15);
      assert.equal(await syncKnowledgeOnce('http://' + base, token, AbortSignal.timeout(15_000), vault), true);
    };
    const docId = async (path: string) => (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${f.tenantId}
      and path = ${path}`.execute(admin)).rows[0]?.id ?? '';
    const reads = async (who: string, path: string) => (await f.call(who, '/kb/docs/' + await docId(path))).status === 200;
    const setSpace = async (folder: string, setting: object) => {
      const set = await saveSpace((path, body, method) => f.call('alice', path, body, method), sourceId, { ...setting, folder });
      assert.equal(set.status, 200, set.text);
    };

    await syncOnce();
    assert.equal(await reads('alice', '公開/公告.md'), false, 'not the core tier either');
    assert.equal(await reads('dan', '公開/公告.md'), false, 'inner does not read a new folder yet');
    assert.equal(await reads('erin', '公開/公告.md'), false);
    const spacesOf = async () => kbSpaceList.parse((await f.call('alice', '/kb/sources/' + sourceId + '/spaces')).json).items;
    assert.deepEqual((await spacesOf()).map((space) => [space.folder, space.classification, space.awaiting_setup]).sort(),
      [['公開', 'secret', true], ['個人', 'secret', true]].sort());
    const firstRun = kbSyncRunList.parse((await f.call('alice', '/kb/sources/' + sourceId + '/runs')).json).items[0];
    assert.deepEqual([...(firstRun.new_folders ?? [])].sort(), ['公開', '個人'].sort());
    const spaceInTree = async () => kbTree.parse((await f.call('alice', '/kb/tree')).json).items.find((item) => item.space === '公開');
    assert.equal(await spaceInTree(), undefined);
    const sourceView = async (who: string) => kbSourceList.parse((await f.call(who, '/kb/sources')).json).items
      .find((item) => item.id === sourceId);
    const pageOf = async (path: string) => kbDocDetail.parse((await f.call('alice', '/kb/docs/' + await docId(path))).json);
    const hitOf = async (q: string) => kbSearchResult.parse((await f.call('alice', '/kb/search?q=' + encodeURIComponent(q))).json)
      .items.at(0)?.doc;
    assert.equal(await hitOf('下午茶'), undefined);
    assert.deepEqual([...((await sourceView('alice'))?.awaiting_setup_folders ?? [])].sort(), ['公開', '個人'].sort());
    await setSpace('公開', { kind: 'tenant', classification: null });
    assert.equal((await pageOf('公開/公告.md')).awaiting_setup, false);
    assert.equal((await hitOf('下午茶'))?.awaiting_setup, false);
    assert.deepEqual((await sourceView('alice'))?.awaiting_setup_folders, ['個人']);
    assert.equal(await reads('erin', '公開/公告.md'), true, 'once set, the document level decides');
    const treeAfter = await spaceInTree();
    assert.equal(treeAfter?.awaiting_setup, false);
    assert.equal(treeAfter.docs[0].data_level, 'public', 'back to the level the document declares (公開)');
    assert.equal((await spacesOf()).find((space) => space.folder === '公開')?.awaiting_setup, false);

    await setSpace('個人', { kind: 'personal', owner_id: f.ids.erin, classification: null });
    assert.equal(await reads('dan', '個人/筆記.md'), true);
    const removed = await f.call('alice', '/members/' + f.ids.erin, undefined, 'DELETE');
    assert.equal(removed.status, 204, removed.text);
    assert.equal(await reads('dan', '個人/筆記.md'), false, 'the share ended with the removal');
    assert.equal(Number((await sql<{ n: string }>`select count(*) as n from kb_doc_shares where tenant_id = ${f.tenantId}`
      .execute(admin)).rows[0]?.n), 0);
    write('個人/筆記.md', doc('內部', ['user:' + f.ids.dan + '@example.test'], '# 筆記\n\nerin 的個人筆記，改過。'));
    git(['commit', '-am', 'edit the personal note']);
    await syncOnce();
    assert.equal(await reads('dan', '個人/筆記.md'), false, 'a later sync does not bring the share back');
    assert.deepEqual(kbSyncRunList.parse((await f.call('alice', '/kb/sources/' + sourceId + '/runs')).json).items[0]?.new_folders, [],
      'a folder is new only once');
    assert.equal(await reads('alice', '個人/筆記.md'), false, 'frozen: core does not read it either');

    write('公開/錯名.md', doc('公開', ['user:nobody@example.test', '#不存在的頻道', 'user:' + f.ids.dan + '@example.test'],
      '# 錯名\n\n分享寫錯了。'));
    write('頻道/會議.md', doc('內部', [], '# 會議\n\n只有頻道成員看得到的會議紀錄。'));
    git(['add', '-A']);
    git(['commit', '-m', 'a misspelled share']);
    await syncOnce();
    const runs = kbSyncRunList.parse((await f.call('alice', '/kb/sources/' + sourceId + '/runs')).json).items;
    assert.deepEqual(runs[0]?.unresolved_shares, [{ path: '公開/錯名.md', names: ['user:nobody@example.test', '#不存在的頻道'] }]);
    assert.equal((await f.call('dan', '/kb/sources/' + sourceId + '/runs')).status, 403, 'the run list is for core');
    assert.equal(await reads('dan', '公開/錯名.md'), true, 'the names that matched still work');
    assert.deepEqual(await f.noticed('公開/錯名.md：user:nobody@example.test、#不存在的頻道'), ['alice', 'bob']);
    await setSpace('頻道', { kind: 'channel', channel_id: await f.channel('alice'), classification: null });
    assert.equal(await reads('bob', '頻道/會議.md'), false, 'Bob (core) is not in the channel');
    write('公開/公告.md', doc('公開', [], '# 公告\n\n週五下午茶，改到四點。'));
    write('公開/錯名.md', doc('公開', ['user:nobody@example.test', '#不存在的頻道'], '# 錯名\n\n分享還是寫錯。'));
    write('頻道/會議.md', doc('內部', ['user:ghost@example.test'], '# 會議\n\n只有頻道成員看得到的會議紀錄。'));
    git(['commit', '-am', 'same wrong names, and one in the channel space']);
    await syncOnce();
    assert.deepEqual(await f.noticed('公開/錯名.md'), ['alice', 'bob'], 'the same wrong names are not told again');
    assert.deepEqual(await f.noticed('頻道/會議.md'), ['alice'], 'only the channel member hears about it');
    const listedFor = async (who: string) => kbSyncRunList.parse((await f.call(who, '/kb/sources/' + sourceId + '/runs')).json)
      .items[0]?.unresolved_shares?.map((item) => item.path).sort();
    assert.deepEqual(await listedFor('alice'), ['公開/錯名.md', '頻道/會議.md'].sort());
    assert.deepEqual(await listedFor('bob'), ['公開/錯名.md'], 'the run hides the channel document from Bob');

    await syncOnce();
    assert.deepEqual(kbSyncRunList.parse((await f.call('alice', '/kb/sources/' + sourceId + '/runs')).json).items[0]
      ?.unresolved_shares, [], 'control: the run with no changes lists nothing');
    const misnamed = await docId('公開/錯名.md');
    const meeting = await docId('頻道/會議.md');
    assert.deepEqual((await sourceView('alice'))?.unresolved_shares, [
      { doc_id: misnamed, path: '公開/錯名.md', names: ['user:nobody@example.test', '#不存在的頻道'] },
      { doc_id: meeting, path: '頻道/會議.md', names: ['user:ghost@example.test'] },
    ]);
    assert.deepEqual((await sourceView('bob'))?.unresolved_shares,
      [{ doc_id: misnamed, path: '公開/錯名.md', names: ['user:nobody@example.test', '#不存在的頻道'] }],
      'the source hides the channel document from Bob too');
    assert.equal((await f.call('dan', '/kb/sources')).status, 403, 'the source list is for core');
    // Fixed in the vault: gone from the source at the next sync.
    write('公開/錯名.md', doc('公開', [], '# 錯名\n\n分享改好了。'));
    git(['commit', '-am', 'fix the share names']);
    await syncOnce();
    assert.deepEqual((await sourceView('alice'))?.unresolved_shares?.map((item) => item.path), ['頻道/會議.md']);

    const ranBefore = kbSyncRunList.parse((await f.call('alice', '/kb/sources/' + sourceId + '/runs')).json).items;
    assert.ok(ranBefore.some((item) => item.unresolved_shares?.some((share) => share.path === '頻道/會議.md')),
      'control: a run lists it before the pattern');
    assert.equal((await f.call('alice', '/kb/exclude', { patterns: ['頻道/*'] }, 'PUT')).status, 200);
    assert.deepEqual((await sourceView('alice'))?.unresolved_shares, []);
    const ranAfter = kbSyncRunList.parse((await f.call('alice', '/kb/sources/' + sourceId + '/runs')).json).items;
    assert.ok(!ranAfter.some((item) => item.unresolved_shares?.some((share) => share.path === '頻道/會議.md')),
      'no run lists the excluded document');
    write('頻道/會議.md', doc('內部', ['user:ghost2@example.test'], '# 會議\n\n只有頻道成員看得到的會議紀錄。'));
    git(['commit', '-am', 'a new wrong name on an excluded document']);
    await syncOnce();
    assert.deepEqual(await f.noticed('ghost2@example.test'), [], 'nobody hears about an excluded document');
    assert.deepEqual((await sourceView('alice'))?.unresolved_shares, []);

    write('公開/中途.md', doc('公開', ['user:ghost3@example.test'], '# 中途\n\n同步到一半才排除。'));
    git(['add', '-A']);
    git(['commit', '-m', 'a wrong name on a document excluded mid-sync']);
    const realFetch = globalThis.fetch;
    let fired = 0;
    globalThis.fetch = async (input, init) => {
      if ((input instanceof Request ? input.url : input instanceof URL ? input.href : input).endsWith('/complete') && fired++ === 0) {
        assert.equal((await f.call('alice', '/kb/exclude', { patterns: ['頻道/*', '公開/中途*'] }, 'PUT')).status, 200);
      }
      return realFetch(input, init);
    };
    try { await syncOnce(); } finally { globalThis.fetch = realFetch; }
    assert.equal(fired, 1, 'control: the pattern went in between the last batch and complete');
    assert.ok(await docId('公開/中途.md'), 'control: the sync stored the file before the pattern');
    assert.deepEqual(await f.noticed('ghost3@example.test'), [], 'nobody hears about a document excluded mid-sync');
    assert.deepEqual((await sourceView('alice'))?.unresolved_shares, []);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

void test('found while testing (1): the background sweep keeps a pending agent promotion and voids people\'s old requests', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', dan: 'inner' });
  const created = await f.teamAgent('alice', { position: 'inner' });
  assert.equal(created.status, 201, created.text);
  const agent = agentDetail.parse(created.json);
  const pending = (await sql<{ id: string; status: string }>`select id, status from core_tier_changes
    where tenant_id = ${f.tenantId} and target_id = ${agent.id}`.execute(admin)).rows;
  assert.deepEqual(pending.map((row) => row.status), ['pending_confirmation']);
  const legacy = 'tch_' + randomUUID().replaceAll('-', '');
  await sql`insert into core_tier_changes (id, tenant_id, target_id, requested_by, kind, status, effective_at)
    values (${legacy}, ${f.tenantId}, ${f.ids.bob}, ${f.ids.alice}, 'remove', 'cooling_down',
      clock_timestamp() - interval '1 second')`.execute(admin);
  await tierChanges.sweep();
  const after = (await sql<{ id: string; status: string }>`select id, status from core_tier_changes
    where tenant_id = ${f.tenantId}`.execute(admin)).rows;
  assert.equal(after.find((row) => row.id === legacy)?.status, 'void', 'voided, never applied');
  assert.equal(await f.tierOf('bob'), 'core');
  assert.equal(after.find((row) => row.id === pending[0]?.id)?.status, 'pending_confirmation');
});
