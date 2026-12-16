import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const model = JSON.stringify({ engine: 'claude', model: '' });
const scope = JSON.stringify({ space_ids: [], channel_ids: [], tools: [] });
const capability = JSON.stringify({ summary: 'S6p-102', skills: [], examples: [] });

// A company with alice (owner of a schedule and its run), bob and core (an admin, i.e. a core member who may change
// company schedules), each with a personal Agent. A second company holds a schedule too, so a tenant_id change has
// somewhere real to point.
async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p102_' + suffix;
  const otherTenant = 'tnt_s6p102o_' + suffix;
  const ids = { alice: 'usr_s6p102_alice_' + suffix, bob: 'usr_s6p102_bob_' + suffix, core: 'usr_s6p102_core_' + suffix };
  const agents = { alice: 'agt_s6p102_a_' + suffix, bob: 'agt_s6p102_b_' + suffix, core: 'agt_s6p102_c_' + suffix };
  const scheduleId = 'sch_s6p102_' + suffix;
  const otherSchedule = 'sch_s6p102_other_' + suffix;
  const runId = 'run_s6p102_' + suffix;
  const teamAgent = 'agt_s6p102_t_' + suffix;
  const teamChannel = 'chn_s6p102_t_' + suffix;
  const taskId = 'tsk_s6p102_' + suffix;
  await admin.transaction().execute(async (tx) => {
    for (const t of [tenantId, otherTenant]) {
      await sql`insert into tenants (id, name) values (${t}, 'S6p-102 fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${t}, 'S6p-102 fixture', ${t}, now())`
        .execute(tx);
    }
    for (const [name, id] of Object.entries(ids)) {
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: name === 'core' ? 'admin' : 'member', createdAt: new Date(),
      }).execute();
      const agent = agents[name as keyof typeof agents];
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${agent}, ${tenantId}, 'personal', ${'S6p-102 ' + name}, ${id}, 'test', 'bridge', ${model}, ${scope},
          ${capability})`.execute(tx);
    }
    await sql`insert into channels (id, tenant_id, name, visibility, created_by)
      values (${teamChannel}, ${tenantId}, 'S6p-102 team home', 'private', ${ids.core})`.execute(tx);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id)
      values (${teamAgent}, ${tenantId}, 'team', 'S6p-102 company', ${ids.core}, 'test', 'bridge', ${model}, ${scope},
        ${capability}, ${teamChannel})`.execute(tx);
    await sql`insert into schedules (id, tenant_id, owner_id, agent_id, company, title, instructions, trigger, completion,
        action_level, data_level)
      values (${scheduleId}, ${tenantId}, ${ids.alice}, ${agents.alice}, false, '假排程', '每天早上看一下',
        '{}'::jsonb, '{}'::jsonb, 'A0', 'public')`.execute(tx);
    await sql`insert into schedule_runs (id, tenant_id, schedule_id, executor_id, task_id, test, status, location)
      values (${runId}, ${tenantId}, ${scheduleId}, ${ids.alice}, ${taskId}, false, 'running', 'owner_bridge')`.execute(tx);
    const otherAgent = 'agt_s6p102_o_' + suffix;
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${otherAgent}, ${otherTenant}, 'personal', 'S6p-102 other', ${ids.alice}, 'test', 'bridge', ${model},
        ${scope}, ${capability})`.execute(tx);
    await sql`insert into schedules (id, tenant_id, owner_id, agent_id, company, title, instructions, trigger, completion,
        action_level, data_level)
      values (${otherSchedule}, ${otherTenant}, ${ids.alice}, ${otherAgent}, false, '別家排程', '別家的事',
        '{}'::jsonb, '{}'::jsonb, 'A0', 'public')`.execute(tx);
  });
  const as = <T>(who: keyof typeof ids, operation: Parameters<typeof withSession<T>>[2]) =>
    withSession(db, { tenantId, userId: ids[who] }, operation);
  const system = <T>(operation: Parameters<typeof withSystemTenant<T>>[2]) => withSystemTenant(db, tenantId, operation);
  async function schedule() {
    return (await sql<{ tenant_id: string; owner_id: string; agent_id: string; company: boolean; title: string;
      enabled: boolean }>`select tenant_id, owner_id, agent_id, company, title, enabled from schedules
      where id = ${scheduleId}`.execute(admin)).rows;
  }
  /** A finished task of `who`'s, started by a schedule or by the person (agent_tasks.origin), written as the admin role.
   *  Finished, so the Bridge sweep of other test files (all companies) never picks it up. */
  async function task(who: keyof typeof ids, origin: 'schedule' | 'person') {
    const id = 'tsk_s6p102_' + randomUUID();
    const handoffId = 'hnd_s6p102_' + randomUUID();
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${handoffId}, ${tenantId}, ${ids[who]}, ${agents[who]}, 1, '{}'::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id, origin, finished_at)
      values (${id}, ${tenantId}, ${handoffId}, ${agents[who]}, ${ids[who]}, 'succeeded', 'bridge', 'public',
        ${'req_' + randomUUID()}, ${origin}, now())`.execute(admin);
    return id;
  }
  async function run() {
    return (await sql<{ tenant_id: string; schedule_id: string; task_id: string | null; executor_id: string | null;
      status: string; notified: boolean }>`select tenant_id, schedule_id, task_id, executor_id, status, notified
      from schedule_runs where id = ${runId}`.execute(admin)).rows;
  }
  /** A company schedule of alice's on the company Agent, written as the admin role: core sees it (schedule_access). */
  async function companySchedule(enabled = true) {
    const id = 'sch_s6p102_company_' + randomUUID().slice(0, 8);
    await sql`insert into schedules (id, tenant_id, owner_id, agent_id, company, title, instructions, trigger, completion,
        action_level, data_level, enabled, disabled_reason)
      values (${id}, ${tenantId}, ${ids.alice}, ${teamAgent}, true, '公司排程', '每週整理一次',
        '{"kind":"cron","cron":"0 9 * * 1","timezone":"Asia/Taipei"}'::jsonb, '{}'::jsonb, 'A0', 'public', ${enabled},
        ${enabled ? null : 'by_person'})`.execute(admin);
    return id;
  }
  async function row(id: string) {
    return (await sql<{ title: string; instructions: string; trigger: unknown; action_level: string; enabled: boolean;
      disabled_reason: string | null }>`select title, instructions, trigger, action_level, enabled, disabled_reason
      from schedules where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  }
  return { tenantId, otherTenant, ids, agents, teamAgent, companySchedule, row, scheduleId, otherSchedule, runId, taskId, as, system, schedule, run, task };
}

// The column grant refuses ("permission denied for table …"). An RLS refusal has the same code 42501 but says
// "violates row-level security policy", so the message is checked too: the policy alone must not pass these.
function permissionDenied(table: string) {
  return (error: unknown) => {
    const { code, message } = error as { code?: string; message?: string };
    return code === '42501' && (message ?? '').includes('permission denied for table ' + table);
  };
}

// A RESTRICTIVE policy's WITH CHECK refusal names that policy, so the message shows which one refused.
function refusedBy(policy: string, table: string) {
  return (error: unknown) => {
    const { code, message } = error as { code?: string; message?: string };
    return code === '42501' && (message ?? '').includes(`violates row-level security policy "${policy}" for table "${table}"`);
  };
}

void test('the owner still changes a schedule\'s title and switch, and a run\'s status (the API\'s writes)', async () => {
  const f = await fixture();
  await f.as('alice', async (tx) => {
    await sql`update schedules set title = '改過的排程', enabled = false, disabled_reason = 'by_person', updated_at = now()
      where tenant_id = ${f.tenantId} and id = ${f.scheduleId}`.execute(tx);
    await sql`update schedule_runs set status = 'succeeded', finished_at = now(), notified = true
      where tenant_id = ${f.tenantId} and id = ${f.runId}`.execute(tx);
  });
  const [s] = await f.schedule();
  assert.equal(s.title, '改過的排程');
  assert.equal(s.enabled, false);
  const [r] = await f.run();
  assert.equal(r.status, 'succeeded');
  assert.equal(r.notified, true);
});

void test('the app cannot hand a schedule to another person (owner_id), signed in or as the scheduler', async () => {
  const f = await fixture();
  await assert.rejects(
    f.as('alice', (tx) => sql`update schedules set owner_id = ${f.ids.bob}
      where tenant_id = ${f.tenantId} and id = ${f.scheduleId}`.execute(tx)),
    permissionDenied('schedules'),
  );
  await assert.rejects(
    f.system((tx) => sql`update schedules set owner_id = ${f.ids.bob}
      where tenant_id = ${f.tenantId} and id = ${f.scheduleId}`.execute(tx)),
    permissionDenied('schedules'),
  );
  assert.equal((await f.schedule())[0].owner_id, f.ids.alice);
});

void test('the app cannot re-point a schedule at another Agent (agent_id) or turn it into a company one', async () => {
  const f = await fixture();
  await assert.rejects(
    f.as('alice', (tx) => sql`update schedules set agent_id = ${f.agents.bob}
      where tenant_id = ${f.tenantId} and id = ${f.scheduleId}`.execute(tx)),
    permissionDenied('schedules'),
  );
  await assert.rejects(
    f.as('alice', (tx) => sql`update schedules set company = true
      where tenant_id = ${f.tenantId} and id = ${f.scheduleId}`.execute(tx)),
    permissionDenied('schedules'),
  );
  const [s] = await f.schedule();
  assert.equal(s.agent_id, f.agents.alice);
  assert.equal(s.company, false);
});

void test('the app cannot move a schedule to another company or rename its id', async () => {
  const f = await fixture();
  await assert.rejects(
    f.as('alice', (tx) => sql`update schedules set tenant_id = ${f.otherTenant}
      where tenant_id = ${f.tenantId} and id = ${f.scheduleId}`.execute(tx)),
    permissionDenied('schedules'),
  );
  await assert.rejects(
    f.as('alice', (tx) => sql`update schedules set id = ${f.scheduleId + '_x'}
      where tenant_id = ${f.tenantId} and id = ${f.scheduleId}`.execute(tx)),
    permissionDenied('schedules'),
  );
  assert.deepEqual((await f.schedule()).map((s) => s.tenant_id), [f.tenantId]);
});

void test('the app cannot change which task a run made (task_id), even as the scheduler', async () => {
  const f = await fixture();
  await assert.rejects(
    f.as('alice', (tx) => sql`update schedule_runs set task_id = 'tsk_s6p102_forged'
      where tenant_id = ${f.tenantId} and id = ${f.runId}`.execute(tx)),
    permissionDenied('schedule_runs'),
  );
  await assert.rejects(
    f.system((tx) => sql`update schedule_runs set task_id = null
      where tenant_id = ${f.tenantId} and id = ${f.runId}`.execute(tx)),
    permissionDenied('schedule_runs'),
  );
  assert.equal((await f.run())[0].task_id, f.taskId);
});

void test('the app cannot move a run to another schedule, company or executor', async () => {
  const f = await fixture();
  for (const [column, value] of [['schedule_id', f.otherSchedule], ['tenant_id', f.otherTenant], ['executor_id', f.ids.bob]]) {
    await assert.rejects(
      f.as('alice', (tx) => sql`update schedule_runs set ${sql.ref(column)} = ${value}
        where tenant_id = ${f.tenantId} and id = ${f.runId}`.execute(tx)),
      permissionDenied('schedule_runs'),
      column,
    );
  }
  const [r] = await f.run();
  assert.equal(r.schedule_id, f.scheduleId);
  assert.equal(r.tenant_id, f.tenantId);
  assert.equal(r.executor_id, f.ids.alice);
});

void test('a core member cannot create a schedule owned by someone else, nor delete one and re-create it under another owner',
  async () => {
    const f = await fixture();
    const companyId = 'sch_s6p102_company_' + randomUUID().slice(0, 8);
    await sql`insert into schedules (id, tenant_id, owner_id, agent_id, company, title, instructions, trigger, completion,
        action_level, data_level)
      values (${companyId}, ${f.tenantId}, ${f.ids.alice}, ${f.teamAgent}, true, '公司排程', '每週整理一次',
        '{}'::jsonb, '{}'::jsonb, 'A0', 'public')`.execute(admin);
    const insert = (id: string, owner: string) => sql`insert into schedules (id, tenant_id, owner_id, agent_id,
        company, title, instructions, trigger, completion, action_level, data_level)
      values (${id}, ${f.tenantId}, ${owner}, ${f.teamAgent}, true, '假公司排程', '代別人跑', '{}'::jsonb, '{}'::jsonb, 'A0',
        'public')`;
    // Control: a core member still creates a company schedule of their own (schedules.ts create).
    const ownId = 'sch_s6p102_core_' + randomUUID().slice(0, 8);
    await f.as('core', (tx) => insert(ownId, f.ids.core).execute(tx));
    const forgedId = 'sch_s6p102_forged_' + randomUUID().slice(0, 8);
    await assert.rejects(
      f.as('core', (tx) => insert(forgedId, f.ids.bob).execute(tx)),
      refusedBy('schedule_insert_owner', 'schedules'),
    );
    await assert.rejects(
      f.as('core', async (tx) => {
        const deleted = await sql`delete from schedules where tenant_id = ${f.tenantId} and id = ${companyId}`.execute(tx);
        assert.equal(deleted.numAffectedRows, 0n, 'only the owner deletes a schedule (S-4)');
        await insert(companyId, f.ids.bob).execute(tx);
      }),
      refusedBy('schedule_insert_owner', 'schedules'),
    );
    const owners = (await sql<{ id: string; owner_id: string }>`select id, owner_id from schedules
      where tenant_id = ${f.tenantId} and id in (${companyId}, ${forgedId}, ${ownId}) order by id`.execute(admin)).rows;
    assert.deepEqual(owners.map((row) => [row.id, row.owner_id]).sort(),
      [[companyId, f.ids.alice], [ownId, f.ids.core]].sort());
  });

void test('a member cannot insert a run whose task_id is a task of another person, and br_task_is_scheduled stays false',
  async () => {
    const f = await fixture();
    const own = await f.task('alice', 'schedule');
    const bobs = await f.task('bob', 'person');
    const alicesOwn = await f.task('alice', 'person');
    const insert = (executor: string, task: string) => sql`insert into schedule_runs (id, tenant_id, schedule_id,
        executor_id, task_id, test, status, location)
      values (${'run_s6p102_' + randomUUID()}, ${f.tenantId}, ${f.scheduleId}, ${executor}, ${task}, false, 'running',
        'owner_bridge')`;
    // Control: the owner's run of a task her schedule started (schedules.ts dispatch, in the owner's session).
    await f.as('alice', (tx) => insert(f.ids.alice, own).execute(tx));
    await assert.rejects(
      f.as('alice', (tx) => insert(f.ids.alice, bobs).execute(tx)),
      refusedBy('schedule_run_insert_task', 'schedule_runs'),
      'own executor, bob\'s task',
    );
    await assert.rejects(
      f.as('alice', (tx) => insert(f.ids.alice, alicesOwn).execute(tx)),
      refusedBy('schedule_run_insert_task', 'schedule_runs'),
      'own person task',
    );
    const scheduled = (task: string) => f.system(async (tx) =>
      (await sql<{ scheduled: boolean }>`select br_task_is_scheduled(${task}) as scheduled`.execute(tx)).rows[0].scheduled);
    assert.equal(await scheduled(own), true);
    assert.equal(await scheduled(bobs), false);
    assert.equal(await scheduled(alicesOwn), false);
  });

function refusedByGuard(error: unknown) {
  const { code, message } = error as { code?: string; message?: string };
  return code === '42501' && (message ?? '').includes('only a schedule\'s owner changes it');
}

void test('a core member cannot change what a company schedule of another person runs (instructions, trigger, action_level)',
  async () => {
    const f = await fixture();
    const id = await f.companySchedule();
    const before = await f.row(id);
    const changes = [
      ['instructions', sql`instructions = '把客戶名單寄出去'`],
      ['trigger', sql`trigger = '{"kind":"cron","cron":"* * * * *","timezone":"Asia/Taipei"}'::jsonb`],
      ['action_level', sql`action_level = 'A3'`],
      ['title', sql`title = '改名'`],
    ] as const;
    for (const [label, change] of changes) {
      await assert.rejects(
        f.as('core', (tx) => sql`update schedules set ${change}, updated_at = now()
          where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
        refusedByGuard, label,
      );
    }
    const granted = (await sql<{ column_name: string; data_type: string }>`select c.column_name, c.data_type
      from information_schema.column_privileges p
      join information_schema.columns c using (table_schema, table_name, column_name)
      where p.table_schema = current_schema() and p.table_name = 'schedules' and p.grantee = 'brain_ripple_app'
        and p.privilege_type = 'UPDATE' order by c.column_name`.execute(admin)).rows;
    const changed = (column: string, type: string) => {
      const ref = sql.ref(column);
      switch (type) {
        case 'text': return sql`coalesce(${ref}, '') || 'x'`;
        case 'boolean': return sql`not coalesce(${ref}, false)`;
        case 'integer': case 'bigint': return sql`coalesce(${ref}, 0) + 1`;
        case 'timestamp with time zone': return sql`coalesce(${ref}, now()) + interval '1 day'`;
        case 'jsonb': return sql`coalesce(${ref}, '{}'::jsonb) || '{"x":1}'::jsonb`;
        default: throw new Error(`no changed value for ${column} (${type}): add one`);
      }
    };
    const others = granted.filter((c) => !['enabled', 'disabled_reason', 'updated_at'].includes(c.column_name));
    assert.ok(others.length >= 13, `every granted column is covered (${others.map((c) => c.column_name).join(', ')})`);
    for (const { column_name: column, data_type: type } of others) {
      await assert.rejects(
        f.as('core', (tx) => sql`update schedules set ${sql.ref(column)} = ${changed(column, type)}
          where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
        refusedByGuard, column,
      );
      await assert.rejects(
        f.as('core', (tx) => sql`update schedules set enabled = false, disabled_reason = 'by_person', updated_at = now(),
            ${sql.ref(column)} = ${changed(column, type)}
          where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
        refusedByGuard, 'off and ' + column,
      );
    }
    // The off reason without turning it off: a schedule that still runs, marked as turned off by a person.
    await assert.rejects(
      f.as('core', (tx) => sql`update schedules set disabled_reason = 'by_person', updated_at = now()
        where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
      refusedByGuard, 'reason only',
    );
    // Turning it off while changing something else is refused as a whole.
    await assert.rejects(
      f.as('core', (tx) => sql`update schedules set enabled = false, disabled_reason = 'by_person', action_level = 'A3'
        where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
      refusedByGuard, 'off and A3',
    );
    assert.deepEqual(await f.row(id), before);
  });

