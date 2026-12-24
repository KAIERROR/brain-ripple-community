import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import type { KbImportPreview } from '@brain-ripple/contracts/kb';
import { KbImportPreviewRetention } from '../src/kb-import-preview-retention.ts';
import type { DbTransaction } from '../src/db.ts';
import {
  addDoc, addToChannel, addToGroup, addToUnit, admin, apply, auditsOf, call, channel, companyDomain, db, during, group, joinRows, leaveChannel,
  leaveRows, leaveUnit, listsEveryone, people, preview, push, putBack, readLists, said, sees, sourceWith, staleOf, stateOf, sync,
  tenantId, tierRow, unit, waiting,
} from './kb-import-preview-world.ts';
import type { Answer, Setting, Source } from './kb-import-preview-world.ts';

/** What ends a preview: something it was made of changed, its time is over, or somebody changes it while it is applied. */
const inOne = (change: (tx: DbTransaction) => Promise<unknown>) => admin.transaction().execute(change);

/** A preview made before `change` cannot be applied after it, and is closed. Everything in it is confirmed, so only the
 *  change can be the reason. */
async function voidedBy(name: string, source: Source, settings: readonly Setting[], change: () => Promise<unknown>) {
  const made = await preview(source, settings);
  await change();
  const answer = await apply(source, made);
  assert.equal(said(answer), '409 PREVIEW_STALE', name);
  assert.deepEqual(staleOf(answer), ['409 PREVIEW_STALE', 'stale'], name);
  assert.equal(await stateOf(made), 'void stale', name);
  assert.deepEqual(await waiting(source), source.folders.map(() => true), name);
}

// ---- What it was made of ---------------------------------------------------------------------------------------------
// These change the rows only. The permission relations have a mark of their own, which a change raises as well: here it
// stays, so each of these is noticed by itself.
void test('a member added, removed or moved after the preview voids it', async () => {
  try {
    const source = await sourceWith([{}]);
    await voidedBy('moved', source, [], () => inOne(tierRow('carol', 'inner')));
    await voidedBy('removed', source, [], () => inOne(leaveRows('gina')));
    await voidedBy('added', source, [], () => inOne(joinRows('gina')));
  } finally {
    await putBack();
  }
});

void test('a member added to the chosen channel or a shared group voids it', async () => {
  const [chosen, shared] = [await channel(['alice']), await channel(['alice'])];
  const team = await group(['bob']);
  const project = await unit('project', ['alice']);
  const inChannel: Setting = { kind: 'channel', channel_id: chosen, classification: 'confidential' };
  const source = await sourceWith([{ docs: [{ shares: [{ subject: 'group', subject_id: team }] },
    { shares: [{ subject: 'channel', subject_id: shared }] }] }]);
  await voidedBy('the chosen channel', source, [inChannel], () => inOne(addToChannel(chosen, 'bob')));
  await voidedBy('a shared group', source, [inChannel], () => inOne(addToGroup(team, 'dave')));
  await voidedBy('a shared channel', source, [inChannel], () => inOne(addToChannel(shared, 'dave')));
  await voidedBy('the chosen project', source, [{ kind: 'unit', unit_id: project, classification: 'confidential' }],
    () => inOne(addToUnit(project, 'bob')));
});

void test('leaving the chosen channel, or its archive, after the preview voids it', async () => {
  const [left, archived] = [await channel(['alice', 'bob']), await channel(['alice'])];
  const source = await sourceWith([{}]);
  const into = (channelId: string): Setting[] => [{ kind: 'channel', channel_id: channelId, classification: 'confidential' }];
  await voidedBy('left', source, into(left), () => inOne(leaveChannel(left, 'alice')));
  await voidedBy('archived', source, into(archived), () => inOne((tx) =>
    sql`update channels set archived = true where tenant_id = ${tenantId} and id = ${archived}`.execute(tx)));
});

