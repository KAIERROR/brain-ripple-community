import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession, withSystemTenant, type DbTransaction } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Tier = 'core' | 'inner' | 'outer' | 'guest';

// Two companies. A: alice (core, the workspace admin: the first core), carol (core, not the admin), bob and dan
// (inner). B: zed (core, B's admin). Plus people with no company yet, who get invitations. All written through the
// admin connection, which owns the tables and is not checked.
async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const a = 'tnt_s6p126a_' + suffix;
  const b = 'tnt_s6p126b_' + suffix;
  const id = (name: string) => 'usr_s6p126_' + name + '_' + suffix;
  const email = (name: string) => id(name) + '@example.test';
  const members: [string, string, Tier][] = [
    ['alice', a, 'core'], ['carol', a, 'core'], ['bob', a, 'inner'], ['dan', a, 'inner'], ['pete', a, 'inner'], ['otto', a, 'outer'], ['zed', b, 'core'],
  ];
  const strangers = ['olga', 'fay', 'gus', 'ivy1', 'ivy2', 'ivy3', 'ivy4', 'ivy5', 'ivy6', 'ivy7', 'ivy8', 'ivy9', 'rex'];
  await admin.transaction().execute(async (tx) => {
    for (const tenant of [a, b]) {
      await sql`insert into tenants (id, name) values (${tenant}, 'S6p-126 fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'S6p-126 fixture', ${tenant}, now())`
        .execute(tx);
    }
    for (const name of [...members.map(([n]) => n), ...strangers]) {
      await tx.insertInto('user').values({ id: id(name), name, email: email(name), emailVerified: true }).execute();
    }
    for (const [name, tenant, tier] of members) {
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenant, userId: id(name), role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenant} and user_id = ${id(name)}`.execute(tx);
    }
  });
  const as = <T>(who: string, tenant: string, operation: (tx: DbTransaction) => Promise<T>) =>
    withSession(db, { tenantId: tenant, userId: id(who) }, operation);
  // An invitation written by the owner (as if the API had made it), for the tests that start from one.
  async function invitation(to: string, values: { inviter?: string; tier?: Tier; tenant?: string; expired?: boolean } = {}) {
    const inv = 'inv_s6p126_' + randomUUID();
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${inv}, ${values.tenant ?? a}, ${email(to)}, 'member', 'pending',
        now() + (${values.expired ? '-1 day' : '7 days'})::interval, ${id(values.inviter ?? 'bob')}, ${values.tier ?? 'outer'})`
      .execute(admin);
    return inv;
  }
  async function tierOf(who: string, tenant = a) {
    return (await sql<{ tier: Tier }>`select tier from member_tiers where tenant_id = ${tenant} and user_id = ${id(who)}`
      .execute(admin)).rows.at(0)?.tier ?? null;
  }
  async function statusOf(inv: string) {
    return (await sql<{ status: string }>`select status from "invitation" where id = ${inv}`.execute(admin)).rows[0]?.status;
  }
  return { a, b, id, email, as, invitation, tierOf, statusOf };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function addMember(tx: DbTransaction, values: { org: string; user: string; role?: string }) {
  return sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
    values (${randomUUID()}, ${values.org}, ${values.user}, ${values.role ?? 'member'}, now())`.execute(tx);
}
const acceptStatus = (tx: DbTransaction, inv: string) =>
  sql`update "invitation" set status = 'accepted' where id = ${inv}`.execute(tx);
// better-auth's accept (W1): the invitation goes accepted, then the invitee's own member row, then the API applies it.
async function accept(tx: DbTransaction, f: Fixture, who: string, inv: string, apply = true) {
  await acceptStatus(tx, inv);
  await addMember(tx, { org: f.a, user: f.id(who) });
  if (apply) await sql`select * from br_apply_invitation(${inv})`.execute(tx);
}

// The database refused with 42501 and this message (so another 42501, e.g. a policy, does not pass the test).
const refused = (message: RegExp) => (error: unknown) => {
  const e = error as { code?: string; message?: string };
  assert.equal(e.code, '42501', String(e.message));
  assert.match(e.message ?? '', message);
  return true;
};

void test('probe1: an app connection with no signed-in user adds no member row, not even role member', async () => {
  const f = await fixture();
  for (const role of ['owner', 'admin', 'member']) {
    await assert.rejects(withSystemTenant(db, f.a, (tx) => addMember(tx, { org: f.a, user: f.id('olga'), role })),
      refused(/only for the signed-in user/), role);
  }
  assert.equal(await f.tierOf('olga'), null);
});

void test('a signed-in user adds only their own member row, role member, in the session company, right after accepting', async () => {
  const f = await fixture();
  const inv = await f.invitation('ivy1');
  // Someone else's row, even with an invitation accepted in the same transaction.
  await assert.rejects(f.as('ivy1', f.a, async (tx) => {
    await acceptStatus(tx, inv);
    await addMember(tx, { org: f.a, user: f.id('olga') });
  }), refused(/only for the signed-in user/));
  // Own row as owner or admin (014's default tier would have made it core).
  for (const role of ['owner', 'admin']) {
    await assert.rejects(f.as('ivy1', f.a, async (tx) => {
      await acceptStatus(tx, inv);
      await addMember(tx, { org: f.a, user: f.id('ivy1'), role });
    }), refused(/only role member/), role);
  }
  // Own row in another company than the session's.
  await assert.rejects(f.as('ivy1', f.a, async (tx) => {
    await acceptStatus(tx, inv);
    await addMember(tx, { org: f.b, user: f.id('ivy1') });
  }), refused(/session's company/));
  // Own row in the session company without accepting an invitation there.
  await assert.rejects(f.as('olga', f.a, (tx) => addMember(tx, { org: f.a, user: f.id('olga') })),
    refused(/accepted in this transaction/));
  assert.equal(await f.statusOf(inv), 'pending');
  // An invitation accepted in an earlier transaction does not count.
  await f.as('ivy1', f.a, (tx) => acceptStatus(tx, inv));
  await assert.rejects(f.as('ivy1', f.a, (tx) => addMember(tx, { org: f.a, user: f.id('ivy1') })),
    refused(/accepted in this transaction/));
  await sql`update "invitation" set status = 'pending' where id = ${inv}`.execute(admin);
  // Control: the whole accept in one transaction.
  await f.as('ivy1', f.a, (tx) => accept(tx, f, 'ivy1', inv));
  assert.equal(await f.tierOf('ivy1'), 'outer');
  assert.equal(await f.statusOf(inv), 'accepted');
});

void test('backend pre-review M4: a guest invitee who skips br_apply_invitation starts as guest, not outer', async () => {
  const f = await fixture();
  const guest = await f.invitation('ivy2', { tier: 'guest' });
  await f.as('ivy2', f.a, (tx) => accept(tx, f, 'ivy2', guest, false));
  assert.equal(await f.tierOf('ivy2'), 'guest');
  // Control: any other invitation still starts outer until it is applied.
  const inner = await f.invitation('ivy3', { tier: 'inner' });
  await f.as('ivy3', f.a, (tx) => accept(tx, f, 'ivy3', inner, false));
  assert.equal(await f.tierOf('ivy3'), 'outer');
});

async function newInvitation(tx: DbTransaction, f: Fixture, values: {
  inviter: string; to?: string; tenant?: string; tier?: Tier; status?: string; role?: string; channels?: string; days?: number;
}) {
  const inv = 'inv_s6p126_' + randomUUID();
  await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier, "channelIds")
    values (${inv}, ${values.tenant ?? f.a}, ${f.email(values.to ?? 'olga')}, ${values.role ?? 'member'},
      ${values.status ?? 'pending'}, now() + make_interval(days => ${values.days ?? 7}), ${f.id(values.inviter)},
      ${values.tier ?? 'outer'}, ${values.channels ?? ''})`.execute(tx);
  return inv;
}

void test('probe2: an invitation is made only by the signed-in member, pending, role member, core only by the admin', async () => {
  const f = await fixture();
  await assert.rejects(f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'alice', tier: 'core' })),
    refused(/inviter is the signed-in user/));
  await assert.rejects(f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', status: 'accepted' })),
    refused(/pending, role member/));
  await assert.rejects(f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', role: 'admin' })),
    refused(/pending, role member/));
  await assert.rejects(f.as('carol', f.a, (tx) => newInvitation(tx, f, { inviter: 'carol', tier: 'core' })),
    refused(/only the workspace admin invites into core/));
  await assert.rejects(f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', tenant: f.b })),
    refused(/member of the session's company/));
  // B's admin, in a session of company A where they are not a member.
  await assert.rejects(f.as('zed', f.a, (tx) => newInvitation(tx, f, { inviter: 'zed', tier: 'core' })),
    refused(/member of the session's company/));
  await assert.rejects(withSystemTenant(db, f.a, (tx) => newInvitation(tx, f, { inviter: 'alice', tier: 'core' })),
    refused(/written only by a signed-in user/));
  // Controls: what the API does.
  await f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', tier: 'outer' }));
  await f.as('carol', f.a, (tx) => newInvitation(tx, f, { inviter: 'carol', tier: 'inner' }));
  await f.as('alice', f.a, (tx) => newInvitation(tx, f, { inviter: 'alice', tier: 'core' }));
});

class Rollback extends Error {}
const rolledBack = (work: Promise<unknown>) => assert.rejects(work, Rollback);

void test('an invitation changes only its status, by the allowed people, in the session company', async () => {
  const f = await fixture();
  const inv = await f.invitation('ivy4', { inviter: 'bob' });
  // The column grant: UPDATE (status) only.
  for (const set of [sql`tier = 'core'`, sql`"inviterId" = ${f.id('alice')}`, sql`email = ${f.email('olga')}`,
    sql`"organizationId" = ${f.b}`, sql`"expiresAt" = now() + interval '1 year'`, sql`"channelIds" = 'x'`]) {
    await assert.rejects(f.as('bob', f.a, (tx) => sql`update "invitation" set ${set} where id = ${inv}`.execute(tx)),
      refused(/permission denied for table invitation/));
  }
  // Cancelling: neither another inner member nor another company.
  await assert.rejects(f.as('dan', f.a, (tx) => sql`update "invitation" set status = 'canceled' where id = ${inv}`.execute(tx)),
    refused(/cancelled by its inviter or a core member/));
  await assert.rejects(f.as('zed', f.b, (tx) => sql`update "invitation" set status = 'canceled' where id = ${inv}`.execute(tx)),
    refused(/only in the session's company/));
  // Accepting: only the invitee, and not an expired invitation.
  await assert.rejects(f.as('bob', f.a, (tx) => acceptStatus(tx, inv)), refused(/accepted only by its invitee/));
  // Controls: the invitee accepts, and better-auth may put it back to pending in the same step (when adding the
  // member fails); writing the same status again changes nothing.
  await rolledBack(f.as('ivy4', f.a, async (tx) => {
    await acceptStatus(tx, inv);
    await sql`update "invitation" set status = 'pending' where id = ${inv}`.execute(tx);
    throw new Rollback();
  }));
  await f.as('bob', f.a, (tx) => sql`update "invitation" set status = 'pending' where id = ${inv}`.execute(tx));
  const expired = await f.invitation('ivy4', { expired: true });
  await assert.rejects(f.as('ivy4', f.a, (tx) => acceptStatus(tx, expired)), refused(/status change is not allowed/));
  // Controls: the inviter cancels; a core member cancels someone else's. Then a cancelled one stays cancelled.
  await f.as('bob', f.a, (tx) => sql`update "invitation" set status = 'canceled' where id = ${inv}`.execute(tx));
  assert.equal(await f.statusOf(inv), 'canceled');
  const other = await f.invitation('ivy5', { inviter: 'dan' });
  await f.as('carol', f.a, (tx) => sql`update "invitation" set status = 'canceled' where id = ${other}`.execute(tx));
  assert.equal(await f.statusOf(other), 'canceled');
  await assert.rejects(f.as('bob', f.a, (tx) => sql`update "invitation" set status = 'pending' where id = ${inv}`.execute(tx)),
    refused(/status change is not allowed/));
  await assert.rejects(f.as('ivy4', f.a, (tx) => acceptStatus(tx, inv)), refused(/status change is not allowed/));
});

void test('someone removed does not come back with their old accepted invitation', async () => {
  const f = await fixture();
  // rex accepted an invitation and was removed since (no member row, no tier row); the invitation is still accepted.
  const old = await f.invitation('rex', { inviter: 'alice', tier: 'inner' });
  await f.as('rex', f.a, (tx) => accept(tx, f, 'rex', old));
  assert.equal(await f.tierOf('rex'), 'inner');
  await admin.transaction().execute(async (tx) => {
    await sql`delete from "member" where "organizationId" = ${f.a} and "userId" = ${f.id('rex')}`.execute(tx);
    await sql`delete from member_tiers where tenant_id = ${f.a} and user_id = ${f.id('rex')}`.execute(tx);
  });
  assert.equal(await f.tierOf('rex'), null);
  const toPending = (tx: DbTransaction) => sql`update "invitation" set status = 'pending' where id = ${old}`.execute(tx);
  await assert.rejects(f.as('rex', f.a, async (tx) => {
    await toPending(tx);
    await accept(tx, f, 'rex', old);
  }), refused(/status change is not allowed/));
  // The same inside a savepoint (a savepoint's rows carry its own xid, not the top-level one).
  await assert.rejects(f.as('rex', f.a, async (tx) => {
    await sql`savepoint s`.execute(tx);
    await toPending(tx);
  }), refused(/status change is not allowed/));
  // Writing accepted over accepted writes nothing, so it does not count as accepted in this transaction.
  await assert.rejects(f.as('rex', f.a, async (tx) => {
    await acceptStatus(tx, old);
    await addMember(tx, { org: f.a, user: f.id('rex') });
  }), refused(/accepted in this transaction/));
  assert.equal(await f.statusOf(old), 'accepted');
  assert.equal(await f.tierOf('rex'), null);
  // Control: better-auth's undo still works. It accepts, adding the member fails inside its nested transaction (a
  // savepoint, here an owner row), and it puts the invitation back to pending in the same transaction.
  const fresh = await f.invitation('rex', { inviter: 'alice', tier: 'inner' });
  await f.as('rex', f.a, async (tx) => {
    await acceptStatus(tx, fresh);
    await sql`savepoint add_member`.execute(tx);
    await assert.rejects(addMember(tx, { org: f.a, user: f.id('rex'), role: 'owner' }), refused(/only role member/));
    await sql`rollback to savepoint add_member`.execute(tx);
    await sql`update "invitation" set status = 'pending' where id = ${fresh}`.execute(tx);
  });
  assert.equal(await f.statusOf(fresh), 'pending');
  // Control: a new invitation brings rex back the normal way.
  await f.as('rex', f.a, (tx) => accept(tx, f, 'rex', fresh));
  assert.equal(await f.tierOf('rex'), 'inner');
});

void test('an invitation follows the tier ladder of authz/model.fga', async () => {
  // The trigger's table (br_invite_needs) is model.fga's invite_<tier>: change one, this goes red until the other follows.
  const model = readFileSync(new URL('../../../authz/model.fga', import.meta.url), 'utf8');
  const fga = Object.fromEntries([...model.matchAll(/define invite_(\w+): (\w+)\s*$/gm)].map(([, tier, needs]) => [tier, needs]));
  assert.deepEqual(Object.keys(fga).sort(), ['core', 'guest', 'inner', 'outer']);
  // Each tier relation includes the ones above it (inner: [user] or core ...), which br_tier_rank assumes.
  for (const [tier, above] of [['inner', 'core'], ['outer', 'inner'], ['guest', 'outer']]) {
    assert.match(model, new RegExp(`define ${tier}: \\[user\\] or ${above}\\s*$`, 'm'));
  }
  const db = (await sql<{ tier: string; needs: string }>`select t as tier, br_invite_needs(t) as needs
    from unnest(array['core', 'inner', 'outer', 'guest']) t`.execute(admin)).rows;
  assert.deepEqual(Object.fromEntries(db.map((r) => [r.tier, r.needs])), fga);
  const f = await fixture();
  await assert.rejects(f.as('otto', f.a, (tx) => newInvitation(tx, f, { inviter: 'otto', tier: 'inner' })),
    refused(/inviting into inner needs tier core/));
  for (const tier of ['outer', 'guest'] as const) {
    await assert.rejects(f.as('otto', f.a, (tx) => newInvitation(tx, f, { inviter: 'otto', tier })),
      refused(new RegExp(`inviting into ${tier} needs tier inner`)), tier);
  }
  await assert.rejects(f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', tier: 'inner' })),
    refused(/inviting into inner needs tier core/));
  // Controls: inner invites outer and guest, core (not the admin) invites inner.
  await f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', tier: 'guest' }));
  await f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', tier: 'outer' }));
  await f.as('carol', f.a, (tx) => newInvitation(tx, f, { inviter: 'carol', tier: 'inner' }));
});

void test('making an invitation asks br_may_invite, the same function as accepting it', async () => {
  const f = await fixture();
  const tiers = ['core', 'inner', 'outer', 'guest'] as const;
  // carol is core but not the admin, so into core she is refused by the admin rule; every other pair is br_may_invite's.
  for (const inviter of tiers) {
    await sql`update member_tiers set tier = ${inviter} where tenant_id = ${f.a} and user_id = ${f.id('carol')}`.execute(admin);
    for (const tier of tiers) {
      const may = (await sql<{ may: boolean }>`select br_may_invite(${inviter}, ${tier}) as may`.execute(admin)).rows[0].may;
      const made = f.as('carol', f.a, (tx) => newInvitation(tx, f, { inviter: 'carol', tier }));
      if (may && tier !== 'core') await made;
      else await assert.rejects(made, refused(tier === 'core' ? /only the workspace admin/ : /inviting into/), inviter + ' into ' + tier);
    }
  }
  // Not only the same answers: with br_may_invite saying no (rolled back), the create check says no as well.
  const attempt = (answer: 'as it is' | 'no') => admin.transaction().execute(async (tx) => {
    if (answer === 'no') {
      await sql`create or replace function br_may_invite(p_inviter_tier text, p_tier text) returns boolean
        language sql immutable set search_path = pg_catalog, public, pg_temp as 'select false'`.execute(tx);
    }
    await sql`select set_config('app.tenant_id', ${f.a}, true), set_config('app.user_id', ${f.id('bob')}, true)`.execute(tx);
    await sql`set local role brain_ripple_app`.execute(tx);
    await newInvitation(tx, f, { inviter: 'bob', tier: 'outer' });
    throw new Error('made, rolled back');
  });
  await assert.rejects(attempt('as it is'), /made, rolled back/);
  await assert.rejects(attempt('no'), refused(/inviting into outer needs tier inner/));
});

void test('an invitation names only channels the inviter is in, and adds only those they are still in', async () => {
  const f = await fixture();
  const secret = 'chn_s6p126_secret_' + randomUUID().slice(0, 8);
  const team = 'chn_s6p126_team_' + randomUUID().slice(0, 8);
  const other = 'chn_s6p126_other_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    for (const [channel, owner] of [[secret, 'alice'], [team, 'alice'], [other, 'alice']] as const) {
      await sql`insert into channels (id, tenant_id, name, visibility, created_by)
        values (${channel}, ${f.a}, ${channel}, 'private', ${f.id(owner)})`.execute(tx);
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${f.a}, ${channel}, ${f.id(owner)}, 'owner')`.execute(tx);
    }
    for (const channel of [team, other]) {
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${f.a}, ${channel}, ${f.id('bob')}, 'member')`.execute(tx);
    }
  });
  for (const channels of [secret, `${team},${secret}`, `${team},${team}`, `${team},`, `,${team}`]) {
    await assert.rejects(f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', channels })),
      refused(/only channels the inviter is in, each once/), channels);
  }
  // 建議 2: at most 30 days.
  await assert.rejects(f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', days: 31 })),
    refused(/at most 30 days/));
  await f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', to: 'fay', days: 30 }));
  // Control: bob invites ivy1 into both of his channels; he leaves one before ivy1 accepts: ivy1 gets the other only.
  const inv = await f.as('bob', f.a, (tx) => newInvitation(tx, f, { inviter: 'bob', to: 'ivy1', channels: `${team},${other}` }));
  await sql`delete from channel_members where tenant_id = ${f.a} and channel_id = ${other} and user_id = ${f.id('bob')}`
    .execute(admin);
  await f.as('ivy1', f.a, (tx) => accept(tx, f, 'ivy1', inv));
  const joined = (await sql<{ channel_id: string }>`select channel_id from channel_members
    where tenant_id = ${f.a} and user_id = ${f.id('ivy1')} order by channel_id`.execute(admin)).rows.map((r) => r.channel_id);
  assert.deepEqual(joined, [team]);
  assert.equal(await f.tierOf('ivy1'), 'outer');
});

