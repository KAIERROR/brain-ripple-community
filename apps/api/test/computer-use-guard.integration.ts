import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths, agentPauseCreated } from '@brain-ripple/contracts/a2a';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { scheduleRecord } from '@brain-ripple/contracts/schedules';
import { tableDetail } from '@brain-ripple/contracts/tables';
import { skillApiPaths, skillRecord } from '@brain-ripple/contracts/skills';
import { d1ReviewPaths } from '@brain-ripple/contracts/agents';
import { channelRecord, dmMessageRecord, dmRecord } from '@brain-ripple/contracts/chat';
import { aiExcludeApiPath, aiExcludeSettings, kbApiPaths } from '@brain-ripple/contracts/kb';
import { memoryApiPaths, memoryList, memoryRecord } from '@brain-ripple/contracts/memory';
import { orgUnitRoutes } from '@brain-ripple/contracts/org-units';
import { promotionApiPaths, promotionResult } from '@brain-ripple/contracts/promotions';
import { computerUseMayRun } from '../src/computer-use-guard.ts';
import { withSession } from '../src/db.ts';
import {
  admin, agent, api, bridgeCall, call, claim, db, expectError, fixtures, people, personal, run, send, sync, tenantId, unique,
} from './dm-world.ts';
import { openSpaces, setUpFolder } from './kb-space-fixture.ts';
import { confirmedPair } from './pair-confirmed.ts';

const refused = (promise: ReturnType<typeof call>) => expectError(promise, 400, computerUseRunningText);
const ok = async (promise: ReturnType<typeof call>, status = 200) => {
  const { status: got, json } = await promise;
  assert.equal(got, status, JSON.stringify(json));
  return json;
};
const skillMd = (name: string, body = '用條列整理會議重點。') => '---\nname: ' + name + '\ndescription: 測試用技能\n---\n\n' + body + '\n';

/** Alice's Mac with Computer Use on, and a local run of hers claimed on it: from here her Computer Use may run. */
async function running(t: TestContext) {
  const { publicKey } = generateKeyPairSync('ed25519');
  const desktopKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const { bridge, token } = bridgePairResult.parse(await ok(call('alice', '/bridges', await confirmedPair((p, b) => call('alice', p, b), { device_name: unique('Mac'), desktop_key: desktopKey })), 201));
  t.after(() => call('alice', '/bridges/' + bridge.id, undefined, 'DELETE'));
  await ok(bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true }));
  const sent = await send('alice', fixtures.alicesOwn.id, unique('操作 App'));
  assert.equal((await claim(token, sent.task.id)).local, true);
  const seen = await sql<{ computer_use_seen: boolean }>`select computer_use_seen from agent_tasks where id = ${sent.task.id}`.execute(admin);
  assert.equal(seen.rows[0].computer_use_seen, true);
  return {
    token,
    taskId: sent.task.id,
    /** Ends it for this test without the 10 seconds a stopped run still counts (computer-use-guard.ts). */
    async stop() {
      await call('alice', '/tasks/' + sent.task.id + '/cancel', {});
      await sql`update agent_tasks set computer_use_seen = false where id = ${sent.task.id}`.execute(admin);
    },
  };
}

void test('while Computer Use may run, schedules, prompts, skills, levels, members and pairing that open access wait', async (t) => {
  // Before the run: an Agent whose webhook schedule acts at A1, one with no such schedule, a skill on each, a room.
  const acting = await agent('alice', 'personal');
  const quiet = await agent('alice', 'personal');
  const schedule = scheduleRecord.parse(await ok(call('alice', '/schedules', {
    agent_id: acting.id, title: unique('每天整理'), instructions: '整理收件匣', trigger: { kind: 'webhook' }, action_level: 'A1',
  }), 201));
  const createSkill = async (agentId: string) => {
    const skill = skillRecord.parse(await ok(call('alice', api(skillApiPaths.list), { skill_md: skillMd(unique('週報')) }), 201));
    await ok(call('alice', api(skillApiPaths.install(skill.id)), { agent_ids: [agentId] }, 'PUT'));
    return skill;
  };
  const actingSkill = await createSkill(acting.id);
  const quietSkill = await createSkill(quiet.id);
  const room = channelRecord.parse(await ok(call('alice', '/channels', { name: unique('room'), visibility: 'private', member_ids: [] }), 201));
  const franksRoom = channelRecord.parse(await ok(call('frank', '/channels', { name: unique('room'), visibility: 'public', member_ids: [] }), 201));

  const work = await running(t);
  try {
    // Schedules: a new one above A0, a webhook token for one above A0, and any edit that is not a rename, a switch-off or
    // a lower level.
    const create = (level: string) => call('alice', '/schedules', {
      agent_id: quiet.id, title: unique('新排程'), instructions: '做事', trigger: { kind: 'webhook' }, action_level: level });
    await refused(create('A1'));
    await ok(create('A0'), 201);
    const patch = (body: object) => call('alice', '/schedules/' + schedule.id, body, 'PATCH');
    await refused(patch({ instructions: '改寫的指示' }));
    await refused(patch({ action_level: 'A2' }));
    await refused(call('alice', '/schedules/' + schedule.id + '/webhook-token', {}));
    await ok(patch({ title: unique('改名') }));
    await ok(patch({ enabled: false }));
    await refused(patch({ enabled: true }));

    // What an Agent with such a schedule is told: its prompt, a new version of its skill, a skill put on it.
    await refused(call('alice', '/agents/' + acting.id, { system_prompt: '你是改過的 Agent。' }, 'PATCH'));
    await ok(call('alice', '/agents/' + quiet.id, { system_prompt: '你是改過的 Agent。' }, 'PATCH'));
    await refused(call('alice', api(skillApiPaths.skill(actingSkill.id)), { skill_md: skillMd(actingSkill.name, '第二版') }, 'PUT'));
    await ok(call('alice', api(skillApiPaths.skill(quietSkill.id)), { skill_md: skillMd(quietSkill.name, '第二版') }, 'PUT'));
    await refused(call('alice', api(skillApiPaths.restore(actingSkill.id)), { version: 1 }));
    await refused(call('alice', api(skillApiPaths.install(quietSkill.id)), { agent_ids: [quiet.id, acting.id] }, 'PUT'));
    const stored = await sql<{ body: string }>`select body from skills where id = ${actingSkill.id}`.execute(admin);
    assert.ok(!stored.rows[0].body.includes('第二版'), 'the refused version was not written');

    // Lowered to A0, the schedule no longer acts without asking: its Agent's prompt may change again.
    await ok(patch({ action_level: 'A0' }));
    await ok(call('alice', '/agents/' + acting.id, { system_prompt: '你是改過的 Agent。' }, 'PATCH'));

    // A 幕僚 request above the level it gets by itself, a tier raise, someone else into a room, a second Mac.
    await refused(call('alice', '/staff/requests', { body: '幫我整理', action_level: 'A2' }));
    await refused(call('alice', '/members/' + people.frank.id + '/tier', { tier: 'core' }, 'PUT'));
    const tier = await sql<{ tier: string }>`select tier from member_tiers where user_id = ${people.frank.id}`.execute(admin);
    assert.equal(tier.rows[0]?.tier, 'inner', 'the refused raise was not written');
    await refused(call('alice', '/channels/' + room.id + '/members', { user_id: people.carol.id }));
    // A new room with someone else in it, the same as putting them into one. Only herself in it passes.
    const crowded = unique('room');
    await refused(call('alice', '/channels', { name: crowded, visibility: 'private', member_ids: [people.carol.id] }));
    const madeRoom = await sql`select 1 from channels where tenant_id = ${tenantId} and name = ${crowded}`.execute(admin);
    assert.equal(madeRoom.rows.length, 0, 'the refused room was not written');
    await ok(call('alice', '/channels', { name: unique('room'), visibility: 'private', member_ids: [people.alice.id] }), 201);
    await refused(call('alice', '/bridges/confirmations', { device_name: unique('Mac') }));
    await refused(call('alice', '/bridges', { device_name: unique('Mac'), confirmation: { id: 'bpr_none', secret: 'x'.repeat(43) } }));
    // Joining a public channel herself opens nothing to anyone else.
    await ok(call('alice', '/channels/' + franksRoom.id + '/members', { user_id: people.alice.id }), 201);
  } finally {
    await work.stop();
  }

  // Once it stops, the same changes go through.
  await ok(call('alice', '/schedules/' + schedule.id + '/webhook-token', {}), 201);
  const added = await call('alice', '/channels/' + room.id + '/members', { user_id: people.carol.id });
  assert.ok(added.status === 200 || added.status === 201, JSON.stringify(added.json));
  await ok(call('alice', '/channels', { name: unique('room'), visibility: 'private', member_ids: [people.carol.id] }), 201);
});