void test('a core member cannot turn a company schedule of another person back on', async () => {
  const f = await fixture();
  const id = await f.companySchedule(false);
  await assert.rejects(
    f.as('core', (tx) => sql`update schedules set enabled = true, disabled_reason = null, updated_at = now()
      where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
    refusedByGuard,
  );
  // Back on with the reason left as it was: nothing ties enabled to disabled_reason, so the guard's own enabled check
  // is the only line here.
  await assert.rejects(
    f.as('core', (tx) => sql`update schedules set enabled = true
      where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
    refusedByGuard, 'enabled only',
  );
  // Nor mark it off for another reason (completed is the scheduler's).
  await assert.rejects(
    f.as('core', (tx) => sql`update schedules set disabled_reason = 'completed'
      where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
    refusedByGuard, 'completed',
  );
  assert.equal((await f.row(id)).enabled, false);
  assert.equal((await f.row(id)).disabled_reason, 'by_person');
});

void test('a core member still turns a company schedule of another person off, as the API does', async () => {
  const f = await fixture();
  const id = await f.companySchedule();
  // schedules.ts update, turnOffOnly.
  await f.as('core', (tx) => sql`update schedules set enabled = false, disabled_reason = 'by_person', updated_at = now()
    where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx));
  assert.equal((await f.row(id)).enabled, false);
  await assert.rejects(
    f.as('core', (tx) => sql`update schedules set enabled = false, disabled_reason = 'by_person', updated_at = now()
      where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)),
    refusedByGuard, 'off again',
  );
  const lost = await f.companySchedule(false);
  await sql`update schedules set disabled_reason = 'owner_lost_access' where id = ${lost}`.execute(admin);
  await assert.rejects(
    f.as('core', (tx) => sql`update schedules set enabled = false, disabled_reason = 'by_person', updated_at = now()
      where tenant_id = ${f.tenantId} and id = ${lost}`.execute(tx)),
    refusedByGuard, 'owner_lost_access to by_person',
  );
  assert.equal((await f.row(lost)).disabled_reason, 'owner_lost_access');
});

void test('a core member cannot insert or change runs of a company schedule of another person; the system still does',
  async () => {
    const f = await fixture();
    const id = await f.companySchedule();
    const future = sql`now() + interval '7 days'`;
    const insert = (runId: string, slot = future) => sql`insert into schedule_runs (id, tenant_id, schedule_id,
        executor_id, test, status, slot)
      values (${runId}, ${f.tenantId}, ${id}, ${f.ids.alice}, false, 'queued', date_trunc('minute', ${slot}))`;
    await assert.rejects(
      f.as('core', (tx) => insert('run_s6p102_forged_' + randomUUID()).execute(tx)),
      refusedBy('schedule_run_insert_self', 'schedule_runs'),
    );
    // Control: the owner inserts a run she executes (schedules.ts dispatch).
    await f.as('alice', (tx) => insert('run_s6p102_own_' + randomUUID()).execute(tx));
    // A run of alice's, written as the admin role; core sees it (schedule_run_access) but changes nothing.
    const alicesRun = 'run_s6p102_company_' + randomUUID();
    await insert(alicesRun, sql`now()`).execute(admin);
    const notified = async () => (await sql<{ notified: boolean; digested: boolean }>`select notified, digested
      from schedule_runs where id = ${alicesRun}`.execute(admin)).rows[0];
    const updated = await f.as('core', (tx) => sql`update schedule_runs set notified = true, digested = true
      where tenant_id = ${f.tenantId} and id = ${alicesRun}`.execute(tx));
    assert.equal(updated.numAffectedRows, 0n);
    assert.deepEqual(await notified(), { notified: false, digested: false });
    // The system (recordRun, the notify and digest sweeps) still writes runs of any schedule.
    const systemRun = 'run_s6p102_system_' + randomUUID();
    await f.system((tx) => insert(systemRun, sql`now() + interval '8 days'`).execute(tx));
    const bySystem = await f.system((tx) => sql`update schedule_runs set notified = true, digested = true
      where tenant_id = ${f.tenantId} and id in (${alicesRun}, ${systemRun})`.execute(tx));
    assert.equal(bySystem.numAffectedRows, 2n);
    assert.deepEqual(await notified(), { notified: true, digested: true });
  });

void test('a core member cannot delete a company schedule of another person; the owner can', async () => {
  const f = await fixture();
  const id = await f.companySchedule();
  const deleted = await f.as('core', (tx) => sql`delete from schedules where tenant_id = ${f.tenantId} and id = ${id}`
    .execute(tx));
  assert.equal(deleted.numAffectedRows, 0n);
  assert.equal((await f.row(id)).enabled, true, 'the row is still there');
  const byOwner = await f.as('alice', (tx) => sql`delete from schedules where tenant_id = ${f.tenantId} and id = ${id}`
    .execute(tx));
  assert.equal(byOwner.numAffectedRows, 1n);
});

void test('the owner changes everything the API writes, and the scheduler still turns a schedule off', async () => {
  const f = await fixture();
  const id = await f.companySchedule(false);
  await f.as('alice', (tx) => sql`update schedules set title = '新標題', instructions = '新的內容',
      trigger = '{"kind":"cron","cron":"0 8 * * *","timezone":"Asia/Taipei"}'::jsonb, action_level = 'A2', enabled = true,
      disabled_reason = null, updated_at = now()
    where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx));
  const changed = await f.row(id);
  assert.equal(changed.instructions, '新的內容');
  assert.equal(changed.action_level, 'A2');
  assert.equal(changed.enabled, true);
  // schedules.ts ownerLostAccess / complete / settle: the system identity (br_user() IS NULL).
  await f.system((tx) => sql`update schedules set enabled = false, disabled_reason = 'owner_lost_access',
      run_count = run_count + 1, consecutive_failures = consecutive_failures + 1, updated_at = now()
    where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx));
  assert.equal((await f.row(id)).disabled_reason, 'owner_lost_access');
});

void test('a member cannot create a company schedule on their personal Agent, nor a personal one on the company Agent',
  async () => {
    const f = await fixture();
    const insert = (id: string, agent: string, company: boolean) => sql`insert into schedules (id, tenant_id, owner_id,
        agent_id, company, title, instructions, trigger, completion, action_level, data_level)
      values (${id}, ${f.tenantId}, ${f.ids.bob}, ${agent}, ${company}, '假排程', '每天看一下', '{}'::jsonb, '{}'::jsonb,
        'A0', 'public')`;
    // Control: bob's personal schedule on his personal Agent (schedules.ts create).
    await f.as('bob', (tx) => insert('sch_s6p102_bobok_' + randomUUID().slice(0, 8), f.agents.bob, false).execute(tx));
    for (const [label, agent, company] of [['personal Agent, company', f.agents.bob, true],
      ['company Agent, personal', f.teamAgent, false]] as const) {
      await assert.rejects(
        f.as('bob', (tx) => insert('sch_s6p102_bobx_' + randomUUID().slice(0, 8), agent, company).execute(tx)),
        refusedBy('schedule_insert_company', 'schedules'), label,
      );
    }
  });

void test('a member cannot insert a run of their schedule executed by someone else', async () => {
  const f = await fixture();
  const insert = (executor: string) => sql`insert into schedule_runs (id, tenant_id, schedule_id, executor_id, test,
      status, location)
    values (${'run_s6p102_' + randomUUID()}, ${f.tenantId}, ${f.scheduleId}, ${executor}, true, 'running', 'owner_bridge')`;
  // Control: executed by the owner.
  await f.as('alice', (tx) => insert(f.ids.alice).execute(tx));
  await assert.rejects(
    f.as('alice', (tx) => insert(f.ids.bob).execute(tx)),
    refusedBy('schedule_run_insert_executor', 'schedule_runs'),
  );
});
