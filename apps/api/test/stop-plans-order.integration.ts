import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { scheduleRecord } from '@brain-ripple/contracts/schedules';
import { startPlanWorld } from './stop-plans-world.ts';

// An emergency stop against what runs at the same moment. Every test holds a lock to fix who comes first.

let w: Awaited<ReturnType<typeof startPlanWorld>>;
before(async () => { w = await startPlanWorld('stop-order'); });
after(async () => { await w.world.close(); });

/** Holds the answer of something sent once it is there. */
function watch<T>(sent: Promise<T>) {
  const watched: { answer?: T } = {};
  sent.then((answer) => { watched.answer = answer; }, () => undefined);
  return watched;
}

/** Lets go of a held plan after a while in any case, so that a stop that waits for the plan ends and is seen. */
function letGoInAnyCase(held: Awaited<ReturnType<typeof w.holdPlan>>) {
  const letGo = { inAnyCase: false };
  const timer = setTimeout(() => { letGo.inAnyCase = true; void held.release(); }, 10_000);
  return { letGo, cancel: () => { clearTimeout(timer); } };
}

void test('cloud work is told to end before the plans are tried again, and a held plan does not hold the stop', async () => {
  const t = await w.company();
  const kai = await w.planner(t, 'kai');
  const { planId, requestId } = await w.card(kai);
  const [open] = await w.openTasks(kai, 1);
  assert.ok(open);
  const { cloud } = w.world.orchestrator;
  const abort = cloud.abort.bind(cloud);
  let abortedAt = 0;
  w.stopLog.length = 0;
  cloud.abort = (ids) => {
    abortedAt = performance.now();
    w.stopLog.push('abort ' + ids.join(' '));
    abort(ids);
  };
  const plan = await w.holdPlan(t, planId);
  try {
    const stop = watch(w.stop(t, 'kai', 'mine'));
    // The plan is held until after the answer: each wait for it ends by itself.
    const answer = await t.until(() => Promise.resolve(stop.answer), 'the answer to the stop', 20_000);
    assert.equal(answer.complete, false);
    assert.deepEqual(answer.stopped_task_ids, [open]);
    assert.equal((await t.taskRow(open)).status, 'stopped');
    assert.deepEqual(w.stopLog, [
      '[stop] open plans not cancelled with the stop (57014)',
      'abort ' + open,
      ...[1, 2, 3].map((attempt) => '[stop] open plans not cancelled after the stop, attempt ' + String(attempt) + ' (57014)'),
    ]);
    // The three attempts share one second. With the most each may wait on its own (500 ms) they would take 1.5. Measured to
    // the end of the last one, not to the answer: what comes after it is not part of that second.
    const tookMs = w.stopLogged.at - abortedAt;
    assert.ok(tookMs < 1400, 'the attempts after the stop took ' + String(tookMs) + ' ms');
  } finally {
    cloud.abort = abort;
    await plan.release();
  }
  await w.refused(t, await w.confirm(t, 'kai', planId), requestId);
});

void test('work opened after the stop and ended by a follow-up is told to end as well', async () => {
  const t = await w.company();
  const kai = await w.planner(t, 'kai');
  const { planId } = await w.card(kai);
  const [open] = await w.openTasks(kai, 1);
  assert.ok(open);
  const { cloud } = w.world.orchestrator;
  const abort = cloud.abort.bind(cloud);
  const plan = await w.holdPlan(t, planId);
  const { letGo, cancel } = letGoInAnyCase(plan);
  w.stopLog.length = 0;
  try {
    const told = new Promise<void>((resolve) => {
      cloud.abort = (ids) => {
        w.stopLog.push('abort ' + ids.join(' '));
        resolve();
        abort(ids);
      };
    });
    const stop = w.stop(t, 'kai', 'mine');
    // The stop is stored and has named its own tasks. The follow-up waits for the plan, and finds this task once it has it.
    await Promise.race([told, stop]);
    cancel();
    assert.equal(letGo.inAnyCase, false, 'the stop waited for the plan before it was stored');
    const [late] = await w.openTasks(kai, 1);
    assert.ok(late);
    await plan.release();
    const answer = await stop;
    // One call each: the first names only what the stop itself ended, the second only what the follow-up ended.
    assert.deepEqual(w.stopLog.filter((line) => line.startsWith('abort ')), ['abort ' + open, 'abort ' + late]);
    assert.equal(answer.complete, true);
    assert.deepEqual(answer.stopped_task_ids, [open, late]);
    assert.equal((await t.taskRow(late)).status, 'stopped');
    assert.equal(await w.statusOf(t, planId), 'cancelled');
  } finally {
    cancel();
    cloud.abort = abort;
    await plan.release();
  }
});