void test('while Computer Use may run, a skill on an Agent whose schedule acts above A0 is not deleted; other skills are', async (t) => {
  const acting = await agent('alice', 'personal');
  const quiet = await agent('alice', 'personal');
  // Switched off it still counts: it can be switched on again after the skill is gone.
  const schedule = scheduleRecord.parse(await ok(call('alice', '/schedules', {
    agent_id: acting.id, title: unique('每天整理'), instructions: '整理收件匣', trigger: { kind: 'webhook' }, action_level: 'A1',
  }), 201));
  await ok(call('alice', '/schedules/' + schedule.id, { enabled: false }, 'PATCH'));
  const createSkill = async (agentIds: string[]) => {
    const skill = skillRecord.parse(await ok(call('alice', api(skillApiPaths.list), { skill_md: skillMd(unique('週報')) }), 201));
    if (agentIds.length) await ok(call('alice', api(skillApiPaths.install(skill.id)), { agent_ids: agentIds }, 'PUT'));
    return skill.id;
  };
  const actingSkill = await createSkill([quiet.id, acting.id]);
  const quietSkill = await createSkill([quiet.id]);
  const looseSkill = await createSkill([]);
  const remove = (id: string) => call('alice', api(skillApiPaths.skill(id)), undefined, 'DELETE');
  const state = async (id: string) => ({
    skill: (await sql`select * from skills where id = ${id}`.execute(admin)).rows,
    installed: (await sql`select * from agent_skills where skill_id = ${id} order by agent_id`.execute(admin)).rows,
    records: (await sql<{ action: string }>`select action from audit_records where tenant_id = ${tenantId} and object_id = ${id}
      order by seq`.execute(admin)).rows.map((row) => row.action),
  });
  const deleted = async (id: string) => {
    const now = await state(id);
    assert.deepEqual([now.skill, now.installed, now.records.at(-1)], [[], [], 'skill.deleted']);
  };
  const before = await state(actingSkill);
  assert.deepEqual([before.skill.length, before.installed.length], [1, 2]);

  const work = await running(t);
  try {
    await refused(remove(actingSkill));
    assert.deepEqual(await state(actingSkill), before, 'the skill, where it is installed and its records stay');
    await ok(remove(quietSkill), 204);
    await deleted(quietSkill);
    await ok(remove(looseSkill), 204);
    await deleted(looseSkill);

    // Stopped: it still waits for 10 seconds, then the skill goes.
    await ok(call('alice', '/tasks/' + work.taskId + '/cancel', {}));
    const endedAgo = (seconds: number) => sql`update agent_tasks set finished_at = clock_timestamp() - make_interval(secs => ${seconds})
      where id = ${work.taskId}`.execute(admin);
    await endedAgo(8);
    await refused(remove(actingSkill));
    assert.deepEqual(await state(actingSkill), before);
    await endedAgo(11);
    await ok(remove(actingSkill), 204);
    await deleted(actingSkill);
  } finally {
    await work.stop();
  }
});

