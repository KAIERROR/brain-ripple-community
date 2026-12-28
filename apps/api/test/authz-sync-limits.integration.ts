import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import type { SyncLimits } from '../src/authz-sync-limits.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { TestAuthzSync } from './fga-test.ts';

// How long the permission sync waits for its database, for a round that does not come back and when it stops. A limit that
// has to be reached is set short; every other wait of a test only has an upper end far above what it takes.
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
// The role of the permission sync: the one of the requests may not insert or update a row of authz_sync itself.
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});
const channel: AuthzObject = { type: 'channel', id: 'chn_1' };
const stoppedEarly = '[authz] stopped while a round or a read was under way; what it has not confirmed stays pending';

/** Milliseconds between two rounds, and between two reads, of a retry that a test starts. */
const every = 5;
async function until(what: string, reached: () => boolean | Promise<boolean>) {
  const end = Date.now() + 15_000;
  while (!await reached()) {
    assert.ok(Date.now() < end, 'not reached in time: ' + what);
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

/** What `work` answers, or a failure when it has not answered after a long time. */
async function answer<T>(what: string, work: Promise<T>) {
  let hasEnded = false;
  const end = () => { hasEnded = true; };
  work.then(end, end);
  await until(what, () => hasEnded);
  return work;
}

/** Something to wait for until `release` is called. */
function hold() {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { release, released };
}

/** The permission sync with these limits. It counts the pushes that reach the permission service. */
function syncWith(limits: Partial<SyncLimits> = {}, syncDb?: ReturnType<typeof openDb>) {
  const lines: string[] = [], pushed: string[] = [], fga = memoryAuthz();
  const syncFence = fga.syncFence.bind(fga);
  fga.syncFence = (tenantId, type, id) => {
    pushed.push(type + ':' + id);
    return syncFence(tenantId, type, id);
  };
  const sync = new TestAuthzSync(db, fga, (message) => { lines.push(message); },
    { limits, retry: { off: 'the test runs every round itself' }, ...(syncDb && { syncDb }) });
  return { sync, fga, lines, pushed };
}

/** A new workspace, nothing of which waits. */
async function workspace() {
  const tenantId = 'tnt_' + randomUUID().replaceAll('-', '').slice(0, 24);
  await sql`insert into tenants (id, name) values (${tenantId}, 'limits fixture')`.execute(admin);
  const { sync } = syncWith();
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.equal(await sync.reconcile(tenantId), true);
  return tenantId;
}

async function isPending(tenantId: string, { type, id }: AuthzObject) {
  const { rows } = await sql<{ pending: boolean }>`select synced_version < version as pending from authz_sync
    where tenant_id = ${tenantId} and object_type = ${type} and object_id = ${id}`.execute(admin);
  assert.equal(rows.length, 1, 'the object has a row');
  return rows[0]?.pending;
}

/** Asks whether a member may join the channel. */
const ask = (sync: TestAuthzSync, tenantId: string) => {
  const session = { tenantId, userId: 'usr_member' };
  return withSession(db, session, (tx) => sync.canJoinPublic(tx, session, channel.id));
};

/** Until `release`, another transaction has locked the row of the object. */
async function holdRow(tenantId: string, { type, id }: AuthzObject) {
  const { release, released } = hold();
  let holder: number | undefined;
  const done = admin.transaction().execute(async (tx) => {
    await sql`select 1 from authz_sync where tenant_id = ${tenantId} and object_type = ${type} and object_id = ${id}
      for update`.execute(tx);
    holder = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]?.pid;
    await released;
  });
  await until('the row is locked', () => holder !== undefined);
  const isWaitedFor = async () => (await sql`select from pg_stat_activity where ${holder}::int = any(pg_blocking_pids(pid))`
    .execute(admin)).rows.length > 0;
  return { isWaitedFor, release: () => { release(); return done; } };
}

/** Until `release`, the only connection of `own` is taken. */
async function takeConnection(own: ReturnType<typeof openDb>) {
  const { release, released } = hold();
  let isTaken = false;
  const done = own.transaction().execute(async (tx) => {
    await sql`select 1`.execute(tx);
    isTaken = true;
    await released;
  });
  await until('the connection is taken', () => isTaken);
  return { release: () => { release(); return done; } };
}

/** Counts how often the timer of the rounds has run. */
function countTimer(sync: TestAuthzSync) {
  const unreadMs = sync.late.unreadMs.bind(sync.late);
  let count = 0;
  // Asked once for the only tenant each time the timer runs.
  sync.late.unreadMs = (tenantId, since) => {
    count += 1;
    return unreadMs(tenantId, since);
  };
  return () => count;
}

/** Lets everything go on that waits for no timer, connection or file. */
async function goOn() {
  for (let step = 0; step < 2000; step += 1) await Promise.resolve();
}

void test('a transaction of the permission sync has a statement limit unless told otherwise; its pool has none', async () => {
  const tenantId = await workspace();
  const { sync } = syncWith({}, db);
  const setting = sql<{ value: string }>`select current_setting('statement_timeout') as value`;
  const ofPool = (await setting.execute(db)).rows[0]?.value;
  const inTransaction = await withSystemTenant(sync.syncDb, tenantId, (tx) => setting.execute(tx));
  assert.equal(inTransaction.rows[0]?.value, '1min');
  assert.notEqual(ofPool, '1min', 'control: the limit is not the one of the pool');
  assert.equal((await setting.execute(sync.syncDb)).rows[0]?.value, ofPool, 'a statement outside a transaction');
  assert.equal((await setting.execute(db)).rows[0]?.value, ofPool, 'the pool afterwards');
});

void test('a push whose statement takes too long is cut off and its object stays pending', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const { sync, pushed } = syncWith({ statementMs: 200 });
  const patient = syncWith().sync;
  await patient.markPendingCommitted(tenantId, channel);
  const row = await holdRow(tenantId, channel);
  try {
    assert.equal(await answer('the push ends', sync.flush(tenantId, [channel])), false);
    assert.deepEqual(pushed, [], 'cut off while it waits for the row');
    assert.equal(await isPending(tenantId, channel), true);
    await assert.rejects(ask(patient, tenantId), AuthzUnavailable);
  } finally {
    await row.release();
  }
  assert.equal(await patient.reconcile(tenantId), true, 'the next round takes it');
  assert.equal(await isPending(tenantId, channel), false);
  await assert.doesNotReject(ask(patient, tenantId));
});