void test('a schedule the stop paused stays paused when a held plan could not be cancelled', async () => {
  const t = await w.company();
  const kai = await w.planner(t, 'kai');
  const { planId } = await w.card(kai);
  const schedule = scheduleRecord.parse(await t.ok(t.call('kai', '/schedules', { agent_id: kai.agent.id, title: '例行整理',
    instructions: '整理假資料', trigger: { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } }), 201));
  assert.equal(schedule.enabled, true);
  const plan = await w.holdPlan(t, planId);
  const { letGo, cancel } = letGoInAnyCase(plan);
  try {
    const answer = await w.stop(t, 'kai', 'mine');
    cancel();
    assert.equal(letGo.inAnyCase, false, 'the stop waited for the plan');
    assert.equal(answer.complete, false);
    assert.equal(answer.paused_schedule_count, 1);
    const stored = (await sql<{ enabled: boolean; disabled_reason: string | null }>`select enabled, disabled_reason from schedules
      where tenant_id = ${t.tenantId} and id = ${schedule.id}`.execute(w.admin)).rows;
    assert.deepEqual(stored, [{ enabled: false, disabled_reason: 'emergency_stop' }]);
    assert.equal(await w.statusOf(t, planId), 'proposed');
  } finally {
    cancel();
    await plan.release();
  }
});

void test('a stop that Postgres ends for a deadlock starts over and still stops everything', async () => {
  const t = await w.company();
  const kai = await w.planner(t, 'kai');
  const { planId } = await w.card(kai);
  const open = await w.openTasks(kai, 3);
  const [first, second, third] = open;
  const take = (id: string | undefined) => sql`select from agent_tasks where tenant_id = ${t.tenantId} and id = ${id ?? ''} for update`;
  // The stop takes the tasks in order. It waits for the second with the first taken; someone who has the third then asks
  // for the first. Once the second is free, the stop waits for the third: a circle. The stop looks for one after a
  // second (deadlock_timeout), the other only after 30, so it is the stop that has to give way.
  const gate = await w.hold((tx) => take(second).execute(tx));
  const other = await w.hold(async (tx) => {
    await sql`set local deadlock_timeout = '30s'`.execute(tx);
    await take(third).execute(tx);
  });
  let stop: ReturnType<typeof w.stop>;
  try {
    stop = w.stop(t, 'kai', 'mine');
    await w.waiting(1, 0);
    const asked = take(first).execute(other.tx);
    await w.waiting(2, 0);
    await gate.release();
    // Answered without an error: the first task came free because the stop's first try was undone.
    await asked;
  } finally {
    await gate.release();
    await other.release();
  }
  const answer = await stop;
  assert.equal(answer.complete, true);
  assert.deepEqual(answer.stopped_task_ids.sort(), open);
  for (const id of open) assert.equal((await t.taskRow(id)).status, 'stopped');
  assert.equal(await w.statusOf(t, planId), 'cancelled');
  assert.equal((await t.auditRows('agent.emergency_stop')).length, 1);
});