void test('while Computer Use may run, a schedule above A0 is not test-run, on, off or completed; one at A0 is', async (t) => {
  const acting = await agent('alice', 'personal');
  const create = async (level: string, completion: object = { kind: 'never' }) => scheduleRecord.parse(await ok(call('alice', '/schedules', {
    agent_id: acting.id, title: unique('試跑'), instructions: '整理收件匣', trigger: { kind: 'webhook' }, action_level: level, completion,
  }), 201)).id;
  const on = await create('A1');
  const off = await create('A1');
  await ok(call('alice', '/schedules/' + off, { enabled: false }, 'PATCH'));
  const completed = await create('A1', { kind: 'after_runs', runs: 1 });
  await sql`update schedules set enabled = false, disabled_reason = 'completed', completed_at = now()
    where tenant_id = ${tenantId} and id = ${completed}`.execute(admin);
  const harmless = await create('A0');
  const waiting = [on, off, completed];
  const testRun = (id: string) => call('alice', '/schedules/' + id + '/test-run', undefined, 'POST');
  // Every run and task of this Agent: the only ones it has come from these schedules.
  const started = async () => ({
    runs: (await sql<{ schedule_id: string; task_id: string }>`select schedule_id, task_id from schedule_runs
      where tenant_id = ${tenantId} and schedule_id in (${sql.join([...waiting, harmless])}) order by schedule_id`.execute(admin)).rows,
    tasks: (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId} and agent_id = ${acting.id}`
      .execute(admin)).rows.map((row) => row.id),
  });

  const work = await running(t);
  try {
    for (const id of waiting) await refused(testRun(id));
    assert.deepEqual(await started(), { runs: [], tasks: [] }, 'no run and no task for a refused test run');
    await ok(testRun(harmless), 202);
    const first = await started();
    assert.deepEqual([first.runs.map((run) => run.schedule_id), first.tasks], [[harmless], [first.runs[0].task_id]]);

    // Stopped: they still wait for 10 seconds, then each one runs.
    await ok(call('alice', '/tasks/' + work.taskId + '/cancel', {}));
    const endedAgo = (seconds: number) => sql`update agent_tasks set finished_at = clock_timestamp() - make_interval(secs => ${seconds})
      where id = ${work.taskId}`.execute(admin);
    await endedAgo(8);
    for (const id of waiting) await refused(testRun(id));
    assert.deepEqual(await started(), first);
    await endedAgo(11);
    for (const id of waiting) await ok(testRun(id), 202);
    const last = await started();
    assert.deepEqual(last.runs.map((run) => run.schedule_id).sort(), [...waiting, harmless].sort());
    assert.equal(last.tasks.length, 4);
  } finally {
    // Nothing of this stays queued for the Mac of the next test.
    for (const id of (await started()).tasks) await call('alice', '/tasks/' + id + '/cancel', {});
    await work.stop();
  }
});

void test('while Computer Use may run, groups, units, an Agent\'s lists and AI exclude rules that let more in wait', async (t) => {
  // Before the run: a group and a project of Alice's, a team Agent Carol may ask and Erin may not use, and one exclude rule.
  const group = await ok(call('alice', '/groups', { name: unique('組'), member_ids: [] }), 201) as { id: string };
  const unit = await ok(call('alice', '/org-units', { kind: 'project', name: unique('專案') }), 201) as { id: string };
  const team = await agent('alice', 'team', [{ subject: 'user', user_id: people.carol.id, level: 'ask' }], 'inner');
  const lists = (body: object) => call('alice', '/agents/' + team.id, body, 'PATCH');
  await ok(lists({ excluded: [{ subject: 'user', user_id: people.erin.id }] }));
  // Two archived projects: one with that Agent in it, one with people only.
  const patchUnit = (id: string, body: object) => call('alice', '/org-units/' + id, body, 'PATCH');
  const archivedUnit = async (body: object) => {
    const made = await ok(call('alice', '/org-units', { kind: 'project', name: unique('專案'), ...body }), 201) as { id: string };
    await ok(patchUnit(made.id, { archived: true }));
    return made.id;
  };
  const shelved = await archivedUnit({ agent_ids: [team.id] });
  const shelvedPeople = await archivedUnit({ member_ids: [people.carol.id] });
  const unitState = async (id: string) => ({
    archived: (await sql<{ archived: boolean }>`select archived from org_units where id = ${id}`.execute(admin)).rows[0].archived,
    records: (await sql`select from audit_records where tenant_id = ${tenantId} and object_id = ${id}
      and action = 'org_unit.unarchived'`.execute(admin)).rows.length,
  });
  const rule = '*.cu-guard-' + run.slice(0, 6) + '-*';
  const exclude = (patterns: string[]) => call('alice', api(aiExcludeApiPath), { patterns }, 'PUT');
  const kept = aiExcludeSettings.parse(await ok(call('alice', api(aiExcludeApiPath)))).patterns;
  await ok(exclude([...kept, rule]));
  t.after(() => exclude(kept));

  const work = await running(t);
  try {
    // Someone new in a group or a unit.
    await refused(call('alice', '/groups/' + group.id + '/members', { user_id: people.carol.id }));
    // A new group with someone in it, the same as putting them into one, also with only herself: a group lets its members
    // use the Agents it is given to. An empty one passes.
    const crowded = unique('組'), herOwn = unique('組');
    await refused(call('alice', '/groups', { name: crowded, member_ids: [people.carol.id] }));
    await refused(call('alice', '/groups', { name: herOwn, member_ids: [people.alice.id] }));
    const madeGroup = await sql`select 1 from groups where tenant_id = ${tenantId} and name in (${crowded}, ${herOwn})`.execute(admin);
    assert.equal(madeGroup.rows.length, 0, 'the refused groups were not written');
    await ok(call('alice', '/groups', { name: unique('組'), member_ids: [] }), 201);
    await refused(call('alice', api(orgUnitRoutes.members(unit.id)), { member_kind: 'user', member_id: people.carol.id }));
    // A new unit with a company Agent in it: its Agents may pass work to each other. One with someone else in it as a
    // member puts them in the unit's new private channel, the same as a new room. Only herself passes. (Someone else as
    // its lead: the next test.)
    const withAgent = unique('專案'), withCarol = unique('專案');
    await refused(call('alice', '/org-units', { kind: 'project', name: withAgent, agent_ids: [team.id] }));
    await refused(call('alice', '/org-units', { kind: 'project', name: withCarol, member_ids: [people.carol.id] }));
    const made = await sql`select name from org_units where tenant_id = ${tenantId}
      and name in (${withAgent}, ${withCarol})`.execute(admin);
    assert.equal(made.rows.length, 0, 'the refused units were not written');
    const rooms = await sql`select name from channels where tenant_id = ${tenantId}
      and name in (${withAgent}, ${withCarol})`.execute(admin);
    assert.equal(rooms.rows.length, 0, 'nor their channels');
    await ok(call('alice', '/org-units', { kind: 'project', name: unique('專案'), member_ids: [people.alice.id] }), 201);
    // Back from the archive, the Agents of a unit may pass work to each other again. A rename, an archive and a unit with
    // people only pass.
    await refused(patchUnit(shelved, { archived: false }));
    assert.deepEqual(await unitState(shelved), { archived: true, records: 0 }, 'the refused unarchive wrote nothing');
    await ok(patchUnit(shelved, { name: unique('專案') }));
    await ok(patchUnit(shelvedPeople, { archived: false }));
    assert.deepEqual(await unitState(shelvedPeople), { archived: false, records: 1 });
    await ok(patchUnit(shelvedPeople, { archived: true }));
    // An Agent's lists: a grant raised, an exclusion taken away, guests let in. A grant taken away, an exclusion added pass.
    await refused(lists({ grants: [{ subject: 'user', user_id: people.carol.id, level: 'assign' }] }));
    await refused(lists({ grants: [{ subject: 'user', user_id: people.carol.id, level: 'ask' },
      { subject: 'user', user_id: people.frank.id, level: 'ask' }] }));
    await refused(lists({ excluded: [] }));
    await refused(lists({ guest_ask: true }));
    const grants = await sql<{ level: string }>`select level from agent_grants where agent_id = ${team.id} and subject_id = ${people.carol.id}`
      .execute(admin);
    assert.deepEqual(grants.rows.map((row) => row.level), ['ask'], 'the refused raise was not written');
    await ok(lists({ excluded: [{ subject: 'user', user_id: people.erin.id }, { subject: 'user', user_id: people.gina.id }] }));
    await ok(lists({ grants: [] }));
    // AI exclude rules: one taken away lets Agents read more and waits; one more passes.
    await refused(exclude(kept));
    await ok(exclude([...kept, rule, rule + '.bak']));
  } finally {
    await work.stop();
  }

  await ok(call('alice', '/groups/' + group.id + '/members', { user_id: people.carol.id }), 201);
  await ok(call('alice', '/groups', { name: unique('組'), member_ids: [people.carol.id] }), 201);
  await ok(call('alice', '/org-units', { kind: 'project', name: unique('專案'), agent_ids: [team.id] }), 201);
  await ok(call('alice', '/org-units', { kind: 'project', name: unique('專案'), member_ids: [people.carol.id] }), 201);
  await ok(patchUnit(shelved, { archived: false }));
  assert.deepEqual(await unitState(shelved), { archived: false, records: 1 });
  await ok(lists({ excluded: [] }));
});

void test('while Computer Use may run, a new unit led by someone else waits, also with nobody else in it; one she leads herself does not', async (t) => {
  // The lead is put in the unit's new private channel like a member: who counts is everyone but the caller, not everyone
  // but the lead.
  const units = async (...names: string[]) => (await sql`select name from org_units where tenant_id = ${tenantId}
    and name in (${sql.join(names)})`.execute(admin)).rows.length;
  const rooms = async (...names: string[]) => (await sql`select name from channels where tenant_id = ${tenantId}
    and name in (${sql.join(names)})`.execute(admin)).rows.length;
  const ledByCarol = unique('專案'), ledByCarolWithAlice = unique('專案');
  const work = await running(t);
  try {
    await refused(call('alice', '/org-units', { kind: 'project', name: ledByCarol, lead_user_id: people.carol.id }));
    await refused(call('alice', '/org-units', { kind: 'project', name: ledByCarolWithAlice, lead_user_id: people.carol.id,
      member_ids: [people.alice.id] }));
    assert.equal(await units(ledByCarol, ledByCarolWithAlice), 0, 'the refused units were not written');
    assert.equal(await rooms(ledByCarol, ledByCarolWithAlice), 0, 'nor their channels');
    await ok(call('alice', '/org-units', { kind: 'project', name: unique('專案'), lead_user_id: people.alice.id }), 201);
  } finally {
    await work.stop();
  }

  await ok(call('alice', '/org-units', { kind: 'project', name: ledByCarol, lead_user_id: people.carol.id }), 201);
  assert.equal(await units(ledByCarol), 1);
});

/** Runs `write` in a transaction of its own and `request` behind it: the commit comes once the request waits for the row. */
async function behind(write: (tx: typeof admin) => Promise<unknown>, request: () => ReturnType<typeof call>) {
  const { pending } = await admin.transaction().execute(async (tx) => {
    const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0];
    await write(tx);
    const pending = request();
    for (let i = 0; i < 250; i++) {
      if ((await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length > 0) {
        return { pending };
      }
      await delay(20);
    }
    return assert.fail('the request did not wait for the row');
  });
  return pending;
}

void test('a unit archived a moment earlier stays archived: the unarchive behind it waits for Computer Use, a rename keeps it', async (t) => {
  const team = await agent('alice', 'team', [], 'inner');
  const { id } = await ok(call('alice', '/org-units', { kind: 'project', name: unique('專案'), agent_ids: [team.id] }), 201) as { id: string };
  const patchUnit = (body: object) => call('alice', '/org-units/' + id, body, 'PATCH');
  const setArchived = (archived: boolean) => (tx: typeof admin) => sql`update org_units set archived = ${archived} where id = ${id}`.execute(tx);
  const unit = async () => (await sql<{ name: string; archived: boolean }>`select name, archived from org_units where id = ${id}`
    .execute(admin)).rows[0];
  const before = await unit();

  const work = await running(t);
  try {
    await refused(behind(setArchived(true), () => patchUnit({ archived: false })));
    assert.deepEqual(await unit(), { ...before, archived: true }, 'the refused unarchive wrote nothing');
    await setArchived(false)(admin);
    const name = unique('專案');
    await ok(behind(setArchived(true), () => patchUnit({ name })));
    assert.deepEqual(await unit(), { name, archived: true }, 'the rename does not bring it back');
  } finally {
    await work.stop();
  }
});

void test('while Computer Use may run, nobody is taken out of a group that an Agent excludes; other groups do not wait', async (t) => {
  const newGroup = async () => (await ok(call('alice', '/groups', { name: unique('組'), member_ids: [people.carol.id, people.erin.id] }), 201) as { id: string }).id;
  const [shut, plain] = [await newGroup(), await newGroup()];
  const team = await agent('alice', 'team', [], 'inner');
  await ok(call('alice', '/agents/' + team.id, { excluded: [{ subject: 'group', group_id: shut }] }, 'PATCH'));
  const remove = (group: string, user: string) => call('alice', '/groups/' + group + '/members/' + user, undefined, 'DELETE');
  const state = async (group: string) => ({
    members: (await sql<{ user_id: string }>`select user_id from group_members where group_id = ${group}`.execute(admin)).rows
      .map((row) => row.user_id).sort(),
    records: (await sql`select from audit_records where tenant_id = ${tenantId} and object_id = ${group}
      and action = 'group.member_removed'`.execute(admin)).rows.length,
  });
  const both = [people.carol.id, people.erin.id].sort();

  const work = await running(t);
  try {
    await refused(remove(shut, people.carol.id));
    assert.deepEqual(await state(shut), { members: both, records: 0 }, 'the refused removal wrote nothing');
    await ok(remove(plain, people.carol.id));
    assert.deepEqual(await state(plain), { members: [people.erin.id], records: 1 });
  } finally {
    await work.stop();
  }

  await ok(remove(shut, people.carol.id));
  assert.deepEqual(await state(shut), { members: [people.erin.id], records: 1 });
  await ok(remove(plain, people.erin.id));
});

void test('while Computer Use may run, a DM upgrade, a knowledge space, a share and an access review wait', async (t) => {
  // Before the run: Bob asks to make a message of his DM with Alice a work item (twice), and a source with a folder for
  // one channel, Alice's own folder and a document of hers in it.
  const dm = dmRecord.parse(await ok(call('bob', '/dms', { user_id: people.alice.id }), 201));
  const ask = async () => {
    const message = dmMessageRecord.parse(await ok(call('bob', '/dms/' + dm.id + '/messages', { body: unique('私訊') }), 201));
    return promotionResult.parse(await ok(call('bob', api(promotionApiPaths.create), {
      source_kind: 'dm', dm_id: dm.id, message_ids: [message.id], target_kind: 'work_item', title: unique('升級'),
    }), 201)).promotion.id;
  };
  const waiting = await ask();
  const unwanted = await ask();
  const room = channelRecord.parse(await ok(call('alice', '/channels', { name: unique('room'), visibility: 'public', member_ids: [] }), 201));
  const source = 'kbs_' + randomBytes(12).toString('hex');
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${source}, ${tenantId}, 'Computer Use fixture', ${'fixture/cu-' + run}, 'main', ${people.alice.id}, 60, ${people.alice.id})`.execute(admin);
  const folder = async (name: string, kind: 'channel' | 'personal') => {
    const id = 'ksp_' + randomBytes(12).toString('hex');
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, channel_id, owner_id, classification, max_level,
        awaiting_setup)
      values (${id}, ${tenantId}, ${source}, ${name}, ${kind}, ${kind === 'channel' ? room.id : null},
        ${kind === 'personal' ? people.alice.id : null}, 'internal', ${kind === 'channel' ? 'secret' : null}, true)`.execute(admin);
    await openSpaces(admin, tenantId, [id]);
    await sync.markPendingCommitted(tenantId, { type: 'kb_space', id });
    assert.equal(await sync.flush(tenantId, [{ type: 'kb_space', id }]), true);
    return id;
  };
  await folder('頻道', 'channel');
  const own = await folder('個人', 'personal');
  // A folder the sync just found, as it stores one: the row already says whole company and secret, and nobody reads it
  // until a core member has set it up.
  const fresh = unique('資料夾');
  const freshId = 'ksp_' + randomBytes(12).toString('hex');
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
    values (${freshId}, ${tenantId}, ${source}, ${fresh}, 'tenant', 'secret', true)`.execute(admin);
  await sync.markPendingCommitted(tenantId, { type: 'kb_space', id: freshId });
  assert.equal(await sync.flush(tenantId, [{ type: 'kb_space', id: freshId }]), true);
  const setUp = async () => (await sql<{ awaiting: boolean; audited: number; told: number }>`select
      (select awaiting_setup from kb_spaces where id = ${freshId}) as awaiting,
      (select count(*)::int from audit_records where tenant_id = ${tenantId} and object_id = ${freshId}
        and action = 'kb.space_updated') as audited,
      (select count(*)::int from staff_messages where tenant_id = ${tenantId} and owner_id = ${people.bob.id}
        and strpos(body, ${fresh}) > 0) as told`.execute(admin)).rows[0];
  const doc = 'kbd_' + randomBytes(12).toString('hex');
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    values (${doc}, ${tenantId}, ${source}, ${own}, ${'個人/' + doc + '.md'}, '假資料', '假資料內文', 'internal', 'internal',
      ${'a'.repeat(40)})`.execute(admin);
  await sync.markPendingCommitted(tenantId, { type: 'kb_doc', id: doc });
  assert.equal(await sync.flush(tenantId, [{ type: 'kb_doc', id: doc }]), true);
  t.after(() => sql`delete from kb_sources where id = ${source}`.execute(admin));
  const space = (name: string, body: object) => call('alice', api(kbApiPaths.sourceSpaces(source)), { folder: name, ...body }, 'PUT');
  const stored = async () => (await sql<{ kind: string; classification: string | null }>`select kind, classification from kb_spaces
    where source_id = ${source} and folder = '頻道'`.execute(admin)).rows[0];
  // A share by @ needs Alice's own message in the room that names the document (else 404).
  await ok(call('alice', '/channels/' + room.id + '/messages', { topic: 't', body: unique('@ 文件'), refs: [{ type: 'doc', id: doc }] }), 201);
  const share = () => call('alice', '/refs/share', { conversation: { scope: 'channel', id: room.id }, doc_id: doc });
  const team = await agent('alice', 'team', [], 'inner');
  const review = async () => {
    const id = 'rvw_' + randomBytes(16).toString('hex');
    await sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level)
      values (${id}, ${tenantId}, ${team.id}, 'approve_grant', 'user', ${people.carol.id}, 'approve')`.execute(admin);
    return id;
  };
  const review1 = await review();
  // And a group of them: what the old grants gave Carol on an Agent the migration has not given a position yet.
  const old = await agent('alice', 'team', [], 'inner');
  await sql`update agents set position_tier = null where id = ${old.id}`.execute(admin);
  t.after(() => sql`update agents set position_tier = 'inner' where id = ${old.id}`.execute(admin));
  await sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level, rule, tier, group_key)
    values (${'rvw_' + randomBytes(16).toString('hex')}, ${tenantId}, ${old.id}, 'widened', 'user', ${people.carol.id}, 'ask',
      'outer_ask', 'outer', 'outer_ask:outer')`.execute(admin);
  const decideGroup = () => call('alice', api(d1ReviewPaths.decideGroup('outer_ask:outer')), { decision: 'confirm' });
  const decide = (id: string, decision: 'confirm' | 'drop') => call('alice', api(d1ReviewPaths.decide(id)), { decision });

  const work = await running(t);
  try {
    // The copy of a DM is confidential for core and inner to read: accepting waits, declining does not.
    await refused(call('alice', api(promotionApiPaths.accept(waiting)), {}));
    const items = await sql<{ status: string; result_object_id: string | null }>`select status, result_object_id
      from message_promotions where id = ${waiting}`.execute(admin);
    assert.deepEqual(items.rows, [{ status: 'pending', result_object_id: null }]);
    await ok(call('alice', api(promotionApiPaths.decline(unwanted)), {}));

    // A knowledge space: another kind, another channel, a lower level or none wait, also a move to Alice's own space
    // (she would read what the channel's people wrote). The same audience at the same level or a higher one passes.
    await refused(space('頻道', { kind: 'tenant', classification: 'secret' }));
    await refused(space('頻道', { kind: 'personal', owner_id: people.alice.id, classification: 'internal' }));
    await refused(space('頻道', { kind: 'channel', channel_id: fixtures.team.home_channel_id, classification: 'internal' }));
    await refused(space('頻道', { kind: 'channel', channel_id: room.id, classification: 'public' }));
    await refused(space('頻道', { kind: 'channel', channel_id: room.id, classification: null }));
    assert.deepEqual(await stored(), { kind: 'channel', classification: 'internal' }, 'nothing was written');
    await ok(space('頻道', { kind: 'channel', channel_id: room.id, classification: 'internal' }));
    await ok(space('頻道', { kind: 'channel', channel_id: room.id, classification: 'confidential' }));
    const ceiling = (level: string | null) => space('頻道', { kind: 'channel', channel_id: room.id,
      classification: 'confidential', max_level: level });
    await ok(ceiling('confidential'));
    await refused(ceiling('secret'));
    await refused(ceiling(null));
    await ok(ceiling('confidential'));
    const kept = await sql<{ max_level: string | null }>`select max_level from kb_spaces where source_id = ${source}
      and folder = '頻道'`.execute(admin);
    assert.deepEqual(kept.rows, [{ max_level: 'confidential' }], 'the refused ceilings were not written');

    // The first setting of a folder opens it, also when it repeats what the row says already.
    await refused(space(fresh, { kind: 'tenant', classification: 'secret' }));
    await refused(space(fresh, { kind: 'tenant', classification: 'secret', expect_awaiting: true }));
    assert.deepEqual(await setUp(), { awaiting: true, audited: 0, told: 0 }, 'the folder still waits, nobody was told');

    await refused(share());
    await refused(decide(review1, 'confirm'));
    const grants = await sql`select 1 from agent_grants where agent_id = ${team.id}`.execute(admin);
    assert.equal(grants.rows.length, 0, 'the refused review gave nothing');
    await ok(decide(review1, 'drop'));
    await refused(decideGroup());
  } finally {
    await work.stop();
  }

  await ok(call('alice', api(promotionApiPaths.accept(waiting)), {}));
  await ok(space('頻道', { kind: 'tenant', classification: 'internal', max_level: 'secret' }));
  // The first setting goes through a preview; kb-import-preview.integration.ts has the applying refused during a run.
  await ok(setUpFolder((path, body, method) => call('alice', path, body, method), source,
    { folder: fresh, kind: 'tenant', classification: 'secret' }));
  assert.deepEqual(await setUp(), { awaiting: false, audited: 1, told: 1 });
  await ok(share());
  // The dropped row keeps its (agent, kind, subject) key; a fresh one replaces it.
  await sql`delete from d1_review where id = ${review1}`.execute(admin);
  await ok(decide(await review(), 'confirm'));
  await ok(decideGroup());
});

void test('while Computer Use may run, a document keeps its space and stays in the trash; a rename and the archive do not wait', async (t) => {
  const source = 'kbs_' + randomBytes(12).toString('hex');
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by, canonical, imported_at, imported_commit)
    values (${source}, ${tenantId}, 'Computer Use move fixture', ${'fixture/cu-move-' + run}, 'main', ${people.alice.id}, 60, ${people.alice.id},
      'postgres', now(), ${'a'.repeat(40)})`.execute(admin);
  t.after(() => sql`delete from kb_sources where id = ${source}`.execute(admin));
  const folder = async (name: string, kind: 'personal' | 'tenant') => {
    const id = 'ksp_' + randomBytes(12).toString('hex');
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, classification, awaiting_setup)
      values (${id}, ${tenantId}, ${source}, ${name}, ${kind}, ${kind === 'personal' ? people.alice.id : null}, 'internal', true)`.execute(admin);
    await openSpaces(admin, tenantId, [id]);
    await sync.markPendingCommitted(tenantId, { type: 'kb_space', id });
    assert.equal(await sync.flush(tenantId, [{ type: 'kb_space', id }]), true);
    return id;
  };
  const [own, shared] = [await folder('個人', 'personal'), await folder('公司', 'tenant')];
  const document = async (name: string) => {
    const id = 'kbd_' + randomBytes(12).toString('hex');
    const path = '個人/' + name + '.md';
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev)
      values (${id}, ${tenantId}, ${source}, ${own}, ${path}, '假資料', '假資料內文', 'internal', 'internal', ${'a'.repeat(40)}, 1)`.execute(admin);
    await sync.markPendingCommitted(tenantId, { type: 'kb_doc', id });
    assert.equal(await sync.flush(tenantId, [{ type: 'kb_doc', id }]), true);
    return id;
  };
  const [note, binned, hidden, kept] = [await document('筆記'), await document('舊稿'), await document('假密碼清單'), await document('要分享')];
  const state = async (id: string) => {
    const row = (await sql<{ space_id: string; path: string; rev: number; archived: boolean; trashed: boolean; versions: number; records: number }>`
      select d.space_id, d.path, d.rev, d.archived, d.trashed_at is not null as trashed,
        (select count(*)::int from kb_revisions r where r.doc_id = d.id) as versions,
        (select count(*)::int from audit_records a where a.tenant_id = d.tenant_id and a.object_id = d.id) as records
      from kb_docs d where d.id = ${id}`.execute(admin)).rows[0];
    return row;
  };
  /** One change at the document's version now. */
  const change = async (id: string, action: 'move' | 'rename' | 'archive' | 'trash' | 'untrash', body: object = {}) =>
    call('alice', '/kb/docs/' + id + '/' + action, { base_rev: (await state(id)).rev, ...body });
  await ok(change(binned, 'trash'));
  const toCompany = () => call('alice', '/kb/docs/' + kept + '/share-to-company', { space_id: shared, data_level: 'internal' });
  const copies = async () => (await sql<{ count: number }>`select count(*)::int as count from kb_docs where origin_doc_id = ${kept}`.execute(admin)).rows[0].count;

  const work = await running(t);
  try {
    const [noteBefore, binnedBefore] = [await state(note), await state(binned)];
    // Alice's own document into the company's space, and out of the trash: 400, and no version or audit record.
    await refused(change(note, 'move', { space_id: shared }));
    assert.deepEqual(await state(note), noteBefore, 'the refused move wrote nothing');
    await refused(change(binned, 'untrash'));
    assert.deepEqual(await state(binned), binnedBefore, 'the document stays in the trash');
    await refused(toCompany());
    assert.equal(await copies(), 0, 'the refused share made no copy');
    // An old version answers as it always did.
    await expectError(call('alice', '/kb/docs/' + note + '/move', { base_rev: noteBefore.rev + 5, space_id: shared }), 409);
    // A file the AI may not read: a new name that keeps it in that rule does not wait. A rename or a move that takes it
    // out lets the AI read it, so both wait, and write nothing.
    await ok(change(hidden, 'rename', { path: '個人/舊密碼清單.md' }));
    const hiddenKept = await state(hidden);
    await refused(change(hidden, 'rename', { path: '個人/清單.md' }));
    await refused(change(hidden, 'move', { space_id: own, path: '個人/清單.md' }));
    assert.deepEqual(await state(hidden), hiddenKept, 'the refused rename and move wrote nothing');

    // The same readers, or fewer: a path in the same space, a name, the archive and the trash.
    await ok(change(note, 'move', { space_id: own, path: '個人/整理/筆記.md' }));
    await ok(change(note, 'rename', { path: '個人/整理/新筆記.md' }));
    await ok(change(note, 'archive', { archived: true }));
    await ok(change(note, 'archive', { archived: false }));
    await ok(change(note, 'trash'));
    await work.stop();
    await ok(change(hidden, 'rename', { path: '個人/清單.md' }));
    assert.equal((await state(hidden)).path, '個人/清單.md', 'once the run has ended, the rename goes through');
  } finally {
    await work.stop();
  }

  await ok(change(note, 'untrash'));
  await ok(change(binned, 'untrash'));
  await ok(change(note, 'move', { space_id: shared, confirm_more_readers: true }));
  assert.equal((await state(note)).space_id, shared);
  await ok(toCompany(), 201);
  assert.equal(await copies(), 1);
});

