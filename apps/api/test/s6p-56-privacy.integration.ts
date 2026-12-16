import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { notify } from '../src/chat.ts';
import { withSystemTenant } from '../src/db.ts';
import { startWorld } from './s6p-08-world.ts';

const world = await startWorld('s6p56');
after(world.close);

void test('a message deleted with DELETE /dm-messages/:id is found by neither side', async () => {
  const t = await world.tenant({ ann: 'core', bob: 'inner' });
  const dm = await t.openDm('ann', 'bob');
  const word = 'FAKE-' + randomUUID().slice(0, 13);
  const sent = await t.ok(t.call('ann', '/dms/' + dm.id + '/messages', { body: '我的電話 ' + word }), 201) as { id: string };
  const found = async (who: 'ann' | 'bob') => {
    const response = await t.call(who, '/search/messages?q=' + word);
    assert.equal(response.status, 200, response.text);
    const page = JSON.parse(response.text) as { items: unknown[]; total: number };
    return [page.items.length, page.total];
  };
  assert.deepEqual([await found('ann'), await found('bob')], [[1, 1], [1, 1]], 'control');
  const gone = await t.call('ann', '/dm-messages/' + sent.id, undefined, 'DELETE');
  assert.equal(gone.status, 200, gone.text);
  assert.ok(!gone.text.includes(word));
  assert.deepEqual([await found('ann'), await found('bob')], [[0, 0], [0, 0]]);
  assert.ok(!(await t.call('bob', '/dms/' + dm.id + '/messages')).text.includes(word), 'the thread');
});

void test('a staff message pushed live reads 「@Agent」 for an Agent its reader cannot use now', async () => {
  const t = await world.tenant({ ann: 'core', amy: 'inner' });
  const agent = await t.company('ann', { position: 'outer' });
  const live = await t.connect('amy');
  await t.askStaff('amy', t.mention(agent) + ' 幫我看 S6P56LIVE');
  const staff = (frames: ServerEvent[]) => frames.flatMap((frame) => frame.type === 'staff_message.created'
    && frame.message.body.includes('S6P56LIVE') && !frame.message.agent_id ? [frame.message] : []);
  const [first] = await t.until(() => { const got = staff(live.frames); return Promise.resolve(got.length > 0 && got); }, 'the push');
  assert.ok(first.body.includes(agent.id), 'control: named while the Agent is usable');
  await t.ok(t.call('ann', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.amy }] }, 'PATCH'), 200);
  const seen = staff(live.frames).length;
  await withSystemTenant(world.db, t.tenantId, (tx) => notify(tx, {
    tenant_id: t.tenantId, scope: 'agent', kind: 'staff_message.created', conversation_id: first.id, user_id: t.ids.amy,
  }));
  const again = (await t.until(() => { const got = staff(live.frames); return Promise.resolve(got.length > seen && got); },
    'the repeated push')).at(-1);
  assert.ok(again);
  assert.ok(again.body.startsWith('@Agent '), again.body);
  assert.ok(!again.body.includes(agent.id) && !again.body.includes(agent.name));
});