void test('a push that gets no database connection in time gives up and its object stays pending', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const own = openDb(syncUrl, undefined, { max: 1 });
  const { sync } = syncWith({ connectionWaitMs: 200 }, own);
  const patient = syncWith().sync;
  await patient.markPendingCommitted(tenantId, channel);
  const connection = await takeConnection(own);
  try {
    assert.equal(await answer('the push ends', sync.flush(tenantId, [channel])), false);
    assert.equal(await isPending(tenantId, channel), true);
    await assert.rejects(ask(patient, tenantId), AuthzUnavailable);
  } finally {
    await connection.release();
    await own.destroy();
  }
  assert.equal(await patient.reconcile(tenantId), true, 'the next round takes it');
  assert.equal(await isPending(tenantId, channel), false);
});

void test('a push that has given up waiting for a connection does nothing once it gets one', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const own = openDb(syncUrl, undefined, { max: 1 });
  try {
    const { sync, pushed } = syncWith({ connectionWaitMs: 200 }, own);
    const patient = syncWith({}, own);
    await patient.sync.markPendingCommitted(tenantId, channel);
    const connection = await takeConnection(own);
    try {
      assert.equal(await answer('the push ends', sync.flush(tenantId, [channel])), false);
    } finally {
      await connection.release();
    }
    // The pool has one connection and serves in order: when this is answered, the turn of the push is over.
    await sql`select 1`.execute(own);
    assert.deepEqual(pushed, []);
    assert.equal(await isPending(tenantId, channel), true);

    assert.equal(await answer('the push of the control ends', patient.sync.flush(tenantId, [channel])), true,
      'control: a push that has not given up goes through on the same connection');
    assert.deepEqual(patient.pushed, ['channel:' + channel.id]);
    assert.equal(await isPending(tenantId, channel), false);
  } finally {
    await own.destroy();
  }
});