void test('while Computer Use may run, the notes of an Agent whose schedule acts above A0 only get fewer', async (t) => {
  const own = fixtures.alicesOwn.id;
  const quiet = await agent('alice', 'personal');
  const schedule = scheduleRecord.parse(await ok(call('alice', '/schedules', {
    agent_id: own, title: unique('每天整理'), instructions: '整理收件匣', trigger: { kind: 'webhook' }, action_level: 'A2',
  }), 201));
  t.after(() => call('alice', '/schedules/' + schedule.id, undefined, 'DELETE'));
  const add = (agentId: string, pinned = false) => call('alice', api(memoryApiPaths.list(agentId)), { body: unique('假資料：先列重點'), pinned });
  const added = async (agentId: string, pinned = false) => memoryRecord.parse(await ok(add(agentId, pinned), 201));
  const change = (note: { id: string; updated_at: string }, body: object) =>
    call('alice', api(memoryApiPaths.memory(note.id)), { ...body, updated_at: note.updated_at }, 'PATCH');
  const confirm = (note: { id: string; updated_at: string }) =>
    call('alice', api(memoryApiPaths.confirm(note.id)), { updated_at: note.updated_at });
  const plain = await added(own);
  const pinned = await added(own, true);
  const spare = await added(own);
  const quietNote = await added(quiet.id);

  const work = await running(t);
  try {
    // Two notes of the run itself: it used a tool from outside, so both wait for her.
    const saved: string[] = [];
    for (const body of [unique('假資料：把結果寄出去'), unique('假資料：每次都先問')]) {
      const { id } = await ok(bridgeCall(work.token, '/tasks/' + work.taskId + '/memories/save',
        { body, tools_used: ['mcp__computer_use__click'] })) as { id: string };
      saved.push(id);
    }
    const notes = async () => memoryList.parse(await ok(call('alice', api(memoryApiPaths.list(own))))).items;
    const before = await notes();
    const [toConfirm, toReject] = saved.map((id) => before.find((note) => note.id === id));
    assert.ok(toConfirm?.status === 'pending' && toReject?.status === 'pending');
    const audited = async () => (await sql<{ n: number }>`select count(*)::int as n from audit_records
      where tenant_id = ${tenantId} and action like 'memory.%'`.execute(admin)).rows[0].n;
    const events = await audited();

    await refused(add(own));
    await refused(change(plain, { body: '假資料：改過的記憶' }));
    await refused(change(plain, { pinned: true }));
    await refused(confirm(toConfirm));
    assert.deepEqual(await notes(), before);
    assert.equal(await audited(), events, 'nothing is written for a refused change');

    // Fewer notes, or one fewer that every run reads; and an Agent with no such schedule.
    await ok(change(pinned, { pinned: false }));
    await ok(call('alice', api(memoryApiPaths.memory(spare.id)), undefined, 'DELETE'), 204);
    await ok(call('alice', api(memoryApiPaths.reject(toReject.id)), {}), 204);
    await added(quiet.id, true);
    await ok(change(quietNote, { body: '假資料：改過的記憶', pinned: true }));

    // Stopped more than 10 seconds ago: all four go through.
    await ok(call('alice', '/tasks/' + work.taskId + '/cancel', {}));
    await refused(add(own));
    await sql`update agent_tasks set finished_at = clock_timestamp() - make_interval(secs => 11) where id = ${work.taskId}`.execute(admin);
    await added(own);
    const edited = memoryRecord.parse(await ok(change(plain, { body: '假資料：改過的記憶' })));
    await ok(change(edited, { pinned: true }));
    await ok(confirm(toConfirm));
  } finally {
    await work.stop();
  }
});