void test('confirmed just before the stop: the confirmation counts, and the stop ends the work it sent out', async () => {
  const t = await w.company();
  const { planId, requestId } = await w.card(await w.planner(t, 'kai'));
  // Keeps the confirmation at its last step, with the plan locked and its work made but not stored.
  const gate = 'stop_gate_' + t.tenantId;
  await sql.raw(`create function ${gate}() returns trigger language plpgsql security definer as $f$ begin
      if new.tenant_id = '${t.tenantId}' and new.status = 'confirmed' then perform pg_advisory_xact_lock(hashtext('${gate}')); end if;
      return new; end $f$;
    create trigger ${gate} before update of status on staff_plans for each row execute function ${gate}()`).execute(w.admin);
  const held = await w.hold((tx) => sql`select pg_advisory_xact_lock(hashtext(${gate}))`.execute(tx));
  try {
    const confirmed = w.confirm(t, 'kai', planId);
    await w.waiting(0, 1);
    const stop = w.stop(t, 'ben', 'tenant');
    await w.waiting(1, 1);
    await held.release();
    const answer = await confirmed;
    assert.equal(answer.status, 200, answer.text);
    const sent = await w.sentOf(t, requestId);
    assert.equal(sent.length, 1);
    const { complete, stopped_task_ids: stopped } = await stop;
    assert.equal(complete, true);
    assert.deepEqual(stopped, sent.map((task) => task.id));
    assert.deepEqual((await w.sentOf(t, requestId)).map((task) => task.status), ['stopped']);
    assert.equal(await w.statusOf(t, planId), 'confirmed');
  } finally {
    await held.release();
    await sql.raw(`drop trigger ${gate} on staff_plans; drop function ${gate}()`).execute(w.admin);
  }
});

void test('confirmed just after the stop: refused, and no work is sent out', async () => {
  const t = await w.company();
  const { planId, requestId } = await w.card(await w.planner(t, 'kai'));
  // The stop has cancelled the plan and waits with its records; the confirmation finds nothing stored yet.
  const records = await w.holdAudit(t);
  let stop: ReturnType<typeof w.stop>;
  let confirmed: ReturnType<typeof w.confirm>;
  try {
    stop = w.stop(t, 'kai', 'mine');
    await w.waiting(0, 1);
    confirmed = w.confirm(t, 'kai', planId);
    await w.waiting(1, 1);
  } finally {
    await records.release();
  }
  assert.equal((await stop).complete, true);
  await w.refused(t, await confirmed, requestId);
  assert.equal(await w.statusOf(t, planId), 'cancelled');
});

void test('a confirmation that outlasts the stop is refused at its end, and what it made is undone', async () => {
  const t = await w.company();
  const kai = await w.planner(t, 'kai');
  const { planId, requestId } = await w.card(kai);
  // The confirmation found no stop, has the plan and waits for the Agent. The stop cannot get the plan and gives up on it.
  const agent = await w.holdAgent(t, kai.agent.id);
  let confirmed: ReturnType<typeof w.confirm>;
  try {
    confirmed = w.confirm(t, 'kai', planId);
    await w.waiting(1, 0);
    const stop = watch(w.stop(t, 'ben', 'tenant'));
    assert.equal((await t.until(() => Promise.resolve(stop.answer), 'the answer to the stop', 20_000)).complete, false);
  } finally {
    await agent.release();
  }
  await w.refused(t, await confirmed, requestId);
  assert.equal(await w.statusOf(t, planId), 'proposed');
  // Pressed again, the stop gets to the plan.
  assert.equal((await w.stop(t, 'ben', 'tenant')).complete, true);
  assert.equal(await w.statusOf(t, planId), 'cancelled');
});

void test('a plan that is done at the moment of the stop leaves no card to confirm', async () => {
  const t = await w.company();
  const plan = await w.planning(await w.planner(t, 'kai'));
  // The plan's answer has its task and waits with its records; the stop waits for that task.
  const records = await w.holdAudit(t);
  let done: ReturnType<typeof plan.propose>;
  let stop: ReturnType<typeof w.stop>;
  try {
    done = plan.propose();
    await w.waiting(0, 1);
    stop = w.stop(t, 'kai', 'mine');
    await w.waiting(1, 1);
  } finally {
    await records.release();
  }
  const answer = await done;
  assert.equal(answer.status, 204, answer.text);
  assert.equal((await stop).complete, true);
  const { id, status } = await w.planIn(t, plan.requestId);
  assert.equal(status, 'cancelled');
  await w.refused(t, await w.confirm(t, 'kai', id), plan.requestId);
});
