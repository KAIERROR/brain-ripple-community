import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import type { KbChange } from '@brain-ripple/contracts/kb';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import type { AuthzObject, PassedOverOptions } from '../src/authz-sync.ts';
import { openDb, withSession } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import type { OnCallNotice } from '../src/on-call.ts';
import { settled, TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

// What waits for the permission service when there is a lot of it: in which order it is pushed, what is let through in
// between, and that nothing is lost when the process ends. The clock is the test's own; nothing waits for real seconds.
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});
const retry = { off: 'the test pushes by hand, one round at a time' };
const newId = (prefix: string) => prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 24);

/** A workspace with one person, all of it confirmed by `authz`. */
async function workspace(authz: Authz) {
  const tenantId = newId('tnt'), userId = newId('usr');
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'retry fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'retry fixture', ${tenantId}, now())`.execute(tx);
    await tx.insertInto('user').values({ id: userId, name: userId, email: userId + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId, role: 'member', createdAt: new Date() }).execute();
    await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${userId}`.execute(tx);
  });
  const sync = new TestAuthzSync(db, authz, () => undefined, { retry });
  const mark = async (...objects: AuthzObject[]) => {
    for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  };
  const confirm = async (object: AuthzObject) => {
    await mark(object);
    assert.equal(await sync.flush(tenantId, [object]), true);
  };
  await confirm({ type: 'tenant', id: tenantId });
  const waiting = async () => (await sql<{ name: string }>`select object_type || ' ' || object_id as name from authz_sync
    where tenant_id = ${tenantId} and version <> synced_version
    order by object_type || ' ' || object_id collate "C"`.execute(admin)).rows.map((row) => row.name);
  assert.deepEqual(await waiting(), [], 'control');
  return { tenantId, userId, mark, confirm, waiting };
}

/** A permission service that takes `takes` milliseconds for every object on a clock of its own. `during` runs in the
 *  middle of a push; `sent` has the objects in the order they came. */
function slow(authz: Authz, takes: number, during: (object: AuthzObject) => unknown = () => undefined) {
  let time = 0;
  const sent: string[] = [];
  const sync = new TestAuthzSync(db, {
    ...authz,
    // Every push asks for its fence once, before anything else.
    syncFence: async (tenantId, type, id) => {
      sent.push(type + ' ' + id);
      time += takes;
      await during({ type, id });
      return authz.syncFence(tenantId, type, id);
    },
  }, () => undefined, { now: () => time, retry });
  return { sync, sent };
}

// The database knows none of these: pushing one takes away what the permission service has of it.
const docs = (count: number) => Array.from({ length: count }, (_, i): AuthzObject => ({ type: 'kb_doc', id: 'kbd_' + String(i + 10) }));
const names = (objects: readonly AuthzObject[]) => objects.map((object) => object.type + ' ' + object.id);

void test('while many documents wait, a company or channel change that comes in between goes before the rest of them', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const many = docs(12), space = { type: 'kb_space', id: 'ksp_1' } as const;
  const urgent: AuthzObject[] = [{ type: 'tenant', id: tenantId }, { type: 'channel', id: 'chn_1' }];
  await mark(...many, space);
  const { sync, sent } = slow(authz, 1000, async ({ id }) => {
    if (id === many[1].id) await mark(...urgent);
  });
  assert.equal(await sync.reconcile(tenantId), true, 'everything is confirmed');
  // The space first; five pushes are five seconds, after which the list is read again.
  assert.deepEqual(sent, names([space, ...many.slice(0, 4), ...urgent, ...many.slice(4)]));
  assert.deepEqual(await waiting(), []);
});

void test('a push that alone takes longer than the retry waits before it looks again still gets every object through', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const some = docs(3);
  await mark(...some);
  const { sync, sent } = slow(authz, 6000);
  assert.equal(await sync.reconcile(tenantId), true);
  assert.deepEqual(sent, names(some), 'each of them once');
  assert.deepEqual(await waiting(), []);
});

void test('two pushes that fail in a row end the round: they are not tried again at once, also when the time is up', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const some = docs(5);
  await mark(...some);
  let isDown = true;
  const { sync, sent } = slow(authz, 6000, ({ id }) => {
    if (isDown && id !== some[0].id) throw new AuthzUnavailable();
  });
  assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(sent, names(some.slice(0, 3)), 'the service is taken for down after the second one');
  assert.deepEqual(await waiting(), names(some.slice(1)));
  isDown = false;
  assert.equal(await sync.reconcile(tenantId), true, 'the next round goes on with what is left');
  assert.deepEqual(await waiting(), []);
});

void test('one object the service will not take does not hold back those behind it; it stays pending and is not let in', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, userId, mark, waiting } = await workspace(authz);
  const some = docs(4);
  const channel = { type: 'channel', id: 'chn_refused' } as const;
  await mark(channel, ...some);
  let refuses = true;
  const said: string[] = [];
  let time = 0;
  const sent: string[] = [];
  const sync = new TestAuthzSync(db, {
    ...authz,
    syncFence: async (forTenant, type, id) => {
      sent.push(type + ' ' + id);
      // Longer than the retry waits before it reads the list again: the refused one must not come back in the same round.
      time += 6000;
      if (refuses && id === channel.id) throw new AuthzUnavailable();
      return authz.syncFence(forTenant, type, id);
    },
  }, (message) => { said.push(message); }, { now: () => time, retry });
  for (const round of [1, 2]) {
    sent.length = 0;
    assert.equal(await sync.reconcile(tenantId), false, 'round ' + String(round) + ' is not complete');
    assert.deepEqual(sent, names(round === 1 ? [channel, ...some] : [channel]), 'round ' + String(round) + ': each of them once');
    assert.deepEqual(await waiting(), names([channel]), 'the documents went on; the channel waits');
  }
  // Not let in: a permission check on it answers 503.
  const session = { tenantId, userId };
  await assert.rejects(withSession(db, session, (tx) => sync.canJoinPublic(tx, session, channel.id)), AuthzUnavailable);
  // Said once per round in which the next push went through; the second round had no next one.
  assert.equal(said.filter((line) => line.includes('rounds in a row')).length, 1);
  assert.ok(said.some((line) => line.includes('channel ' + channel.id + ' failed 1 rounds in a row')), JSON.stringify(said));
  // A document behind it in the order, marked again: the refused channel passes over to it again.
  await mark(some[2]);
  sent.length = 0;
  assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(sent, names([channel, some[2]]));
  assert.ok(said.some((line) => line.includes('failed 2 rounds in a row')), JSON.stringify(said));
  refuses = false;
  assert.equal(await sync.reconcile(tenantId), true, 'taken once the service takes it');
  assert.deepEqual(await waiting(), []);
  // Taken once, it counts from one again when it is refused later.
  refuses = true;
  await mark(channel, some[0]);
  said.length = 0;
  assert.equal(await sync.reconcile(tenantId), false);
  assert.ok(said.some((line) => line.includes('channel ' + channel.id + ' failed 1 rounds in a row')), JSON.stringify(said));
});

void test('two objects in a row the service will not take do not hold back those behind them; they stay pending and are not let in', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, userId, mark, waiting } = await workspace(authz);
  const some = docs(3);
  // Next to each other in the order, before the documents.
  const stuck = [{ type: 'channel', id: 'chn_refused_1' }, { type: 'channel', id: 'chn_refused_2' }] as const;
  await mark(...stuck, ...some);
  let refuses = true;
  const { sync, sent } = slow(authz, 6000, ({ id }) => {
    if (refuses && stuck.some((object) => object.id === id)) throw new AuthzUnavailable();
  });
  // The first round cannot tell them from the service being down.
  assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(sent, names(stuck));
  assert.deepEqual(await waiting(), names([...stuck, ...some]));
  // From the next round on, the one that ended it goes last, so the documents go through between them. It stays last.
  for (const round of [2, 3]) {
    sent.length = 0;
    if (round === 3) await mark(...some);
    assert.equal(await sync.reconcile(tenantId), false, 'round ' + String(round) + ' is not complete');
    assert.deepEqual(sent, names([stuck[0], ...some, stuck[1]]), 'round ' + String(round));
    assert.deepEqual(await waiting(), names(stuck), 'round ' + String(round) + ': the documents went on; both channels wait');
  }
  // Not let in: a permission check on either answers 503.
  const session = { tenantId, userId };
  for (const object of stuck) {
    await assert.rejects(withSession(db, session, (tx) => sync.canJoinPublic(tx, session, object.id)), AuthzUnavailable, object.id);
  }
  refuses = false;
  sent.length = 0;
  assert.equal(await sync.reconcile(tenantId), true, 'taken once the service takes them');
  assert.deepEqual(sent, names(stuck));
  assert.deepEqual(await waiting(), []);
  // Taken once, the second one keeps its own place again.
  refuses = true;
  await mark(stuck[1], some[0]);
  sent.length = 0;
  assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(sent, names([stuck[1], some[0]]));
});

/** A permission service that will not take the objects named in `refused`; what the retry says and alerts is kept. */
function refusing(authz: Authz, refused: Set<string>,
  options: PassedOverOptions = {}) {
  const said: string[] = [], alerts: string[] = [];
  const sync = new TestAuthzSync(db, {
    ...authz,
    syncFence: async (tenantId, type, id) => {
      if (refused.has(type + ' ' + id)) throw new AuthzUnavailable();
      return authz.syncFence(tenantId, type, id);
    },
  }, (message) => { said.push(message); }, { ...options, alert: options.alert ?? ((message) => { alerts.push(message); }), retry });
  return { sync, said, alerts };
}

/** What the retry said of rounds in a row, as `id rounds`. */
const roundsSaid = (said: readonly string[]) => said.flatMap((line) => {
  const found = /^\[authz\] \S+ (\S+) failed (\d+) rounds in a row/.exec(line);
  return found ? [found[1] + ' ' + found[2]] : [];
});

void test('an object passed over the set number of rounds in a row tells on-call once; ten rounds by default', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const [stuck, next] = docs(2);
  await mark(stuck);
  for (const alertAfterRounds of [3, undefined]) {
    const { sync, alerts } = refusing(authz, new Set(names([stuck])), alertAfterRounds ? { alertAfterRounds } : {});
    const rounds = alertAfterRounds ?? 10;
    for (let round = 1; round <= rounds + 2; round += 1) {
      // The one behind it goes through every round, so the refused one is passed over every round.
      await mark(next);
      assert.equal(await sync.reconcile(tenantId), false);
      assert.equal(alerts.length, round < rounds ? 0 : 1, 'round ' + String(round) + ' of ' + String(rounds) + ': ' + JSON.stringify(alerts));
    }
    assert.ok(alerts[0].includes('kb_doc ' + stuck.id + ' of ' + tenantId + ' failed ' + String(rounds) + ' rounds in a row'), alerts[0]);
    assert.deepEqual(await waiting(), names([stuck]), 'it stays pending');
  }
});

void test('an object passed over fewer rounds than the set number, or taken in between, does not tell on-call', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const [stuck, next] = docs(2);
  const refused = new Set(names([stuck]));
  const { sync, said, alerts } = refusing(authz, refused, { alertAfterRounds: 3 });
  const round = async (taken: boolean) => {
    await mark(stuck, next);
    assert.equal(await sync.reconcile(tenantId), taken);
  };
  await round(false);
  await round(false);
  refused.clear();
  await round(true);
  assert.deepEqual(await waiting(), []);
  refused.add(names([stuck])[0]);
  await round(false);
  await round(false);
  assert.ok(said.some((line) => line.includes('kb_doc ' + stuck.id + ' failed 2 rounds in a row')), JSON.stringify(said));
  assert.ok(!said.some((line) => line.includes('failed 3 rounds in a row')), JSON.stringify(said));
  assert.deepEqual(alerts, [], 'counted from one again after it was taken');
});

void test('past the most objects counted, one that was not passed over in the last two rounds is dropped and counts from one again', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  // In order: each refused one has one the service takes behind it, so each is passed over.
  const all = docs(6), [first, middle, last] = [all[0], all[2], all[4]];
  const refused = new Set(names([first, middle]));
  const { sync, said } = refusing(authz, refused, { maxRefusals: 2 });
  const round = async (counted: string[], ...objects: AuthzObject[]) => {
    said.length = 0;
    await mark(...objects);
    assert.equal(await sync.reconcile(tenantId), false);
    assert.deepEqual(roundsSaid(said), counted);
  };
  await round([first.id + ' 1', middle.id + ' 1'], first, all[1], middle, all[3]);
  // The first is confirmed by another push than the retry's, so its count stays, but nothing passes it over any more.
  refused.delete(names([first])[0]);
  assert.equal(await sync.flush(tenantId, [first]), true);
  await round([middle.id + ' 2'], all[3]);
  // The last one comes in the second round without the first, and takes its place.
  refused.add(names([last])[0]);
  await round([middle.id + ' 3', last.id + ' 1'], all[3], last, all[5]);
  refused.delete(names([middle])[0]);
  await round([last.id + ' 2'], all[5]);
  refused.add(names([first])[0]);
  await round([first.id + ' 1', last.id + ' 3'], first, all[1], all[5]);
  assert.deepEqual(await waiting(), names([first, last]), 'both stay pending');
});

void test('past the most objects counted, one that was passed over in the last round keeps its place and its count', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark } = await workspace(authz);
  // The new one comes before the counted one in the order, so it is passed over before it.
  const [added, afterAdded, counted, afterCounted] = docs(4);
  const { sync, said } = refusing(authz, new Set(names([added, counted])), { maxRefusals: 1 });
  await mark(counted, afterCounted);
  assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(roundsSaid(said), [counted.id + ' 1']);
  said.length = 0;
  await mark(added, afterAdded, afterCounted);
  assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(roundsSaid(said), [counted.id + ' 2']);
});

void test('past the most objects counted, those counted first each tell on-call at the set number of rounds, and the rest are told of once together', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const all = docs(6), [first, middle, last] = [all[0], all[2], all[4]];
  const { sync, said, alerts } = refusing(authz, new Set(names([first, middle, last])), { alertAfterRounds: 3, maxRefusals: 2 });
  for (const round of [1, 2, 3, 4]) {
    said.length = 0;
    await mark(...all);
    assert.equal(await sync.reconcile(tenantId), false);
    assert.deepEqual(roundsSaid(said), [first.id + ' ' + String(round), middle.id + ' ' + String(round)]);
  }
  const reached = (object: AuthzObject) => '[authz] alert: kb_doc ' + object.id + ' of ' + tenantId + ' failed 3 rounds in a row while '
    + 'the next one went through; it stays pending until the permission service takes it';
  assert.deepEqual(alerts, [
    '[authz] alert: more than 2 objects are passed over at once; those of ' + tenantId + ' past that number are not counted one by one',
    reached(first), reached(middle),
  ]);
  assert.deepEqual(await waiting(), names([first, middle, last]), 'the one that is not counted stays pending too');
});

void test('once fewer objects are counted, one that was past the most is counted from one', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark } = await workspace(authz);
  const all = docs(6), [first, middle, last] = [all[0], all[2], all[4]];
  const refused = new Set(names([first, middle, last]));
  const { sync, said } = refusing(authz, refused, { maxRefusals: 2 });
  const round = async (counted: string[]) => {
    said.length = 0;
    await mark(...all);
    assert.equal(await sync.reconcile(tenantId), false);
    assert.deepEqual(roundsSaid(said), counted);
  };
  await round([first.id + ' 1', middle.id + ' 1']);
  refused.delete(names([middle])[0]);
  await round([first.id + ' 2', last.id + ' 1']);
  await round([first.id + ' 3', last.id + ' 2']);
});

void test('a tenant past the most objects counted does not keep those of another from being counted and told of', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const one = await workspace(authz), other = await workspace(authz);
  const all = docs(8), many = all.slice(0, 6), [stuck, next] = all.slice(6);
  const { sync, alerts } = refusing(authz, new Set(names([many[0], many[2], many[4], stuck])), { alertAfterRounds: 3, maxRefusals: 2 });
  for (const round of [1, 2, 3, 4]) {
    await one.mark(...many);
    await other.mark(stuck, next);
    assert.equal(await sync.reconcile(one.tenantId), false);
    assert.equal(await sync.reconcile(other.tenantId), false);
    const ofOther = alerts.filter((line) => line.includes(' of ' + other.tenantId + ' '));
    assert.equal(ofOther.length, round < 3 ? 0 : 1, 'round ' + String(round) + ': ' + JSON.stringify(alerts));
    if (round >= 3) assert.ok(ofOther[0].includes('kb_doc ' + stuck.id + ' of ' + other.tenantId + ' failed 3 rounds in a row'), ofOther[0]);
  }
  assert.equal(alerts.filter((line) => line.includes('more than 2 objects')).length, 1, JSON.stringify(alerts));
});

void test('on-call is told of each tenant that is past the most objects counted, also right after another', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const one = await workspace(authz), other = await workspace(authz);
  const all = docs(6), some = all.slice(0, 4);
  const { sync, alerts } = refusing(authz, new Set(names([all[0], all[2], all[4]])), { maxRefusals: 2 });
  const round = async ({ tenantId, mark }: typeof one, objects: AuthzObject[], told: string[]) => {
    await mark(...objects);
    assert.equal(await sync.reconcile(tenantId), false);
    assert.deepEqual(alerts, told.map((id) => '[authz] alert: more than 2 objects are passed over at once; those of ' + id
      + ' past that number are not counted one by one'));
  };
  // The other one has as many as are counted before the first goes past that number, and one more after it.
  await round(other, some, []);
  await round(one, all, [one.tenantId]);
  await round(other, all, [one.tenantId, other.tenantId]);
  await round(one, all, [one.tenantId, other.tenantId]);
});

void test('past the most tenants counted, the objects of another are counted once all those of one are confirmed', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const one = await workspace(authz), other = await workspace(authz);
  const [stuckOfOne, nextOfOne, stuckOfOther, nextOfOther] = docs(4);
  const refused = new Set(names([stuckOfOne, stuckOfOther]));
  const { sync, said } = refusing(authz, refused, { maxCountedTenants: 1 });
  const round = async (taken: boolean, counted: string[]) => {
    said.length = 0;
    await one.mark(stuckOfOne, nextOfOne);
    await other.mark(stuckOfOther, nextOfOther);
    assert.equal(await sync.reconcile(one.tenantId), taken);
    assert.equal(await sync.reconcile(other.tenantId), false);
    assert.deepEqual(roundsSaid(said), counted);
  };
  await round(false, [stuckOfOne.id + ' 1']);
  await round(false, [stuckOfOne.id + ' 2']);
  assert.deepEqual(await other.waiting(), names([stuckOfOther]), 'what is not counted stays pending, and the rest went on');
  refused.delete(names([stuckOfOne])[0]);
  await round(true, [stuckOfOther.id + ' 1']);
  await round(true, [stuckOfOther.id + ' 2']);
});

void test('past the most tenants counted, one with no object passed over in its last two rounds gives its place to another', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const one = await workspace(authz), other = await workspace(authz);
  const [stuckOfOne, nextOfOne, stuckOfOther, nextOfOther] = docs(4);
  const refused = new Set(names([stuckOfOne, stuckOfOther]));
  const { sync, said } = refusing(authz, refused, { maxCountedTenants: 1 });
  const roundOfOther = async (counted: string[]) => {
    said.length = 0;
    await other.mark(stuckOfOther, nextOfOther);
    assert.equal(await sync.reconcile(other.tenantId), false);
    assert.deepEqual(roundsSaid(said), counted);
  };
  await one.mark(stuckOfOne, nextOfOne);
  assert.equal(await sync.reconcile(one.tenantId), false);
  assert.deepEqual(roundsSaid(said), [stuckOfOne.id + ' 1']);
  await roundOfOther([]);
  // Confirmed by another push than the retry's, so its count stays.
  refused.delete(names([stuckOfOne])[0]);
  assert.equal(await sync.flush(one.tenantId, [stuckOfOne]), true);
  assert.equal(await sync.reconcile(one.tenantId), true);
  await roundOfOther([]);
  assert.equal(await sync.reconcile(one.tenantId), true);
  await roundOfOther([stuckOfOther.id + ' 1']);
  await roundOfOther([stuckOfOther.id + ' 2']);
});

void test('past the most tenants counted, only one with no object passed over in its last two rounds loses its place, and the other counts on', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const first = await workspace(authz), second = await workspace(authz), third = await workspace(authz);
  const [stuckOfFirst, nextOfFirst, stuckOfSecond, nextOfSecond, stuckOfThird, nextOfThird] = docs(6);
  const { sync, said } = refusing(authz, new Set(names([stuckOfFirst, stuckOfSecond, stuckOfThird])), { maxCountedTenants: 2 });
  await first.mark(stuckOfFirst, nextOfFirst);
  await second.mark(stuckOfSecond, nextOfSecond);
  for (const { tenantId } of [first, second]) assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(roundsSaid(said), [stuckOfFirst.id + ' 1', stuckOfSecond.id + ' 1']);
  said.length = 0;
  // Nothing goes through behind the one that is refused, so it is not passed over, and its count stays.
  for (const { tenantId } of [first, second, first, second]) assert.equal(await sync.reconcile(tenantId), false);
  assert.deepEqual(roundsSaid(said), [], 'control');
  await third.mark(stuckOfThird, nextOfThird);
  assert.equal(await sync.reconcile(third.tenantId), false);
  await second.mark(nextOfSecond);
  assert.equal(await sync.reconcile(second.tenantId), false);
  assert.deepEqual(roundsSaid(said), [stuckOfThird.id + ' 1', stuckOfSecond.id + ' 2']);
});

void test('an agent that a change holds is not counted as passed over, and the others keep their rounds in a row', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const agent = { type: 'agent', id: newId('agt') } as const;
  const [stuck, next] = docs(2);
  // The agent comes first in the order. Its push would fail as well.
  const { sync, said, alerts } = refusing(authz, new Set(names([agent, stuck])), { alertAfterRounds: 3 });
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const change = sync.withAgentHeld(tenantId, agent.id, () => ended);
  const round = async (counted: string[]) => {
    said.length = 0;
    await mark(next);
    assert.equal(await sync.reconcile(tenantId), false);
    assert.deepEqual(roundsSaid(said), counted);
  };
  await mark(agent, stuck);
  for (const count of [1, 2, 3]) await round([stuck.id + ' ' + String(count)]);
  assert.equal(alerts.length, 1, JSON.stringify(alerts));
  assert.ok(alerts[0].includes('kb_doc ' + stuck.id + ' of ' + tenantId + ' failed 3 rounds in a row'), alerts[0]);
  assert.deepEqual(await waiting(), names([agent, stuck]));
  // Once the change has ended, a failed push of the agent counts from one.
  end();
  await change;
  await mark({ type: 'kb_space', id: 'ksp_1' });
  await round([agent.id + ' 1', stuck.id + ' 4']);
});

void test('up to the most objects counted, every one passed over keeps its rounds in a row', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark } = await workspace(authz);
  const all = docs(6), [first, middle, last] = [all[0], all[2], all[4]];
  const refused = new Set(names([first, middle, last]));
  const { sync, said, alerts } = refusing(authz, refused, { maxRefusals: 3 });
  await mark(...all);
  assert.equal(await sync.reconcile(tenantId), false);
  said.length = 0;
  await mark(all[1], all[3], all[5]);
  assert.equal(await sync.reconcile(tenantId), false);
  for (const object of [first, middle, last]) {
    assert.ok(said.some((line) => line.includes('kb_doc ' + object.id + ' failed 2 rounds in a row')), JSON.stringify(said));
  }
  assert.deepEqual(alerts, [], 'on-call is not told while all of them are counted');
});

void test('past the most objects counted, on-call is told once, and once more after fewer are counted', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark } = await workspace(authz);
  const all = docs(6), [first, middle, last] = [all[0], all[2], all[4]];
  const refused = new Set(names([first, middle, last]));
  const { sync, alerts } = refusing(authz, refused, { maxRefusals: 2 });
  const round = async (told: number) => {
    await mark(...all);
    assert.equal(await sync.reconcile(tenantId), false);
    assert.equal(alerts.length, told, JSON.stringify(alerts));
  };
  await round(1);
  assert.ok(alerts[0].startsWith('[authz] alert: more than 2 objects are passed over at once'), alerts[0]);
  await round(1);
  // The middle and the last are taken, so only the first is counted; when all three are passed over again, it is told again.
  refused.delete(names([middle])[0]);
  refused.delete(names([last])[0]);
  await round(1);
  names([middle, last]).forEach((name) => refused.add(name));
  await round(2);
  // Two are counted, and both are confirmed by another push than the retry's. In the second round without them another
  // one is passed over: it takes the place of one of them, and that is told as well.
  refused.delete(names([last])[0]);
  refused.delete(names([middle])[0]);
  await round(2);
  refused.add(names([middle])[0]);
  await round(2);
  refused.clear();
  assert.equal(await sync.flush(tenantId, [first, middle]), true);
  assert.equal(await sync.reconcile(tenantId), true);
  refused.add(names([last])[0]);
  await mark(last, all[5]);
  assert.equal(await sync.reconcile(tenantId), false);
  assert.equal(alerts.length, 3, JSON.stringify(alerts));
  assert.equal(alerts[2], '[authz] alert: more than 2 objects are passed over at once; the one passed over longest ago counts its rounds '
    + 'in a row from one again');
});

void test('when on-call cannot be told, the notice goes to the log and the retry goes on', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const [stuck, next] = docs(2);
  const { sync, said } = refusing(authz, new Set(names([stuck])), {
    alertAfterRounds: 1,
    alert: () => { throw new Error('the on-call service is down'); },
  });
  await mark(stuck, next);
  assert.equal(await sync.reconcile(tenantId), false);
  assert.ok(said.some((line) => line.startsWith('[authz] alert: kb_doc ' + stuck.id)
    && line.endsWith('(the on-call notice could not be sent)')), JSON.stringify(said));
  assert.deepEqual(await waiting(), names([stuck]), 'the one behind it was pushed');
});

void test('the on-call channel gets the totals once after a round in which several objects reached the set number, and nothing after other rounds', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark } = await workspace(authz);
  const [first, second, third, fourth] = docs(4);
  const notices: OnCallNotice[] = [];
  const { sync, alerts } = refusing(authz, new Set(names([first, third])), {
    alertAfterRounds: 2, notify: (notice) => { notices.push(notice); },
  });
  await mark(first, third);
  for (const [round, count] of [[1, 0], [2, 1], [3, 1], [4, 1]] as const) {
    await mark(second, fourth);
    assert.equal(await sync.reconcile(tenantId), false, 'control: two objects are not taken');
    assert.equal(notices.length, count, 'round ' + String(round));
  }
  assert.equal(alerts.length, 2, 'control: the log has a line for each');
  assert.deepEqual(notices, [{ workspaces: 1, objects: 2, longestWaitMs: 0 }], 'numbers and nothing else');
});

void test('when the on-call channel throws or rejects, the log says it and the next workspace is still pushed', { timeout: 60_000 }, async () => {
  // A failure nobody takes is kept here for the last line, so what is asserted decides about this test.
  const nobodyTook: unknown[] = [];
  const keep = (error: unknown) => { nobodyTook.push(error); };
  const usual = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection').on('unhandledRejection', keep);
  try {
    for (const notify of [
      () => { throw new Error('the channel is down'); },
      () => Promise.reject(new Error('the channel is down')),
    ]) {
      const authz = memoryAuthz();
      const [here, other] = [await workspace(authz), await workspace(authz)];
      const [stuck, next] = docs(2);
      const { sync, said, alerts } = refusing(authz, new Set(names([stuck])), { alertAfterRounds: 1, notify });
      await here.mark(stuck, next);
      await other.mark(next);
      assert.equal(await sync.reconcile(here.tenantId), false);
      assert.equal(alerts.length, 1, 'control: on-call is told in the log');
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(said.includes('[authz] the on-call notice could not be handed over'), JSON.stringify(said));
      assert.equal(await sync.reconcile(other.tenantId), true);
      assert.deepEqual([await here.waiting(), await other.waiting()], [names([stuck]), []]);
    }
    assert.deepEqual(nobodyTook, []);
  } finally {
    process.off('unhandledRejection', keep);
    for (const listener of usual) process.on('unhandledRejection', listener);
  }
});

void test('a round does not wait for the on-call channel', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const [stuck, next] = docs(2);
  let calls = 0;
  const { sync } = refusing(authz, new Set(names([stuck])), {
    alertAfterRounds: 1, notify: () => { calls += 1; return new Promise(() => undefined); },
  });
  await mark(stuck, next);
  const ended = await Promise.race([
    sync.reconcile(tenantId).then(() => 'the round ended'),
    new Promise((resolve) => setTimeout(() => { resolve('the round still waits after five seconds'); }, 5000).unref()),
  ]);
  assert.equal(calls, 1, 'control: the channel was called');
  assert.equal(ended, 'the round ended');
  assert.deepEqual(await waiting(), names([stuck]));
});

void test('the rounds before on-call is told and the most objects counted are whole numbers of 1 or more', () => {
  const authz = memoryAuthz();
  const make = (name: 'alertAfterRounds' | 'maxRefusals', value: number) => () => new TestAuthzSync(db, authz, () => undefined,
    { ...(name === 'alertAfterRounds' ? { alertAfterRounds: value } : { maxRefusals: value }), retry });
  for (const name of ['alertAfterRounds', 'maxRefusals'] as const) {
    for (const value of [0, 1.5]) {
      assert.throws(make(name, value), new RegExp(name + ' must be a whole number of 1 or more'), name + ' ' + String(value));
    }
    assert.doesNotThrow(make(name, 1), name + ' 1');
  }
});

void test('the most tenants whose objects are counted is a whole number of 1 or more', () => {
  const make = (maxCountedTenants: number) => () => new TestAuthzSync(db, memoryAuthz(), () => undefined, { maxCountedTenants, retry });
  for (const value of [0, 1.5]) assert.throws(make(value), /maxCountedTenants must be a whole number of 1 or more/, String(value));
  assert.doesNotThrow(make(1));
});

void test('the retry can be stopped while many documents wait; they are pushed after the next start', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const { tenantId, mark, waiting } = await workspace(authz);
  const many = docs(12);
  await mark(...many);
  const sent = await new Promise<string[]>((resolve, reject) => {
    let isStopping = false;
    const pushing: ReturnType<typeof slow> = slow(authz, 1000, async ({ id }) => {
      if (id !== many[1].id || isStopping) return;
      isStopping = true;
      // Long enough that more rounds are due: they must not go on after the stop either.
      await new Promise((next) => setTimeout(next, 50));
      pushing.sync.stop().then(() => { resolve([...pushing.sent]); }, reject);
    });
    pushing.sync.start([tenantId], 5);
  });
  assert.deepEqual(sent, names([{ type: 'tenant', id: tenantId }, ...many.slice(0, 4)]), 'the five of the segment under way');
  assert.deepEqual(await waiting(), names(many.slice(4)));
  const next = slow(authz, 1000);
  next.sync.start([tenantId], 5);
  try {
    await settled(admin, tenantId);
  } finally {
    await next.sync.stop();
  }
});

const commit = 'c'.repeat(40);
/** The person's Bridge has sent these files for a source of its own, in which the folder 頁 is set up for everybody;
 *  `finish` is the last request, which writes them. */
async function sentFiles({ tenantId, userId, confirm }: Awaited<ReturnType<typeof workspace>>, kb: KbService, trigger: 'schedule' | 'import',
  paths: readonly string[]) {
  const sourceId = newId('kbs'), bridge = newId('brg'), runId = newId('kbr'), space = newId('ksp'), session = { tenantId, userId };
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${sourceId}, ${tenantId}, 'FAKE retry', ${'example/fake-' + sourceId}, 'main', ${userId}, 60, ${userId})`.execute(tx);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, awaiting_setup)
      values (${space}, ${tenantId}, ${sourceId}, '頁', 'tenant', true)`.execute(tx);
    await openSpaces(tx, tenantId, [space]);
    await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status, requested_by)
      values (${runId}, ${tenantId}, ${sourceId}, ${trigger}, 'queued', ${trigger === 'import' ? userId : null})`.execute(tx);
  });
  await confirm({ type: 'kb_space', id: space });
  assert.equal((await kb.claim(session, bridge))?.run_id, runId);
  const changes = paths.map((path): KbChange => ({ op: 'upsert', path, content: '---\nclassification: public\n---\n\n內容\n',
    author: 'FAKE Writer', authored_at: '2026-01-02T03:04:05+08:00' }));
  assert.equal(await kb.applyChanges(session, bridge, runId, commit, changes), changes.length);
  const stored = async () => (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}
    order by path collate "C"`.execute(admin)).rows.map((row) => row.id);
  return { session, sourceId, stored, finish: () => kb.complete(session, bridge, runId, 'succeeded', commit, null) };
}

void test('a sync pushes its new spaces before its documents, also when there is no time for all of them', { timeout: 60_000 }, async () => {
  const authz = memoryAuthz();
  const home = await workspace(authz);
  const { sync, sent } = slow(authz, 1000);
  // Each folder is met after documents of the one before.
  const sending = await sentFiles(home, new KbService(db, sync, () => undefined), 'schedule',
    ['甲', '乙'].flatMap((folder) => [1, 2, 3].map((page) => folder + '/' + String(page) + '.md')));
  assert.equal(await sending.finish(), true);
  assert.deepEqual(sent.map((name) => name.split(' ')[0]), ['kb_space', 'kb_space', 'kb_doc', 'kb_doc', 'kb_doc']);
  assert.deepEqual((await home.waiting()).map((name) => name.split(' ')[0]), ['kb_doc', 'kb_doc', 'kb_doc']);
});

void test('when the process ends between the commit and the push, the new documents are read after the restart or the next retry', { timeout: 60_000 }, async () => {
  for (const trigger of ['schedule', 'import'] as const) {
    for (const way of ['restart', 'retry'] as const) {
      const say = trigger + ', ' + way + ': ';
      const authz = memoryAuthz();
      const home = await workspace(authz);
      const dying = new TestAuthzSync(db, authz, () => undefined, { retry });
      dying.flush = () => Promise.reject(new Error('the process ends here'));
      const sending = await sentFiles(home, new KbService(db, dying, () => undefined), trigger, ['頁/一.md', '頁/二.md']);
      await assert.rejects(sending.finish(), /the process ends here/);
      const written = await sending.stored();
      assert.equal(written.length, 2, say + 'both are committed');
      assert.deepEqual(await home.waiting(), written.map((id) => 'kb_doc ' + id).sort(), say + 'and wait');
      const seen = async (sync: TestAuthzSync) => {
        const tree = JSON.stringify(await new KbService(db, sync, () => undefined).tree(sending.session, 'person', sending.sourceId));
        return written.filter((id) => tree.includes(id));
      };
      // After a restart the in-memory permission service is empty, as it is for a new API process.
      const next = new TestAuthzSync(db, way === 'restart' ? memoryAuthz() : authz, () => undefined, { retry });
      assert.deepEqual(await seen(next), [], say + 'nobody reads them yet');
      assert.equal(await (way === 'restart' ? next.rebuild(home.tenantId) : next.reconcile(home.tenantId)), true, say + 'confirmed');
      assert.deepEqual(await home.waiting(), [], say + 'nothing waits');
      assert.deepEqual(await seen(next), written, say + 'now they are read');
    }
  }
});

/** Records the objects of every mark that takes more than one object (the restart's), and rolls the first `deadlocks`
 *  of them back the way Postgres does when two transactions wait on each other. */
class MarkingSync extends TestAuthzSync {
  readonly marked: string[][] = [];
  deadlocks = 0;
  override async markPending(tx: Parameters<TestAuthzSync['markPending']>[0], tenantId: string, objects: readonly AuthzObject[]) {
    await super.markPending(tx, tenantId, objects);
    if (objects.length < 2) return;
    this.marked.push(names(objects));
    if (this.deadlocks === 0) return;
    this.deadlocks -= 1;
    await sql`do $$ begin raise exception 'deadlock detected' using errcode = '40P01'; end $$`.execute(tx);
  }
}

/** A workspace with a few confirmed objects of several kinds, the ids in an order that differs by collation. */
async function restartFixture() {
  const authz = memoryAuthz();
  const home = await workspace(authz);
  const objects: AuthzObject[] = [
    { type: 'channel', id: 'chn_a' }, { type: 'agent', id: 'agt_a' }, { type: 'org_unit', id: 'oun_a' },
    { type: 'channel', id: 'chn_B' }, { type: 'agent', id: 'agt_B' }, { type: 'org_unit', id: 'oun_B' },
  ];
  for (const object of objects) await home.confirm(object);
  const logged: string[] = [];
  const sync = new MarkingSync(db, authz, (line) => { logged.push(line); }, { retry });
  return { ...home, sync, logged };
}

void test('a restart marks departments first, then by kind, each kind by id in byte order (upper case before lower)', async () => {
  const { tenantId, sync, waiting } = await restartFixture();
  assert.equal(await sync.rebuild(tenantId), true);
  assert.deepEqual(sync.marked, [[
    'tenant ' + tenantId, 'org_unit oun_B', 'org_unit oun_a',
    'agent agt_B', 'agent agt_a', 'channel chn_B', 'channel chn_a',
  ]]);
  assert.deepEqual(await waiting(), []);
});

void test('a restart whose marking is rolled back once by a deadlock marks again and confirms everything', async () => {
  const { tenantId, sync, logged, waiting } = await restartFixture();
  sync.deadlocks = 1;
  assert.equal(await sync.rebuild(tenantId), true);
  assert.equal(sync.marked.length, 2, 'marked twice');
  assert.deepEqual(sync.marked[1], sync.marked[0], 'in the same order');
  assert.ok(logged.includes('[authz] rebuild met a deadlock; marking again'), logged.join('\n'));
  assert.equal(sync.deadlocks, 0);
  assert.deepEqual(await waiting(), []);
});

void test('a restart rolled back by a deadlock twice gives up with that error and leaves nothing half marked', async () => {
  const { tenantId, sync, waiting } = await restartFixture();
  sync.deadlocks = 2;
  await assert.rejects(sync.rebuild(tenantId), { code: '40P01' });
  assert.equal(sync.marked.length, 2, 'tried once more, not again after that');
  assert.deepEqual(await waiting(), []);
});