void test('while Computer Use may run, turning automatic speech on in a channel waits; turning it off does not', async (t) => {
  // Before the run: a room of Alice's with automatic speech off, and one with it on.
  const room = async () => channelRecord.parse(await ok(call('alice', '/channels', { name: unique('room'), visibility: 'private', member_ids: [] }), 201));
  const quiet = await room();
  const loud = await room();
  const speak = (id: string, enabled: boolean) => call('alice', '/channels/' + id + '/agent-auto-speak', { enabled }, 'PATCH');
  await ok(speak(loud.id, true));
  const speaking = async (id: string) => (await sql<{ on: boolean }>`select agent_auto_speak as on from channels where id = ${id}`
    .execute(admin)).rows[0].on;
  const audits = async (id: string) => (await sql<{ n: number }>`select count(*)::int as n from audit_records
    where action = 'channel.agent_auto_speak_changed' and object_id = ${id}`.execute(admin)).rows[0].n;

  const work = await running(t);
  try {
    await refused(speak(quiet.id, true));
    assert.equal(await speaking(quiet.id), false);
    assert.equal(await audits(quiet.id), 0);
    await ok(speak(loud.id, false));
    assert.equal(await speaking(loud.id), false);
  } finally {
    await work.stop();
  }

  await ok(speak(quiet.id, true));
  assert.equal(await speaking(quiet.id), true);
});

