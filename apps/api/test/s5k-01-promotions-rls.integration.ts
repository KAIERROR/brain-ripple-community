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

const refused = { code: '42501' };
const invalid = { code: '23514' };

/** A company with asker, other and third; a DM between asker and other; a public and a private channel of asker's. */
async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5k01_' + suffix;
  const ids = Object.fromEntries(['asker', 'other', 'third'].map((name) => [name, 'usr_s5k01_' + name + '_' + suffix]));
  const [userA, userB] = [ids.asker, ids.other].sort();
  const dmId = 'dm_s5k01_' + suffix;
  const dmMessages = ['dmm_s5k01_1_' + suffix, 'dmm_s5k01_2_' + suffix];
  const open = 'chn_s5k01_open_' + suffix;
  const closed = 'chn_s5k01_closed_' + suffix;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5k-01 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5k-01 fixture', ${tenantId}, now())`
      .execute(tx);
    for (const id of Object.values(ids)) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
    }
    await sql`insert into dm_conversations (id, tenant_id, user_a, user_b) values (${dmId}, ${tenantId}, ${userA}, ${userB})`
      .execute(tx);
    for (const [index, id] of dmMessages.entries()) {
      await sql`insert into dm_messages (id, tenant_id, dm_id, seq, body, author_id)
        values (${id}, ${tenantId}, ${dmId}, ${index + 1}, '假資料訊息', ${ids.asker})`.execute(tx);
    }
    for (const [id, visibility] of [[open, 'public'], [closed, 'private']] as const) {
      await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
        values (${id}, ${tenantId}, ${id}, ${visibility}, ${ids.asker}, 'internal')`.execute(tx);
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenantId}, ${id}, ${ids.asker}, 'owner')`.execute(tx);
    }
  });
  const as = <T>(who: string, operation: Parameters<typeof withSession<T>>[2]) =>
    withSession(db, { tenantId, userId: ids[who] }, operation);
  const prm = () => 'prm_s5k01_' + randomUUID().slice(0, 12);
  /** A pending DM request from asker to other, as the app writes it. */
  async function request(messages = dmMessages.slice(0, 1)) {
    const id = prm();
    await as('asker', (tx) => sql`insert into message_promotions (id, tenant_id, source_kind, dm_id, message_ids, target_kind,
      title, counterpart_id, status) values (${id}, ${tenantId}, 'dm', ${dmId}, ${messages}, 'work_item', '假標題',
      ${ids.other}, 'pending')`.execute(tx));
    return id;
  }
  async function row(id: string) {
    return (await sql<{ status: string; requested_by: string; decided_at: Date | null; expires_at: Date | null; created_at: Date;
      result_object_id: string | null; message_ids: string[] }>`select status, requested_by, decided_at, expires_at, created_at,
      result_object_id, message_ids from message_promotions where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  }
  const sees = (who: string, id: string) => as(who, async (tx) => (await sql`select 1 from message_promotions
    where id = ${id}`.execute(tx)).rows.length === 1);
  const setStatus = (who: string, id: string, status: string, result: string | null = null) => as(who, async (tx) =>
    Number((await sql`update message_promotions set status = ${status}, result_object_id = ${result}
      where id = ${id}`.execute(tx)).numAffectedRows ?? 0));
  return { tenantId, ids, dmId, dmMessages, open, closed, as, prm, request, row, sees, setStatus };
}

void test(' a DM request: stamped by the database, seen only by its two people', async () => {
  const f = await fixture();
  const id = await f.request();
  const made = await f.row(id);
  assert.equal(made.status, 'pending');
  assert.equal(made.requested_by, f.ids.asker);
  assert.equal(made.decided_at, null);
  assert.equal(made.expires_at?.getTime(), made.created_at.getTime() + 7 * 86_400_000);
  assert.equal(await f.sees('asker', id), true);
  assert.equal(await f.sees('other', id), true);
  assert.equal(await f.sees('third', id), false);
  // Another company with the same user id still sees nothing.
  const elsewhere = await fixture();
  assert.equal(await withSession(db, { tenantId: elsewhere.tenantId, userId: f.ids.other }, async (tx) =>
    (await sql`select 1 from message_promotions where id = ${id}`.execute(tx)).rows.length), 0);
  // The app cannot name who asked, nor the time stamps.
  await assert.rejects(f.as('asker', (tx) => sql`insert into message_promotions (id, tenant_id, source_kind, dm_id,
    message_ids, target_kind, title, counterpart_id, status, requested_by) values (${f.prm()}, ${f.tenantId}, 'dm', ${f.dmId},
    ${f.dmMessages.slice(0, 1)}, 'work_item', 't', ${f.ids.other}, 'pending', ${f.ids.other})`.execute(tx)), refused);
  await assert.rejects(f.as('asker', (tx) => sql`insert into message_promotions (id, tenant_id, source_kind, dm_id,
    message_ids, target_kind, title, counterpart_id, status, expires_at) values (${f.prm()}, ${f.tenantId}, 'dm', ${f.dmId},
    ${f.dmMessages.slice(0, 1)}, 'work_item', 't', ${f.ids.other}, 'pending', now() + interval '1 year')`.execute(tx)), refused);
});

void test(' only a person of the DM asks, only the other one is asked, and it starts pending as a work item', async () => {
  const f = await fixture();
  const insert = (who: string, counterpart: string, status = 'pending', target = 'work_item', messages = f.dmMessages.slice(0, 1)) =>
    f.as(who, (tx) => sql`insert into message_promotions (id, tenant_id, source_kind, dm_id, message_ids, target_kind, title,
      counterpart_id, status, result_object_id) values (${f.prm()}, ${f.tenantId}, 'dm', ${f.dmId}, ${messages}, ${target}, 't',
      ${f.ids[counterpart]}, ${status}, ${status === 'accepted' ? 'wi_s5k01_x' : null})`.execute(tx));
  await assert.rejects(insert('third', 'other'), refused);
  await assert.rejects(insert('asker', 'third'), refused);
  await assert.rejects(insert('asker', 'asker'), (error: { code?: string }) => ['42501', '23514'].includes(error.code ?? ''));
  await assert.rejects(insert('asker', 'other', 'accepted'), (error: { code?: string }) => ['42501', '23514'].includes(error.code ?? ''));
  await assert.rejects(insert('asker', 'other', 'pending', 'decision'), invalid);
  await assert.rejects(insert('asker', 'other', 'pending', 'work_item', [f.dmMessages[0], f.dmMessages[0]]), invalid);
  await assert.rejects(insert('asker', 'other', 'pending', 'work_item', ['msg_s5k01_wrong_kind']), invalid);
  await insert('other', 'asker');
  await insert('asker', 'other', 'pending', 'work_item', f.dmMessages);
});

void test(' the other person accepts or declines, the asker only withdraws, a third person changes nothing', async () => {
  const f = await fixture();
  const first = await f.request();
  await assert.rejects(f.setStatus('asker', first, 'accepted', 'wi_s5k01_a'), refused);
  await assert.rejects(f.setStatus('asker', first, 'declined'), refused);
  await assert.rejects(f.setStatus('other', first, 'withdrawn'), refused);
  assert.equal(await f.setStatus('third', first, 'expired'), 0);
  assert.equal(await f.setStatus('other', first, 'accepted', 'wi_s5k01_a'), 1);
  const accepted = await f.row(first);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.result_object_id, 'wi_s5k01_a');
  assert.ok(accepted.decided_at && accepted.decided_at.getTime() >= accepted.created_at.getTime());
  // Decided is final: the row is out of the update policy's reach, and the owner hits the trigger.
  assert.equal(await f.setStatus('other', first, 'declined'), 0);
  await assert.rejects(sql`update message_promotions set status = 'pending', result_object_id = null
    where tenant_id = ${f.tenantId} and id = ${first}`.execute(admin), invalid);

  const second = await f.request();
  assert.equal(await f.setStatus('asker', second, 'withdrawn'), 1);
  const third = await f.request();
  assert.equal(await f.setStatus('other', third, 'declined'), 1);
  assert.equal((await f.row(third)).result_object_id, null);
  // Accepting needs the object it made.
  const fourth = await f.request();
  await assert.rejects(f.setStatus('other', fourth, 'accepted'), invalid);
});

void test(' past its 7 days the two people cannot accept, decline or withdraw it, only mark it expired', async () => {
  const f = await fixture();
  const late = await f.request();
  await sql`update message_promotions set expires_at = clock_timestamp() - interval '1 minute' where tenant_id = ${f.tenantId}
    and id = ${late}`.execute(admin);
  await assert.rejects(f.setStatus('other', late, 'accepted', 'wi_s5k01_late'), invalid);
  await assert.rejects(f.setStatus('other', late, 'declined'), invalid);
  await assert.rejects(f.setStatus('asker', late, 'withdrawn'), invalid);
  assert.equal((await f.row(late)).status, 'pending');
  assert.equal(await f.setStatus('other', late, 'expired'), 1);
  // Control: before its 7 days the same answer goes through.
  const due = await f.request();
  assert.equal(await f.setStatus('other', due, 'accepted', 'wi_s5k01_due'), 1);
});

void test(' the app cannot rewrite messages, asker or times, and cannot delete', async () => {
  const f = await fixture();
  const id = await f.request();
  for (const change of [
    sql`update message_promotions set message_ids = ${f.dmMessages} where id = ${id}`,
    sql`update message_promotions set requested_by = ${f.ids.other} where id = ${id}`,
    sql`update message_promotions set decided_at = now() where id = ${id}`,
    sql`update message_promotions set expires_at = now() + interval '1 year' where id = ${id}`,
    sql`delete from message_promotions where id = ${id}`,
  ]) {
    await assert.rejects(f.as('other', (tx) => change.execute(tx)), refused);
  }
  assert.deepEqual((await f.row(id)).message_ids, f.dmMessages.slice(0, 1));
});

void test(' the daily sweep (no signed-in user) only expires requests past their 7 days', async () => {
  const f = await fixture();
  const fresh = await f.request();
  const old = await f.request();
  await sql`update message_promotions set expires_at = now() - interval '1 minute' where tenant_id = ${f.tenantId}
    and id = ${old}`.execute(admin);
  const sweep = (status: string) => withSystemTenant(db, f.tenantId, async (tx) => Number((await sql`update message_promotions
    set status = ${status} where status = 'pending'`.execute(tx)).numAffectedRows ?? 0));
  await assert.rejects(sweep('accepted'), refused);
  assert.equal(await sweep('expired'), 1);
  assert.equal((await f.row(old)).status, 'expired');
  assert.equal((await f.row(fresh)).status, 'pending');
});

void test(' a channel promotion is made decided by a reader of the channel; a private one hides from others', async () => {
  const f = await fixture();
  const insert = (who: string, channel: string, status = 'accepted') => f.as(who, (tx) => sql`insert into message_promotions
    (id, tenant_id, source_kind, channel_id, message_ids, target_kind, title, status, result_object_id)
    values (${f.prm()}, ${f.tenantId}, 'channel', ${channel}, ${['msg_s5k01_' + randomUUID().slice(0, 8)]}, 'decision', 't',
    ${status}, ${status === 'accepted' ? 'dec_s5k01_' + randomUUID().slice(0, 8) : null}) returning id`.execute(tx));
  const opened = (await insert('third', f.open)).rows[0] as { id: string };
  assert.equal(await f.sees('asker', opened.id), true);
  assert.ok((await f.row(opened.id)).decided_at);
  await assert.rejects(insert('third', f.open, 'pending'), (error: { code?: string }) => ['42501', '23514'].includes(error.code ?? ''));
  await assert.rejects(insert('third', f.closed), refused);
  const hidden = (await insert('asker', f.closed)).rows[0] as { id: string };
  assert.equal(await f.sees('third', hidden.id), false);
  // A channel row is never decided again, not even by its asker.
  assert.equal(await f.setStatus('asker', hidden.id, 'expired'), 0);
});