void test('a document added, or its level or shares changed, voids it', async () => {
  const source = await sourceWith([{}]);
  const [folder] = source.folders;
  const [doc] = folder.docs;
  // What a sync writes when the file changed.
  await voidedBy('added', source, [], () => addDoc(source, folder, {}));
  await voidedBy('level', source, [], () => inOne((tx) => sql`update kb_docs set declared_level = 'public'
    where tenant_id = ${tenantId} and id = ${doc.id}`.execute(tx)));
  await voidedBy('shares', source, [], () => inOne((tx) => sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
    values (${tenantId}, ${doc.id}, 'user', ${people.gina.id})`.execute(tx)));
  await voidedBy('a sensitive name', source, [], () => inOne((tx) => sql`update kb_docs set path = ${folder.name + '/薪資.md'}
    where tenant_id = ${tenantId} and id = ${doc.id}`.execute(tx)));
});

void test('a changed source list voids it', async () => {
  const source = await sourceWith([{}]);
  const [doc] = source.folders[0].docs;
  await voidedBy('somebody less', source, [], () => {
    doc.list = { entries: listsEveryone.entries.slice(1) };
    return readLists(source);
  });
  await voidedBy('a role', source, [], () => {
    doc.list = { entries: listsEveryone.entries.map((entry) => entry.type === 'user' ? { ...entry, role: 'writer' } : entry) };
    return readLists(source);
  });
  await voidedBy('none any more', source, [], () => {
    doc.list = null;
    return readLists(source);
  });
});

void test('swapping two documents with different levels between source lists voids the preview', async () => {
  const source = await sourceWith([{ docs: [
    { level: 'internal', list: { entries: [sees('alice')] } },
    { level: 'public', list: { entries: [sees('bob')] } },
  ] }]);
  const [internal, open] = source.folders[0].docs;
  const readLinks = async (tx: DbTransaction) => (await sql<{ doc_id: string; acl_id: string; acl_hash: string }>`
    select d.doc_id, d.acl_id, a.acl_hash from kb_doc_source_acls d
    join kb_source_acls a on a.tenant_id = d.tenant_id and a.id = d.acl_id
    where d.tenant_id = ${tenantId} and d.doc_id in (${internal.id}, ${open.id})
    order by d.doc_id`.execute(tx)).rows;

  await voidedBy('same lists, swapped documents', source, [], () => inOne(async (tx) => {
    const links = await readLinks(tx);
    assert.equal(links.length, 2);
    const [first, second] = links;
    assert.notEqual(first.acl_id, second.acl_id);
    assert.notEqual(first.acl_hash, second.acl_hash);
    await sql`update kb_doc_source_acls set acl_id = case doc_id
      when ${first.doc_id} then ${second.acl_id}::text else ${first.acl_id}::text end
      where tenant_id = ${tenantId} and doc_id in (${first.doc_id}, ${second.doc_id})`.execute(tx);
    assert.deepEqual(await readLinks(tx), [
      { ...second, doc_id: first.doc_id },
      { ...first, doc_id: second.doc_id },
    ]);
  }));
});

void test('changing the content of a source list under the same id voids the preview', async () => {
  const source = await sourceWith([{ docs: [{ list: { entries: [{ type: 'anyone' }] } }] }]);
  const [doc] = source.folders[0].docs;
  const readList = async (tx: DbTransaction) => (await sql<{ id: string; complete: boolean; acl_hash: string }>`
    select a.id, a.complete, a.acl_hash from kb_doc_source_acls d
    join kb_source_acls a on a.tenant_id = d.tenant_id and a.id = d.acl_id
    where d.tenant_id = ${tenantId} and d.doc_id = ${doc.id}`.execute(tx)).rows[0];

  await voidedBy('same list id, new content', source, [], () => inOne(async (tx) => {
    const before = await readList(tx);
    const entries = JSON.stringify([{ type: 'domain', domain: companyDomain }]);
    const hash = createHash('sha256').update(String(before.complete) + '\n' + entries).digest('hex');
    assert.notEqual(hash, before.acl_hash);
    await sql`update kb_source_acls set entries = ${entries}::jsonb, acl_hash = ${hash}
      where tenant_id = ${tenantId} and id = ${before.id}`.execute(tx);
    assert.deepEqual(await readList(tx), { ...before, acl_hash: hash });
  }));
});

void test('a change outside the listed inputs, such as a department member or an agent\'s users, voids the preview', async () => {
  const source = await sourceWith([{}]);
  const department = await unit('department', ['bob']);
  const team = await group(['bob']);
  await voidedBy('a department member', source, [], async () => {
    await inOne(addToUnit(department, 'carol'));
    await push([{ type: 'org_unit', id: department }]);
  });
  await voidedBy('a group no document is shared with', source, [], async () => {
    await inOne(addToGroup(team, 'carol'));
    await push([{ type: 'group', id: team }]);
  });
  // A sync that only finishes changes nothing.
  const made = await preview(source);
  await sync.flush(tenantId, [{ type: 'group', id: team }]);
  assert.equal((await apply(source, made)).status, 200);
});

void test('a stale preview is saved as void before the 409', async () => {
  try {
    const source = await sourceWith([{}]);
    const made = await preview(source);
    await inOne(tierRow('carol', 'inner'));
    assert.equal(said(await apply(source, made)), '409 PREVIEW_STALE');
    assert.equal(await stateOf(made), 'void stale');
    await inOne(tierRow('carol', 'outer'));
    assert.deepEqual(staleOf(await apply(source, made)), ['409 PREVIEW_STALE', 'stale'], 'back as it was, and still closed');
    assert.deepEqual((await auditsOf(made.preview_id)).map(({ action }) => action), ['kb.import_preview_created', 'kb.import_preview_void']);

    // Reading one that is out of date closes it as well.
    const read = await preview(source);
    await inOne(tierRow('carol', 'inner'));
    assert.deepEqual(staleOf(await call('alice', source.path + '/' + read.preview_id)), ['409 PREVIEW_STALE', 'stale']);
    assert.equal(await stateOf(read), 'void stale');
  } finally {
    await putBack();
  }
});

void test('an older version from the page gives 409 and keeps the preview open', async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  assert.deepEqual(staleOf(await apply(source, made, { version: '0'.repeat(64) })), ['409 PREVIEW_STALE', 'stale']);
  assert.equal(await stateOf(made), 'open');
  assert.deepEqual(await waiting(source), [true]);
  assert.equal((await apply(source, made)).status, 200);
});

// ---- Time ------------------------------------------------------------------------------------------------------------
/** The preview as if it had been made this much earlier. */
const madeEarlier = (made: KbImportPreview, seconds: number) => inOne((tx) => sql`update kb_import_previews
  set created_at = created_at - make_interval(secs => ${seconds}), expires_at = expires_at - make_interval(secs => ${seconds}),
    decided_at = decided_at - make_interval(secs => ${seconds})
  where tenant_id = ${tenantId} and id = ${made.preview_id}`.execute(tx));
const day = 24 * 3600;

void test('a preview past 24 hours cannot be applied', async () => {
  const source = await sourceWith([{}]);
  const [late, read] = [await preview(source), await preview(source)];
  const { hours } = (await sql<{ hours: string }>`select extract(epoch from expires_at - created_at) / 3600 as hours from kb_import_previews
    where tenant_id = ${tenantId} and id = ${late.preview_id}`.execute(admin)).rows[0];
  assert.equal(Number(hours), 24);
  for (const made of [late, read]) await madeEarlier(made, day);
  assert.equal(said(await apply(source, late)), '409 PREVIEW_EXPIRED');
  assert.equal(await stateOf(late), 'expired');
  assert.deepEqual((await auditsOf(late.preview_id)).at(-1)?.metadata, { preview_id: late.preview_id, reason: 'expired' });
  assert.equal(said(await call('alice', source.path + '/' + read.preview_id)), '409 PREVIEW_EXPIRED');
  assert.deepEqual(await waiting(source), [true]);
  // A little before its time is over.
  const inTime = await preview(source);
  await madeEarlier(inTime, day - 60);
  assert.equal((await apply(source, inTime)).status, 200);
});

void test('a closed preview is deleted after 7 days and an open one is not', async () => {
  const source = await sourceWith([{}]);
  const left = async (made: KbImportPreview) => (await sql`select from kb_import_previews where tenant_id = ${tenantId}
    and id = ${made.preview_id}`.execute(admin)).rows.length;
  const open = await preview(source);
  const neverClosed = await preview(source);
  const voided = await preview(source);
  await madeEarlier(voided, day);
  assert.equal(said(await apply(source, voided)), '409 PREVIEW_EXPIRED');
  const applied = await preview(source);
  assert.equal((await apply(source, applied)).status, 200);
  const retention = new KbImportPreviewRetention(db, () => undefined);
  const sweep = async () => { assert.equal((await retention.sweep()).failed, 0); };

  // An hour short of 7 days, counted from when it was closed, and from the end of its time when it never was.
  for (const made of [voided, applied]) await madeEarlier(made, 7 * day - 3600);
  await madeEarlier(neverClosed, 8 * day - 3600);
  await sweep();
  for (const made of [open, neverClosed, voided, applied]) assert.equal(await left(made), 1);
  for (const made of [neverClosed, voided, applied]) await madeEarlier(made, 2 * 3600);
  await sweep();
  for (const made of [neverClosed, voided, applied]) assert.equal(await left(made), 0);
  assert.equal(await left(open), 1);
  assert.deepEqual((await auditsOf(applied.preview_id)).map(({ action }) => action), ['kb.import_preview_created', 'kb.import_preview_applied'],
    'the audit stays');
});

// ---- While it is applied ---------------------------------------------------------------------------------------------
const holdMembers = (tx: DbTransaction) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);

/** Applying waits for a change that is not committed yet, then sees it. */
async function waitsFor(name: string, source: Source, settings: readonly Setting[], hold: (tx: DbTransaction) => Promise<unknown>,
  then?: (tx: DbTransaction) => Promise<unknown>) {
  const made = await preview(source, settings);
  const { answer, waited } = await during(hold, () => apply(source, made), then);
  assert.equal(said(answer), '409 PREVIEW_STALE', name);
  assert.equal(waited, true, name + ': it waits');
  assert.equal(await stateOf(made), 'void stale', name);
  assert.deepEqual(await waiting(source), source.folders.map(() => true), name);
}

void test('a tier change committed while applying waits for the lock and then voids the preview', async () => {
  try {
    await waitsFor('tier', await sourceWith([{}]), [], async (tx) => {
      await holdMembers(tx);
      await tierRow('carol', 'inner')(tx);
    });
  } finally {
    await putBack();
  }
});

void test('a flow that holds the project row, such as removing its last manager, waits for the apply, and a committed one voids it', async () => {
  const project = await unit('project', ['alice', 'bob']);
  const source = await sourceWith([{}]);
  const made = await preview(source, [{ kind: 'unit', unit_id: project, classification: 'confidential' }]);
  const placeLock = 'select br_kb_lock_preview_places(';
  let blockedQuery: string | undefined;
  const { answer, waited } = await during(
    (tx) => sql`select from org_units where tenant_id = ${tenantId} and id = ${project} for update`.execute(tx),
    () => apply(source, made),
    async (tx) => {
      const { rows } = await sql<{ query: string }>`select query from pg_stat_activity
        where pg_backend_pid() = any(pg_blocking_pids(pid))`.execute(tx);
      blockedQuery = rows.at(0)?.query;
      // On a different wait, let apply finish without taking the permission-sync lock in the opposite order.
      if (!blockedQuery?.startsWith(placeLock)) return;
      await leaveUnit(project, 'bob')(tx);
      await sync.markPending(tx, tenantId, [{ type: 'org_unit', id: project }]);
    });
  // during has committed the lock holder and waited for the request, so a failure below leaves no lock behind. An apply
  // that never waited is a time limit, not the failure this test is about, and says so in the words of one.
  if (!waited || !blockedQuery) throw new Error('Test timed out in the project lock observation: the apply never waited');
  assert.equal(blockedQuery.slice(0, placeLock.length), placeLock,
    'the project row must block the preview-place check before writing kb_spaces');
  assert.equal(said(answer), '409 PREVIEW_STALE', 'project');
  assert.equal(await stateOf(made), 'void stale', 'project');
  assert.deepEqual(await waiting(source), [true], 'project');
  const holding = (id: string) => [(tx: DbTransaction) => sql`select from channels where tenant_id = ${tenantId} and id = ${id}
    for update`.execute(tx), async (tx: DbTransaction) => {
    await leaveChannel(id, 'bob')(tx);
    await sync.markPending(tx, tenantId, [{ type: 'channel', id }]);
  }] as const;
  const chosen = await channel(['alice', 'bob']);
  await waitsFor('the chosen channel', await sourceWith([{}]), [{ kind: 'channel', channel_id: chosen, classification: 'confidential' }],
    ...holding(chosen));
  const shared = await channel(['alice', 'bob']);
  await waitsFor('a shared channel', await sourceWith([{ docs: [{ shares: [{ subject: 'channel', subject_id: shared }] }] }]), [],
    ...holding(shared));
});

void test('a permission change marked but not committed holds the apply until it commits, then voids it', async () => {
  const department = await unit('department', ['bob']);
  await waitsFor('department', await sourceWith([{}]), [], async (tx) => {
    await leaveUnit(department, 'bob')(tx);
    await sync.markPending(tx, tenantId, [{ type: 'org_unit', id: department }]);
  });
});

void test('a preview that was out of date when its new readers were asked is not applied without them', async () => {
  try {
    const source = await sourceWith([{ docs: [{ list: { entries: [sees('alice')] } }] }]);
    const made = await preview(source);
    await inOne(tierRow('carol', 'inner'));
    const { answer, waited } = await during(holdMembers, () => apply(source, made), tierRow('carol', 'outer'));
    assert.equal(said(answer), '503 UNAVAILABLE');
    assert.equal(waited, true);
    assert.equal(await stateOf(made), 'open');
    assert.deepEqual(await waiting(source), [true]);
    assert.equal((await apply(source, made)).status, 200, 'and again, it is');
    const applied = (await auditsOf(made.preview_id)).at(-1);
    assert.deepEqual(applied?.metadata.new_reader_ids, [people.boss.id, people.bob.id, people.dave.id].sort());
  } finally {
    await putBack();
  }
});

void test('applying, and changing a folder that is set, answer within seconds while the members are locked, and save nothing', { timeout: 60_000 }, async () => {
  const source = await sourceWith([{}]);
  const [folder] = source.folders;
  const made = await preview(source);
  const levelOf = async () => (await sql<{ classification: string }>`select classification from kb_spaces
    where tenant_id = ${tenantId} and id = ${folder.spaceId}`.execute(admin)).rows[0].classification;
  /** Answers with what the request said while the lock was still held; undefined when it was still waiting after 10 s. */
  const whileLocked = async (request: () => Promise<Answer>) => {
    const held = await admin.transaction().execute(async (tx) => {
      await holdMembers(tx);
      const sent = request();
      const stop = new AbortController();
      const answer = await Promise.race([sent, delay(10_000, undefined, { signal: stop.signal })]).finally(() => { stop.abort(); });
      return { sent, answer };
    });
    await held.sent;
    return held.answer;
  };
  const busy = { code: 'UNAVAILABLE', retryable: true };
  const errorOf = (answer?: Answer) => {
    const { code, retryable } = (answer?.json as { error?: typeof busy } | undefined)?.error ?? {};
    return { code, retryable };
  };

  const applying = await whileLocked(() => apply(source, made));
  assert.equal(applying?.status, 503, 'applying');
  assert.deepEqual(errorOf(applying), busy);
  assert.deepEqual([await stateOf(made), await waiting(source)], ['open', [true]]);
  assert.deepEqual((await auditsOf(made.preview_id)).map(({ action }) => action), ['kb.import_preview_created']);
  assert.equal((await apply(source, made)).status, 200, 'and again, it is applied');

  const level = await levelOf();
  const change = () => call('alice', '/kb/sources/' + source.id + '/spaces',
    { folder: folder.name, kind: 'tenant', classification: 'secret' }, { method: 'PUT' });
  assert.notEqual(level, 'secret');
  const changing = await whileLocked(change);
  assert.equal(changing?.status, 503, 'changing');
  assert.deepEqual(errorOf(changing), busy);
  assert.equal(await levelOf(), level);
  assert.equal((await change()).status, 200, 'and again, it is changed');
  assert.equal(await levelOf(), 'secret');
});