void test('while Computer Use may run, letting other people\'s Agents ask an Agent waits; stopping them does not', async (t) => {
  // Before the run: one personal Agent of Alice's with the switch turned off, one with it on (the default).
  const shut = await agent('alice', 'personal');
  const open = await agent('alice', 'personal');
  const turn = (id: string, on: boolean) => call('alice', '/agents/' + id, { accept_agent_questions: on }, 'PATCH');
  await ok(turn(shut.id, false));
  const accepts = async (id: string) => (await sql<{ on: boolean }>`select accept_agent_questions as on from agents
    where id = ${id}`.execute(admin)).rows[0].on;

  const work = await running(t);
  try {
    await refused(turn(shut.id, true));
    assert.equal(await accepts(shut.id), false, 'the refused switch was not written');
    await ok(turn(open.id, false));
    assert.equal(await accepts(open.id), false);
    // Already off, asking for off again changes nothing and opens nothing.
    await ok(turn(shut.id, false));
  } finally {
    await work.stop();
  }

  await ok(turn(shut.id, true));
  assert.equal(await accepts(shut.id), true);
});

void test('while Computer Use may run, lifting a pause of Agent messages waits; adding one does not', async (t) => {
  // Before the run: one Agent of Alice's paused by her, and a room of hers where every Agent is paused.
  const own = await agent('alice', 'personal');
  const room = channelRecord.parse(await ok(call('alice', '/channels', { name: unique('room'), visibility: 'private', member_ids: [] }), 201));
  const pause = async (body: object) => agentPauseCreated.parse(await ok(call('alice', api(agentApiPaths.agentPauses), body), 201)).id;
  const lift = (id: string) => call('alice', api(agentApiPaths.agentPause(id)), undefined, 'DELETE');
  const before = [await pause({ scope: 'owner', agent_id: own.id }), await pause({ scope: 'channel', channel_id: room.id })];
  const held = async (id: string) => (await sql<{ n: number }>`select count(*)::int as n from agent_auto_pauses where id = ${id}`
    .execute(admin)).rows[0].n;
  const lifted = async (id: string) => (await sql<{ n: number }>`select count(*)::int as n from audit_records
    where action = 'agent.unpaused' and object_id = ${id}`.execute(admin)).rows[0].n;

  const work = await running(t);
  let during: string;
  try {
    for (const id of before) {
      await refused(lift(id));
      assert.equal(await held(id), 1);
      assert.equal(await lifted(id), 0);
    }
    during = await pause({ scope: 'channel', channel_id: room.id, agent_id: own.id });
    assert.equal(await held(during), 1);
  } finally {
    await work.stop();
  }

  for (const id of [...before, during]) {
    await ok(lift(id), 204);
    assert.equal(await held(id), 0);
    assert.equal(await lifted(id), 1);
  }
});

