import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { startWorld } from './s6p-08-world.ts';

const world = await startWorld('s6p55p');
after(world.close);

void test('on a shared company Agent, one person\'s words never reach the other', async () => {
  const t = await world.tenant({ ann: 'core', amy: 'inner', bob: 'inner' });
  const shared = await t.company('ann', { position: 'outer', runtime: 'cloud' });
  const secret = 'FAKE-AMY-' + randomUUID();
  const live = await t.connect('bob');
  const own = await t.connect('amy');

  const direct = await t.askDm('amy', shared.id, secret + ' 私訊');
  const staff = await t.askStaff('amy', t.mention(shared) + ' ' + secret + ' 幕僚');
  for (const sent of [direct, staff]) {
    const id = sent.task?.id ?? '';
    await t.until(async () => ['succeeded', 'failed'].includes((await t.task('amy', id)).status), 'the run of ' + id);
    for (const path of ['/tasks/' + id, '/tasks/' + id + '/events', '/tasks/' + id + '/timeline']) {
      assert.equal((await t.call('bob', path)).status, 404, path);
    }
  }
  // Control: Amy's own threads do hold the words.
  const texts = async (who: 'amy' | 'bob') => ({
    direct: JSON.stringify(await t.dmThread(who, shared.id)), staff: JSON.stringify(await t.staffThread(who)),
    tasks: (await t.call(who, '/tasks')).text,
  });
  const mine = await texts('amy');
  assert.ok(mine.direct.includes(secret) && mine.staff.includes(secret) && mine.tasks.includes(secret));
  // Bob: neither thread, nor the task list, nor anything pushed to him.
  for (const [where, text] of Object.entries(await texts('bob'))) assert.ok(!text.includes(secret), where);
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.ok(JSON.stringify(own.frames).includes(secret), 'control: the words are pushed to their author');
  assert.ok(!JSON.stringify(live.frames).includes(secret), 'push');
});

void test('removing a member, or their leaving, deletes their sessions and cancels invitations to them', async () => {
  const t = await world.tenant({ ann: 'core', amy: 'inner', bob: 'inner' });
  const seed = async (who: 'amy' | 'bob') => {
    for (let index = 0; index < 2; index++) {
      await sql`insert into "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
        values (${randomUUID()}, ${t.ids[who]}, ${randomUUID()}, now() + interval '1 day', now(), now(), ${t.tenantId})`.execute(world.admin);
    }
    const invitation = 'inv_' + randomUUID();
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${invitation}, ${t.tenantId}, ${(t.ids[who] + '@EXAMPLE.test')}, 'member', 'pending', now() + interval '1 day',
        ${t.ids.ann}, 'outer')`.execute(world.admin);
    return invitation;
  };
  const left = async (who: 'amy' | 'bob', invitation: string) => ({
    sessions: await t.count(sql`select count(*) as n from "session" where "userId" = ${t.ids[who]}`),
    invitation: (await sql<{ status: string }>`select status from "invitation" where id = ${invitation}`.execute(world.admin)).rows[0]?.status,
  });
  const removed = await seed('amy');
  const leaving = await seed('bob');
  assert.deepEqual(await left('amy', removed), { sessions: 2, invitation: 'pending' });

  await t.ok(t.call('ann', '/members/' + t.ids.amy, undefined, 'DELETE'), 204);
  assert.deepEqual(await left('amy', removed), { sessions: 0, invitation: 'canceled' });
  assert.deepEqual(await left('bob', leaving), { sessions: 2, invitation: 'pending' }, 'someone else\'s stay');

  const gone = await t.call('bob', '/workspace/leave', {});
  assert.ok(gone.status < 300, gone.text);
  assert.deepEqual(await left('bob', leaving), { sessions: 0, invitation: 'canceled' });
});