void test('the invitation trigger keeps every column but status even if a later grant allows more', async () => {
  const f = await fixture();
  const inv = await f.invitation('ivy6', { inviter: 'bob' });
  const role = 'br_s6p126_' + randomUUID().slice(0, 8);
  await admin.connection().execute(async (conn) => {
    await sql`begin`.execute(conn);
    try {
      await sql.raw(`create role ${role} nologin nosuperuser`).execute(conn);
      // The app's rights (its br_ functions) plus UPDATE on every invitation column; neither owner nor superuser.
      await sql.raw(`grant brain_ripple_app to ${role}`).execute(conn);
      await sql.raw(`grant update on "invitation" to ${role}`).execute(conn);
      await sql`select set_config('app.tenant_id', ${f.a}, true), set_config('app.user_id', ${f.id('bob')}, true)`.execute(conn);
      await sql.raw(`set local role ${role}`).execute(conn);
      await sql`savepoint s`.execute(conn);
      await assert.rejects(sql`update "invitation" set tier = 'core' where id = ${inv}`.execute(conn),
        refused(/only an invitation's status changes/));
      await sql`rollback to savepoint s`.execute(conn);
      // Control: the same role may still cancel its own invitation.
      await sql`update "invitation" set status = 'canceled' where id = ${inv}`.execute(conn);
    } finally {
      await sql`rollback`.execute(conn);
    }
  });
  assert.equal(await f.statusOf(inv), 'pending');
});

void test('br_apply_invitation: core only from this company\'s admin, and only while the inviter is still a member', async () => {
  const f = await fixture();
  // Core from B's admin, and from a core member of A who is not the admin.
  for (const inviter of ['zed', 'carol']) {
    const inv = await f.invitation('ivy7', { inviter, tier: 'core' });
    await assert.rejects(f.as('ivy7', f.a, (tx) => accept(tx, f, 'ivy7', inv)), refused(/not this company's admin/), inviter);
  }
  // An inviter who has left since.
  const left = await f.invitation('ivy8', { inviter: 'pete', tier: 'outer' });
  await admin.transaction().execute(async (tx) => {
    await sql`delete from member_tiers where tenant_id = ${f.a} and user_id = ${f.id('pete')}`.execute(tx);
    await sql`delete from "member" where "organizationId" = ${f.a} and "userId" = ${f.id('pete')}`.execute(tx);
  });
  assert.equal(await f.statusOf(left), 'canceled');
  await sql`update "invitation" set status = 'pending' where id = ${left}`.execute(admin);
  await assert.rejects(f.as('ivy8', f.a, (tx) => accept(tx, f, 'ivy8', left)), refused(/can no longer invite into outer/));
  // Nor can the departed inviter still cancel it: cancelling needs a member of the company.
  await assert.rejects(f.as('pete', f.a, (tx) => sql`update "invitation" set status = 'canceled' where id = ${left}`.execute(tx)),
    refused(/cancelled by its inviter or a core member/));
  assert.equal(await f.tierOf('ivy8'), null);
  // Control: core from the admin.
  const core = await f.invitation('ivy9', { inviter: 'alice', tier: 'core' });
  await f.as('ivy9', f.a, (tx) => accept(tx, f, 'ivy9', core));
  assert.equal(await f.tierOf('ivy9'), 'core');
});

void test('br_join_as_fixture: the caller\'s own new row only, a known tier, only where the fixture marker role exists', async () => {
  const f = await fixture();
  await f.as('fay', f.a, (tx) => sql`select br_join_as_fixture('inner')`.execute(tx));
  assert.equal(await f.tierOf('fay'), 'inner');
  await assert.rejects(f.as('fay', f.a, (tx) => sql`select br_join_as_fixture('core')`.execute(tx)), refused(/already a member/));
  assert.equal(await f.tierOf('fay'), 'inner');
  await assert.rejects(withSystemTenant(db, f.a, (tx) => sql`select br_join_as_fixture('core')`.execute(tx)),
    refused(/joins as the signed-in user/));
  await assert.rejects(f.as('gus', f.a, (tx) => sql`select br_join_as_fixture('boss')`.execute(tx)), { code: '22023' });
  // Without the marker (a deployment): refused. DROP ROLE is transactional, so it stays dropped only in here.
  await admin.connection().execute(async (conn) => {
    await sql`begin`.execute(conn);
    try {
      await sql`drop role brain_ripple_fixtures`.execute(conn);
      await sql`select set_config('app.tenant_id', ${f.a}, true), set_config('app.user_id', ${f.id('gus')}, true)`.execute(conn);
      await sql`set local role brain_ripple_app`.execute(conn);
      await assert.rejects(sql`select br_join_as_fixture('outer')`.execute(conn), refused(/only on a local or CI database/));
    } finally {
      await sql`rollback`.execute(conn);
    }
  });
  assert.equal(await f.tierOf('gus'), null);
  // Control: with the marker back, gus joins.
  await f.as('gus', f.a, (tx) => sql`select br_join_as_fixture('outer')`.execute(tx));
  assert.equal(await f.tierOf('gus'), 'outer');
});