void test('while Computer Use may run, lowering a table\'s data level waits; raising it, a rename and the archive do not', async (t) => {
  // Before the run: two internal tables of Alice's.
  const table = async () => tableDetail.parse(await ok(call('alice', '/tables', { name: unique('表'), data_level: 'internal',
    scope: 'personal', columns: [] }), 201));
  const kept = await table();
  const archived = await table();
  const change = (id: string, body: object) => call('alice', '/tables/' + id, body, 'PATCH');
  const level = async (id: string) => (await sql<{ level: string }>`select data_level as level from data_tables where id = ${id}`
    .execute(admin)).rows[0].level;
  const leveled = async (id: string) => (await sql<{ n: number }>`select count(*)::int as n from audit_records
    where action = 'table.level_changed' and object_id = ${id}`.execute(admin)).rows[0].n;

  const work = await running(t);
  try {
    await refused(change(kept.id, { data_level: 'public', expected_data_level: 'internal' }));
    assert.equal(await level(kept.id), 'internal', 'the refused level was not written');
    assert.equal(await leveled(kept.id), 0);
    await refused(change(kept.id, { name: unique('改名'), data_level: 'public', expected_data_level: 'internal' }));
    assert.equal(await level(kept.id), 'internal', 'a rename does not carry a lower level through');
    await ok(change(kept.id, { name: unique('改名') }));
    await ok(change(kept.id, { data_level: 'internal', expected_data_level: 'internal' }));
    await ok(change(kept.id, { data_level: 'confidential', expected_data_level: 'internal' }));
    assert.equal(await level(kept.id), 'confidential');
    await ok(change(archived.id, { archived: true }));
  } finally {
    await work.stop();
  }

  await ok(change(kept.id, { data_level: 'public', expected_data_level: 'confidential' }));
  assert.equal(await level(kept.id), 'public');
  assert.equal(await leveled(kept.id), 2);
});