void test('the rebuild waits longer than other statements for a row it marks', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const { sync } = syncWith({ statementMs: 500 });
  const patient = syncWith().sync;
  await patient.markPendingCommitted(tenantId, channel);
  assert.equal(await patient.reconcile(tenantId), true);
  // The mark is what is tested, not the round after it.
  sync.reconcile = () => Promise.resolve(true);
  const row = await holdRow(tenantId, channel);
  let hasEnded = false;
  const end = () => { hasEnded = true; };
  const rebuilt = sync.rebuild(tenantId);
  rebuilt.then(end, end);
  try {
    await until('the mark waits for the row', async () => hasEnded || await row.isWaitedFor());
    const since = Date.now();
    await until('twice as long as other statements may take', () => hasEnded || Date.now() - since > 1000);
    assert.equal(hasEnded, false, 'the rebuild still waits');
  } finally {
    await row.release();
  }
  assert.equal(await answer('the rebuild ends', rebuilt), true);
  assert.equal(await isPending(tenantId, channel), true, 'marked');
});

void test('while a round does not come back, only one more waits, however many fall due', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const { sync } = syncWith();
  const { release, released } = hold();
  const timerRuns = countTimer(sync);
  let rounds = 0;
  sync.reconcile = () => {
    rounds += 1;
    return released.then(() => true);
  };
  sync.start([tenantId], every, every);
  try {
    await until('the round of the start', () => rounds === 1);
    const before = timerRuns();
    await until('twenty more rounds fall due', () => timerRuns() >= before + 20);
    assert.equal(rounds, 1, 'none runs beside it');
    release();
    // No timer runs in here, so no further round falls due.
    await goOn();
    assert.equal(rounds, 2);
    await until('the retry goes on', () => rounds >= 4);
  } finally {
    release();
    await sync.stop();
  }
});

void test('while a read of what waits does not come back, only one more waits, however many fall due', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const { sync } = syncWith();
  const { release, released } = hold();
  const timerRuns = countTimer(sync);
  let reads = 0;
  sync.lookAt = () => {
    reads += 1;
    return released;
  };
  // The timer of the reads is set after the one of the rounds and is as long.
  sync.start([tenantId], every, every);
  try {
    await until('the read of the start', () => reads === 1);
    const before = timerRuns();
    await until('twenty more reads fall due', () => timerRuns() >= before + 20);
    assert.equal(reads, 1, 'none runs beside it');
    release();
    await goOn();
    assert.equal(reads, 2);
    await until('the reads go on', () => reads >= 4);
  } finally {
    release();
    await sync.stop();
  }
});

void test('a stop ends though a push does not come back; the object of that push stays pending until it does', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const tenant: AuthzObject = { type: 'tenant', id: tenantId };
  const { sync, fga, lines } = syncWith({ stopWaitMs: 200 });
  const { release, released } = hold();
  const syncFence = fga.syncFence.bind(fga);
  let isHeld = false;
  fga.syncFence = async (...object) => {
    isHeld = true;
    await released;
    return syncFence(...object);
  };
  sync.start([tenantId], every, every);
  try {
    await until('the push', () => isHeld);
    await answer('the stop ends', sync.stop());
    assert.ok(lines.includes(stoppedEarly), JSON.stringify(lines));
    assert.equal(await isPending(tenantId, tenant), true);
  } finally {
    release();
  }
  await until('the push comes back and confirms its object', async () => !await isPending(tenantId, tenant));

  const idle = syncWith();
  idle.sync.start([tenantId], every, every);
  await idle.sync.stop();
  assert.ok(!idle.lines.includes(stoppedEarly), 'control: a stop that waited for everything says nothing');
});

void test('a start after such a stop does not wait for the round that has not come back', { timeout: 60_000 }, async () => {
  const tenantId = await workspace();
  const { sync } = syncWith({ stopWaitMs: 200 });
  const { release, released } = hold();
  let rounds = 0;
  sync.reconcile = () => {
    rounds += 1;
    return released.then(() => true);
  };
  try {
    sync.start([tenantId], every, every);
    await until('the round of the first start', () => rounds === 1);
    await answer('the stop ends', sync.stop());
    sync.start([tenantId], every, every);
    await until('the round of the second start', () => rounds === 2);
  } finally {
    release();
    await sync.stop();
  }
});