void test('a run that was just stopped still counts for 10 seconds, then a new Mac pairs; one that ended by itself does not', async (t) => {
  const own = { tenantId, userId: people.alice.id };
  const counts = () => withSession(db, own, (tx) => computerUseMayRun(tx, own));
  const name = unique('Mac');
  // Confirmed in the browser before the run starts: a refused pairing does not use the confirmation up.
  const confirmed = await confirmedPair((p, b) => call('alice', p, b), { device_name: name });
  const pair = () => call('alice', '/bridges', confirmed);
  const paired = async () => (await sql`select 1 from bridges where tenant_id = ${tenantId} and device_name = ${name}`
    .execute(admin)).rows.length;
  const work = await running(t);
  try {
    const bob = { tenantId, userId: people.bob.id };
    assert.equal(await withSession(db, bob, (tx) => computerUseMayRun(tx, bob)), false, 'only her own changes wait');
    await refused(call('alice', '/bridges/confirmations', { device_name: unique('Mac') }));
    await refused(pair());
    assert.equal(await paired(), 0, 'no row for the refused pairing');
    // Its Mac has not heard of the stop yet: an Agent that stops its own work and presses at once is still refused.
    await ok(call('alice', '/tasks/' + work.taskId + '/cancel', {}));
    const ended = await sql<{ status: string }>`select status from agent_tasks where id = ${work.taskId}`.execute(admin);
    assert.equal(ended.rows[0].status, 'cancelled');
    await refused(pair());
    const endedAgo = (seconds: number, status = 'cancelled') => sql`update agent_tasks set status = ${status},
      finished_at = clock_timestamp() - make_interval(secs => ${seconds}) where id = ${work.taskId}`.execute(admin);
    await endedAgo(8);
    assert.equal(await counts(), true, 'within 10 seconds');
    await endedAgo(1, 'stopped');
    assert.equal(await counts(), true, 'an emergency stop counts the same');
    await endedAgo(1, 'succeeded');
    assert.equal(await counts(), false, 'its Bridge said it is done');
    await endedAgo(11);
    assert.equal(await counts(), false, 'after 10 seconds');
    const { bridge } = bridgePairResult.parse(await ok(pair(), 201));
    t.after(() => call('alice', '/bridges/' + bridge.id, undefined, 'DELETE'));
  } finally {
    await work.stop();
  }
  // The real emergency stop, as the red button sends it.
  const later = await confirmedPair((p, b) => call('alice', p, b), { device_name: unique('Mac') });
  const again = await running(t);
  try {
    await ok(call('alice', '/stop', { scope: 'mine' }));
    const ended = await sql<{ status: string }>`select status from agent_tasks where id = ${again.taskId}`.execute(admin);
    assert.equal(ended.rows[0].status, 'stopped');
    await refused(call('alice', '/bridges/confirmations', { device_name: unique('Mac') }));
    await refused(call('alice', '/bridges', later));
  } finally {
    await again.stop();
  }
});
