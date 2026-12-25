import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import type { KyselyPlugin } from 'kysely';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { kbImportPreview } from '@brain-ripple/contracts/kb';
import type { KbImportPreview } from '@brain-ripple/contracts/kb';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import { withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { sourceEmailHmac } from '../src/kb-source-acl.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { fakeSourceEmailKey, openSpaces } from './kb-space-fixture.ts';
import {
  addDoc, addToChannel, addToUnit, admin, apply, appWith, as, askedFor, auditsOf, batches, call, channel, companyDomain, db, during, everyone, group,
  hex, itemsOf, kb, kindsOf, leaveChannel, listsEveryone, missingOf, moveTo, namesOf, needsFga, people, plain, preview, projectChannel, push,
  putBack, quiet, readersOf, refusedPreview, remove, said, sees, sourceWith, staleOf, stateOf, stored, storedTuples, sync, tenantId,
  tenantObject, tierRow, unit, waiting,
} from './kb-import-preview-world.ts';
import type { Setting, Source, SourceList, Who } from './kb-import-preview-world.ts';

/** Who would read the documents of waiting folders, what has to be confirmed, and applying it. */
const inner: Who[] = ['boss', 'alice', 'bob', 'dave'];
const lists = (...who: readonly Who[]): SourceList => ({ entries: who.map((one) => sees(one)) });
const only = (made: KbImportPreview) => {
  assert.equal(made.folders.length, 1);
  return made.folders[0];
};
/** The item of one kind, which has to be there. */
function item<K extends 'new_readers' | 'below_suggestion' | 'source_unreadable'>(made: KbImportPreview, kind: K) {
  const found = only(made).items.find((one): one is Extract<typeof one, { kind: K }> => one.kind === kind);
  assert.ok(found, 'there is a ' + kind + ' item');
  return found;
}
const pathOf = (source: Source, made: KbImportPreview) => source.path + '/' + made.preview_id;
const countsOf = (readers: readonly { user_id: string; doc_count: number }[]) => Object.fromEntries(everyone.flatMap((who) => {
  const reader = readers.find(({ user_id }) => user_id === people[who].id);
  return reader ? [[who, reader.doc_count]] : [];
}));

// ---- Who may, and what a preview leaves behind -----------------------------------------------------------------------
void test('only a core member who may manage knowledge can preview or apply', async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  const refuses = async (who: Who) => {
    assert.equal(said(await call(who, source.path, askedFor(source))), '403 FORBIDDEN', who + ' makes none');
    assert.equal(said(await call(who, pathOf(source, made))), '403 FORBIDDEN', who + ' reads none');
    assert.equal(said(await apply(source, made, { who })), '403 FORBIDDEN', who + ' applies none');
  };
  for (const who of ['bob', 'carol', 'gina'] as const) await refuses(who);
  // The database says core, the permission service has not been told: manage_knowledge is its answer.
  await admin.transaction().execute(tierRow('bob', 'core'));
  try {
    await refuses('bob');
  } finally {
    await admin.transaction().execute(tierRow('bob', 'inner'));
  }
  assert.equal(await stored(source), 1, 'only the first one');
  assert.deepEqual(await waiting(source), [true]);
});

void test('who is moved down or removed after the preview cannot apply, and the preview is void', async () => {
  try {
    const source = await sourceWith([{}]);
    const moved = await preview(source);
    await moveTo('alice', 'inner');
    assert.equal(said(await apply(source, moved)), '403 FORBIDDEN');
    assert.equal(await stateOf(moved), 'void tier_changed');
    assert.deepEqual((await auditsOf(moved.preview_id)).map(({ action, metadata }) => [action, metadata.reason]),
      [['kb.import_preview_created', undefined], ['kb.import_preview_void', 'tier_changed']]);
    await putBack();
    assert.deepEqual(staleOf(await apply(source, moved)), ['409 PREVIEW_STALE', 'tier_changed'], 'core again does not bring it back');

    const left = await preview(source);
    await remove('alice');
    assert.equal(await stateOf(left), 'void tier_changed');
    assert.equal((await apply(source, left)).status, 403);
    await putBack();
    assert.deepEqual(staleOf(await apply(source, left)), ['409 PREVIEW_STALE', 'tier_changed']);
    assert.deepEqual(await waiting(source), [true]);
  } finally {
    await putBack();
  }
});

void test('another core member\'s preview is the same 404 as none', async () => {
  const source = await sourceWith([{ docs: [{ list: lists('alice') }] }]);
  const made = await preview(source);
  const none = { ...made, preview_id: 'kip_' + hex(32) };
  // The workspace admin is a core member too: a preview is still only its maker's.
  for (const [what, answer] of [['read', (other: KbImportPreview) => call('boss', pathOf(source, other))],
    ['apply', (other: KbImportPreview) => apply(source, other, { who: 'boss' })]] as const) {
    const theirs = await answer(made);
    assert.equal(said(theirs), '404 NOT_FOUND', what);
    assert.deepEqual(theirs.json, (await answer(none)).json, what);
  }
  assert.deepEqual([await stateOf(made), await waiting(source)], ['open', [true]]);
  assert.deepEqual((await auditsOf(made.preview_id)).map(({ action }) => action), ['kb.import_preview_created']);
  // Control: its maker applies it.
  assert.equal((await apply(source, made)).status, 200);
  assert.deepEqual(await waiting(source), [false]);
});

void test('a preview changes no folder, document, sync mark or tuple', async () => {
  const everything = async () => ({
    folders: (await sql`select s.* from kb_spaces s where s.tenant_id = ${tenantId} order by s.id`.execute(admin)).rows,
    docs: (await sql`select d.* from kb_docs d where d.tenant_id = ${tenantId} order by d.id`.execute(admin)).rows,
    shares: (await sql`select x.* from kb_doc_shares x where x.tenant_id = ${tenantId} order by x.doc_id, x.subject_id`.execute(admin)).rows,
    marks: (await sql`select object_type, object_id, version, synced_version from authz_sync where tenant_id = ${tenantId}
      order by object_type, object_id`.execute(admin)).rows,
    tuples: needsFga.skip ? [] : await storedTuples(),
  });
  const source = await sourceWith([{ docs: [{ shares: [{ subject: 'user', subject_id: people.carol.id }] }] }], { pushed: true });
  await quiet();
  // The background retry may push an object once more after it is settled, which moves its sync mark.
  await sync.withRetryPaused(async () => {
    const before = await everything();
    const made = await preview(source, [{ kind: 'personal', owner_id: people.bob.id, classification: 'internal' }]);
    assert.equal((await call('alice', pathOf(source, made))).status, 200);
    assert.deepEqual(await everything(), before);
  });
});

void test('a preview writes nothing to the permission service', needsFga, async () => {
  const place = await channel(['alice', 'bob']);
  const source = await sourceWith([{ docs: [{ shares: [{ subject: 'user', subject_id: people.carol.id }] }] }]);
  await quiet();
  // Without the background retry, for the same reason as above.
  await sync.withRetryPaused(async () => {
    const before = await storedTuples();
    assert.ok(before.length > 0);
    await preview(source, [{ kind: 'channel', channel_id: place, classification: null }]);
    assert.deepEqual(await storedTuples(), before);
  });
});

// ---- Who reads -------------------------------------------------------------------------------------------------------
void test('who the preview says will read is who reads after apply, in the permission service and the database', needsFga, async () => {
  const user = (who: Who) => ({ subject: 'user' as const, subject_id: people[who].id });
  const place = await channel(['alice', 'bob']);
  const shared = await channel(['alice', 'dave']);
  const project = await unit('project', ['alice', 'carol']);
  type Case = Parameters<typeof sourceWith>[0][number] & { setting: Setting; readers: Partial<Record<Who, number>> };
  // A channel's folder without a ceiling of its own goes up to confidential: the secret one is held, and nobody reads it.
  const byCore: Case[] = [
    { docs: [{ level: 'public' }, { level: 'internal' }, { level: 'confidential' }, { level: 'secret' }],
      setting: { kind: 'tenant', classification: null }, readers: { boss: 4, alice: 4, bob: 3, dave: 3, carol: 2, gina: 1 } },
    { docs: [{ level: 'public' }, { level: 'internal' }, { level: 'confidential' }],
      setting: { kind: 'tenant', classification: 'internal' }, readers: { boss: 3, alice: 3, bob: 3, dave: 3, carol: 2 } },
    { docs: [{ level: 'public', shares: [user('gina')] }, { level: 'internal', shares: [user('carol')] },
      { level: 'confidential', shares: [{ subject: 'channel', subject_id: shared }] }, { level: 'secret' }],
      setting: { kind: 'channel', channel_id: place, classification: null }, readers: { alice: 3, bob: 3, dave: 1, carol: 1, gina: 1 } },
    { docs: [{ level: 'public', shares: [user('gina')] }, { level: 'internal' }, { level: 'confidential' }],
      setting: { kind: 'unit', unit_id: project, classification: null }, readers: { alice: 3, carol: 2, gina: 1 } },
  ];
  // Above what Bob's tier may read, and his all the same: only his own notes, only from the admin, who has to say so.
  const byAdmin: Case[] = [
    { name: people.bob.name + '的筆記',
      docs: [{ level: 'public', shares: [user('gina')] }, { level: 'internal', shares: [user('carol')] }, { level: 'secret' }],
      setting: { kind: 'personal', owner_id: people.bob.id, classification: null, confirm_above_owner: true },
      readers: { bob: 3, carol: 1, gina: 1 } },
  ];
  for (const [maker, cases] of [['alice', byCore], ['boss', byAdmin]] as const) {
    const source = await sourceWith(cases);
    const made = await preview(source, cases.map(({ setting }) => setting), maker);
    const applied = await apply(source, made, { who: maker });
    assert.equal(applied.status, 200, applied.text);
    await quiet();
    for (const [index, { setting, readers }] of cases.entries()) {
      const folder = made.folders[index];
      const name = setting.kind + ' ' + String(setting.classification);
      assert.deepEqual(countsOf(folder.readers_after), readers, name);
      assert.equal(folder.hidden_readers, 0, name);
      const now = { fga: new Map<Who, number>(), database: new Map<Who, number>() };
      for (const { id } of source.folders[index].docs) {
        const read = await readersOf(id);
        for (const side of ['fga', 'database'] as const) for (const who of read[side]) now[side].set(who, (now[side].get(who) ?? 0) + 1);
      }
      for (const side of ['fga', 'database'] as const) assert.deepEqual(Object.fromEntries(now[side]), readers, name + ' in ' + side);
    }
  }
});

void test('a permission service error gives 503, never fewer readers', needsFga, async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  batches.fault = () => Promise.resolve('fail');
  try {
    assert.equal(said(await refusedPreview(source)), '503 UNAVAILABLE');
    assert.equal(said(await call('alice', pathOf(source, made))), '503 UNAVAILABLE');
    assert.equal(said(await apply(source, made)), '503 UNAVAILABLE');
  } finally {
    batches.fault = undefined;
  }
  assert.equal(await stored(source), 1, 'the refused one is not kept');
  assert.equal(await stateOf(made), 'open');
  assert.deepEqual(await waiting(source), [true]);
});

/** Twelve kinds of document, each a question about six people: 72 checks, in 14 batches of five and one of two. */
const manyBatches = async () => {
  const place = await channel(['alice']);
  const source = await sourceWith([{ docs: (['public', 'internal', 'confidential', 'secret'] as const).flatMap((level) => [{ level },
    ...(['bob', 'carol'] as const).map((who) => ({ level, shares: [{ subject: 'user' as const, subject_id: people[who].id }] }))]) }]);
  return { source, settings: [{ kind: 'channel', channel_id: place, classification: null }] as const };
};

void test('one failed or unanswered batch of permission checks makes the whole preview 503 and stores nothing', needsFga, async () => {
  const { source, settings } = await manyBatches();
  for (const fault of ['fail', 'drop'] as const) {
    let faults = 0;
    batches.fault = ({ checks }) => {
      if (checks.length === 5) return Promise.resolve(undefined);
      faults += 1;
      return Promise.resolve(fault);
    };
    try {
      assert.equal(said(await refusedPreview(source, settings)), '503 UNAVAILABLE', fault);
    } finally {
      batches.fault = undefined;
    }
    assert.equal(faults, 1, 'one batch of them all');
  }
  assert.equal(await stored(source), 0);
});

void test('a preview over 50 checks, or over 100 contextual tuples in total, is split into batches and still answers', needsFga, async () => {
  const { source, settings } = await manyBatches();
  await quiet();
  batches.asked = [];
  const made = await preview(source, settings);
  assert.deepEqual(batches.asked.map(({ checks }) => checks), [...Array.from({ length: 14 }, () => 5), 2]);
  assert.deepEqual(countsOf(only(made).readers_after), { alice: 9, bob: 3, carol: 2 });

  const wide = await sourceWith([{ docs: [{ shares: Array.from({ length: 40 }, (_, index) =>
    ({ subject: 'user' as const, subject_id: 'usr_nobody_' + String(index) })) }] }]);
  batches.asked = [];
  await preview(wide);
  assert.deepEqual(batches.asked.map(({ checks }) => checks), [5, 1]);
  assert.ok(batches.asked.some(({ tuples }) => tuples > 100), 'more than one check may carry');
});

// ---- While permissions are on their way ------------------------------------------------------------------------------
void test('a preview waits for pending permission changes and refuses while they last', async () => {
  const source = await sourceWith([{}]);
  await quiet();
  await sync.markPendingCommitted(tenantId, tenantObject);
  assert.equal((await call('alice', source.path, askedFor(source))).status, 201, 'a short one is waited for');
  const place = { type: 'channel', id: await channel(['alice']) } as const;
  await quiet();
  await sync.withRetryPaused(async () => {
    await sync.markPendingCommitted(tenantId, place);
    assert.equal(said(await call('alice', source.path, askedFor(source))), '503 UNAVAILABLE');
    assert.equal(await stored(source), 1);
    assert.equal(await sync.flush(tenantId, [place]), true);
    assert.equal((await call('alice', source.path, askedFor(source))).status, 201);
  });
});

void test('a pending change on any permission object, not only the workspace row, refuses the preview, even when the sync looks stuck', async () => {
  const source = await sourceWith([{}]);
  const department = { type: 'org_unit', id: await unit('department', ['bob']) } as const;
  await quiet();
  await sync.withRetryPaused(async () => {
    await sync.markPendingCommitted(tenantId, department);
    assert.equal(said(await call('alice', source.path, askedFor(source))), '503 UNAVAILABLE', 'just now');
    await sql`update authz_sync set updated_at = now() - interval '1 hour' where tenant_id = ${tenantId}
      and object_type = 'org_unit' and object_id = ${department.id}`.execute(admin);
    assert.equal(said(await call('alice', source.path, askedFor(source))), '503 UNAVAILABLE', 'for an hour');
  });
  assert.equal(await stored(source), 0);
});

void test('a permission change while the answers come in makes no preview', needsFga, async () => {
  const source = await sourceWith([{}]);
  // The channel comes first: a new one is a permission change too, and would leave the preview out of date.
  const place = { type: 'channel', id: await channel(['alice']) } as const;
  await quiet();
  const made = await preview(source);
  const whileAsked = async (request: () => ReturnType<typeof call>) => {
    let changed = false;
    batches.fault = async () => {
      if (!changed) await push([place]);
      changed = true;
      return undefined;
    };
    try {
      return said(await request());
    } finally {
      batches.fault = undefined;
      assert.equal(changed, true);
    }
  };
  assert.equal(await whileAsked(() => call('alice', pathOf(source, made))), '503 UNAVAILABLE', 'reading one');
  assert.equal(await whileAsked(() => call('alice', source.path, askedFor(source))), '503 UNAVAILABLE', 'making one');
  assert.equal(await stored(source), 1);
});

// ---- What has to be confirmed ----------------------------------------------------------------------------------------
void test('a member the source does not list is a new reader to confirm', async () => {
  const source = await sourceWith([{ docs: [{}, { list: lists('boss', 'alice', 'dave') }] }]);
  const made = await preview(source);
  assert.deepEqual(kindsOf(only(made)), ['new_readers']);
  assert.equal(made.needs_confirmation, 1);
  const { readers, hidden_new_readers } = item(made, 'new_readers');
  assert.deepEqual(readers, [{ user_id: people.bob.id, name: people.bob.name, tier: 'inner', doc_count: 1, highest_level: 'confidential', is_you: false }]);
  assert.equal(hidden_new_readers, 0);
  const seen = new Map(only(made).readers_after.map((reader) => [reader.user_id, [reader.doc_count, reader.seen_in_source, reader.is_you]]));
  assert.deepEqual(seen.get(people.bob.id), [2, false, false], 'reads both, and the source showed only one');
  assert.deepEqual(seen.get(people.alice.id), [2, true, true]);
  assert.equal(said(await apply(source, made, { confirmed: [] })), '422 UNCONFIRMED');
  assert.equal((await apply(source, made)).status, 200);
});

void test('a member of a look-alike domain is not seen by the source', async () => {
  assert.ok(people.dave.email.endsWith(companyDomain) && !people.dave.email.endsWith('@' + companyDomain));
  const source = await sourceWith([{ docs: [{ list: { entries: [{ type: 'domain', domain: companyDomain.toUpperCase() }] } }] }]);
  const made = await preview(source);
  assert.deepEqual(namesOf(only(made).readers_after), inner);
  assert.deepEqual(namesOf(item(made, 'new_readers').readers), ['dave']);
  assert.equal(only(made).source.domain_wide, true);
});

void test('a group in the source makes no member seen', async () => {
  // Even one with the address of a member.
  const source = await sourceWith([{ docs: [{ list: { entries: [sees('boss'), sees('alice'), { type: 'group', email: people.bob.email }] } }] }]);
  const made = await preview(source);
  assert.deepEqual(namesOf(item(made, 'new_readers').readers), ['bob', 'dave']);
  assert.equal(only(made).source.groups, 1);
});

void test('a link anyone can open makes no member seen', async () => {
  const source = await sourceWith([{ docs: [{ list: { entries: [sees('boss'), sees('alice'), { type: 'anyone' }] } }] }]);
  const made = await preview(source);
  assert.deepEqual(namesOf(item(made, 'new_readers').readers), ['bob', 'dave']);
  assert.equal(only(made).source.link_anyone, true);
});

void test('a member whose email is not verified is not seen through the source\'s account or domain', async () => {
  const named = await sourceWith([{ docs: [{ list: lists(...inner) }] }]);
  const byDomain = await sourceWith([{ docs: [{ list: { entries: [sees('dave'), { type: 'domain', domain: companyDomain }] } }] }]);
  const verified = (is: boolean) => sql`update "user" set "emailVerified" = ${is} where id = ${people.bob.id}`.execute(admin);
  for (const source of [named, byDomain]) assert.deepEqual(only(await preview(source)).items, [], 'a verified one is');
  await verified(false);
  try {
    for (const source of [named, byDomain]) {
      assert.deepEqual(namesOf(item(await preview(source), 'new_readers').readers), ['bob']);
    }
  } finally {
    await verified(true);
  }
});

void test('a level below the suggestion needs confirming, and the same level does not', async () => {
  const source = await sourceWith([{ docs: [{ level: 'internal' }, { level: 'confidential' }] }]);
  const made = await preview(source, [{ kind: 'tenant', classification: 'internal' }]);
  assert.deepEqual(kindsOf(only(made)), ['below_suggestion']);
  const { chosen_level, suggested_level, doc_count, reasons } = item(made, 'below_suggestion');
  assert.deepEqual({ chosen_level, suggested_level, doc_count, reasons },
    { chosen_level: 'internal', suggested_level: 'confidential', doc_count: 1, reasons: ['source_few'] });
  assert.deepEqual(only(made).levels_after, { public: 0, internal: 1, confidential: 1, secret: 0 });
  assert.equal(said(await apply(source, made, { confirmed: [] })), '422 UNCONFIRMED');
  assert.equal(item(await preview(source, [{ kind: 'tenant', classification: null }]), 'below_suggestion').chosen_level, null);
  assert.deepEqual(only(await preview(source, [{ kind: 'tenant', classification: 'confidential' }])).items, []);
});

void test('a document without a complete source list needs confirming', async () => {
  const source = await sourceWith([{ docs: [{}, { list: null }] }]);
  const made = await preview(source);
  assert.deepEqual(kindsOf(only(made)), ['source_unreadable'], 'nobody is called new when the source says nothing');
  const { doc_count, readers, hidden_readers } = item(made, 'source_unreadable');
  assert.deepEqual([doc_count, countsOf(readers), hidden_readers], [1, { boss: 1, alice: 1, bob: 1, dave: 1 }, 0]);
  assert.deepEqual([only(made).source.complete_docs, only(made).source.unreadable_docs], [1, 1]);
  const none = await preview(await sourceWith([{ docs: [{ list: null }] }]));
  assert.ok(only(none).readers_after.length > 0 && only(none).readers_after.every(({ seen_in_source }) => seen_in_source === null));
  assert.equal(said(await apply(source, made, { confirmed: [] })), '422 UNCONFIRMED');
});

void test('a source list marked incomplete counts as unreadable', async () => {
  // It names everybody here, and bob is missing from the other: neither says anything.
  const source = await sourceWith([{ docs: [{ list: { ...listsEveryone, complete: false } }, { list: { ...lists('alice'), complete: false } }] }]);
  const made = await preview(source);
  assert.deepEqual(kindsOf(only(made)), ['source_unreadable']);
  assert.equal(item(made, 'source_unreadable').doc_count, 2);
  assert.deepEqual(only(made).suggestion_reasons, ['source_unreadable']);
});

void test('a folder that only gets stricter needs no confirming', async () => {
  const source = await sourceWith([{ docs: [{ level: 'public', list: { entries: [...listsEveryone.entries, { type: 'domain', domain: companyDomain }] } }] }]);
  const made = await preview(source, [{ kind: 'tenant', classification: 'secret' }]);
  assert.equal(only(made).suggested_level, 'internal');
  assert.equal(made.needs_confirmation, 0);
  assert.deepEqual(only(made).items, []);
  assert.equal((await apply(source, made, { confirmed: [] })).status, 200);
});

void test('one item not confirmed applies nothing, and the preview stays open', async () => {
  const source = await sourceWith([{ docs: [{ list: lists('alice') }] }, { docs: [{ list: null }] }]);
  const made = await preview(source);
  const [first, second] = itemsOf(made);
  assert.equal(itemsOf(made).length, 2);
  for (const [confirmed, missing] of [[[first], [second]], [[second], [first]]]) {
    const answer = await apply(source, made, { confirmed });
    assert.equal(said(answer), '422 UNCONFIRMED');
    assert.deepEqual(missingOf(answer), missing);
    assert.deepEqual(await waiting(source), [true, true]);
    assert.equal(await stateOf(made), 'open');
  }
  assert.equal((await apply(source, made)).status, 200);
  assert.deepEqual(await waiting(source), [false, false]);
});

void test('applying a preview waits while Computer Use may run, and the preview stays open; closing one does not wait', async () => {
  const [source, other] = [await sourceWith([{}]), await sourceWith([{}])];
  const [made, outdated] = [await preview(source), await preview(other)];
  const waits = async () => {
    const answer = await apply(source, made);
    assert.equal(said(answer), '400 BAD_REQUEST');
    assert.ok(answer.text.includes(computerUseRunningText), answer.text);
    assert.deepEqual(await waiting(source), [true]);
    assert.equal(await stateOf(made), 'open');
  };
  const run = await mayRunComputerUse(admin, tenantId, people.alice.id);
  try {
    await waits();
    // Making, reading and closing a preview open nothing to anyone.
    await preview(source);
    assert.equal((await call('alice', pathOf(source, made))).status, 200);
    await addDoc(other, other.folders[0], {});
    assert.deepEqual(staleOf(await call('alice', pathOf(other, outdated))), ['409 PREVIEW_STALE', 'stale']);
    assert.equal(await stateOf(outdated), 'void stale');
    // A stopped run counts for 10 seconds more.
    await run.stop('1 second');
    await waits();
  } finally {
    await run.stop('11 seconds');
  }
  assert.equal((await apply(source, made)).status, 200);
  assert.deepEqual(await waiting(source), [false]);
  assert.deepEqual((await auditsOf(made.preview_id)).map(({ action }) => action),
    ['kb.import_preview_created', 'kb.import_preview_applied'], 'a refused apply leaves no record');
});

void test('the items to confirm are the server\'s, not the page\'s', async () => {
  const source = await sourceWith([{ docs: [{ list: lists('alice') }] }]);
  const made = await preview(source);
  const none = await apply(source, made, { confirmed: [] });
  assert.equal(said(none), '422 UNCONFIRMED');
  assert.deepEqual(missingOf(none), itemsOf(made));
  const added = await apply(source, made, { confirmed: [...itemsOf(made), source.folders[0].spaceId + ':below_suggestion'] });
  assert.equal(said(added), '422 UNCONFIRMED', 'an item the preview does not have');
  assert.deepEqual(missingOf(added), []);
  const told = await call('alice', pathOf(source, made) + '/apply', { preview_version: made.preview_version, confirmed: [], required: [] });
  assert.ok(told.status >= 400 && told.status < 500, 'a page cannot say what has to be confirmed');
  assert.deepEqual(await waiting(source), [true]);
  assert.equal(await stateOf(made), 'open');
});

// ---- Applying --------------------------------------------------------------------------------------------------------
void test('one folder that cannot be set leaves every folder of the batch locked', async () => {
  const source = await sourceWith([{}, {}]);
  // The second one's ceiling is below its own documents.
  const made = await preview(source, [plain, { ...plain, max_level: 'internal' }]);
  const answer = await apply(source, made);
  assert.deepEqual(await waiting(source), [true, true]);
  assert.equal(said(answer), '409 CONFLICT');
  assert.equal(await stateOf(made), 'open');
  assert.deepEqual((await auditsOf(made.preview_id)).map(({ action }) => action), ['kb.import_preview_created']);
  assert.deepEqual(await auditsOf(source.folders[0].spaceId), []);
});

void test('a folder set up by someone else after the preview fails the whole batch with 409', async () => {
  // Without documents, so that only the folder itself says it was set up.
  const source = await sourceWith([{}, { docs: [] }]);
  const made = await preview(source);
  await openSpaces(admin, tenantId, [source.folders[1].spaceId]);
  const answer = await apply(source, made);
  assert.equal(answer.status, 409, answer.text);
  assert.deepEqual(await waiting(source), [true, false]);
  const { classification } = (await sql<{ classification: string }>`select classification from kb_spaces where tenant_id = ${tenantId}
    and id = ${source.folders[1].spaceId}`.execute(admin)).rows[0];
  assert.equal(classification, 'secret', 'what the other one set stays');
  assert.equal(said(await refusedPreview(source)), '409 NOT_AWAITING');
});

void test('a folder that looks personal is still the admin\'s when applied from a preview', async () => {
  const source = await sourceWith([{ name: people.bob.name + '的筆記' }]);
  const made = await preview(source);
  assert.deepEqual(only(made).suggestion_reasons, ['looks_personal', 'source_few']);
  assert.equal(said(await apply(source, made)), '403 FORBIDDEN');
  assert.deepEqual(await waiting(source), [true]);
  assert.equal((await apply(source, await preview(source, [], 'boss'), { who: 'boss' })).status, 200);
  assert.deepEqual(await waiting(source), [false]);
});

void test('the folders are written as the person who applies, not as the sync', async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  const answer = await apply(source, made);
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(await waiting(source), [false]);
  const [saved, ...more] = await auditsOf(source.folders[0].spaceId);
  assert.equal(more.length, 0);
  assert.deepEqual([saved.action, saved.actor_id, saved.metadata.preview_id, saved.metadata.first_setup],
    ['kb.space_updated', people.alice.id, made.preview_id, true]);
  assert.equal(said(await apply(source, made)), '409 NOT_AWAITING', 'once only');
});

void test('an awaiting folder set without a preview applied in the same transaction gives 409 PREVIEW_REQUIRED, from the PUT and from the batch', async () => {
  const source = await sourceWith([{}, {}]);
  const [first, second] = source.folders;
  const put = await call('alice', '/kb/sources/' + source.id + '/spaces', { folder: first.name, ...plain }, { method: 'PUT' });
  assert.equal(said(put), '409 PREVIEW_REQUIRED');
  const elsewhere = await sourceWith([{}]);
  const applied = await preview(elsewhere);
  assert.equal((await apply(elsewhere, applied)).status, 200);
  const setting = { kind: 'tenant' as const, channel_id: null, owner_id: null, classification: 'confidential' as const };
  for (const fromPreview of [null, applied.preview_id]) {
    let recorded = 0;
    assert.equal(await kb.saveFolders(as('alice'), source.id, async (tx) => {
      await kb.requireCoreNow(tx, as('alice'));
      return { folders: [first, second].map(({ name }) => ({ folder: name, setting })), expectAwaiting: true, fromPreview,
        record: () => { recorded += 1; return Promise.resolve(); } };
    }), 'preview_required');
    assert.equal(recorded, 0);
  }
  assert.deepEqual(await waiting(source), [true, true]);
  // Once it is set up, a change of its setting needs none.
  assert.equal((await call('alice', '/kb/sources/' + elsewhere.id + '/spaces',
    { folder: elsewhere.folders[0].name, kind: 'tenant', classification: 'secret' }, { method: 'PUT' })).status, 200);
});

// ---- What is never told ----------------------------------------------------------------------------------------------
/** Every answer a preview gives, and everything recorded about it, as one text. */
async function told(source: Source, settings: readonly Setting[] = []) {
  const made = await preview(source, settings);
  const answers = [await call('alice', pathOf(source, made)), await apply(source, made, { confirmed: [] }),
    await apply(source, made, { version: '0'.repeat(64) }), await apply(source, made), await apply(source, made)];
  assert.deepEqual(answers.map(({ status }) => status), [200, 422, 409, 200, 409]);
  const audits = [...await auditsOf(made.preview_id), ...(await Promise.all(source.folders.map(({ spaceId }) => auditsOf(spaceId)))).flat()];
  assert.deepEqual(audits.map(({ action }) => action), ['kb.import_preview_created', 'kb.import_preview_applied',
    ...source.folders.map(() => 'kb.space_updated')]);
  return { made, audits, text: JSON.stringify([made, answers.map(({ text }) => text), audits]) };
}

void test('no title, path, file name or document id of a locked folder is in any answer or audit', async () => {
  const source = await sourceWith([{ docs: [{ title: '薪資表', list: lists('alice') }, { title: '會議', list: null }] }]);
  const { made, text } = await told(source);
  assert.equal(only(made).sensitive_name_count, 1, 'how many look sensitive is told');
  for (const { id, title, path, word } of source.folders[0].docs) {
    for (const [what, secret] of Object.entries({ id, title, path, word })) assert.ok(!text.includes(secret), what);
  }
});

void test('no outside account or group of the source is in any answer or audit', async () => {
  const outside = { account: 'who@outside.test', group: 'team@outside.test', domain: 'partner.test' };
  const source = await sourceWith([{ docs: [{ list: { entries: [sees('alice'), { type: 'user', email: outside.account, role: 'writer' },
    { type: 'group', email: outside.group }, { type: 'domain', domain: outside.domain }] } }] }]);
  const { made, text } = await told(source);
  assert.deepEqual([only(made).source.outside_accounts, only(made).source.groups, only(made).source.domain_wide], [1, 1, true], 'counted');
  for (const one of [...Object.values(outside), ...[outside.account, outside.group, people.alice.email]
    .map((email) => sourceEmailHmac(fakeSourceEmailKey, tenantId, email))]) assert.ok(!text.includes(one), one);
});

void test('who reads only through a channel you cannot read is counted, not named', async () => {
  const mine = await channel(['alice']);
  const open = await channel(['dave'], 'public');
  const closed = await channel(['bob', 'alice']);
  const source = await sourceWith([{ docs: [{ shares: [{ subject: 'channel', subject_id: open }] },
    { shares: [{ subject: 'channel', subject_id: closed }] }, { shares: [{ subject: 'group', subject_id: await group(['carol']) }] }] }]);
  // Then alice is put out of it.
  await admin.transaction().execute(leaveChannel(closed, 'alice'));
  await push([{ type: 'channel', id: closed }]);
  const made = await preview(source, [{ kind: 'channel', channel_id: mine, classification: 'internal' }]);
  const folder = only(made);
  assert.deepEqual(countsOf(folder.readers_after), { alice: 3, dave: 1 });
  assert.equal(folder.hidden_readers, 2, 'bob of the channel and carol of the group');
  for (const who of ['bob', 'carol'] as const) {
    assert.ok(!JSON.stringify(made).includes(people[who].id) && !JSON.stringify(made).includes(people[who].name), who);
  }
  if (needsFga.skip) return;
  assert.equal((await apply(source, made)).status, 200);
  await quiet();
  const real = new Set<Who>();
  for (const { id } of source.folders[0].docs) for (const who of (await readersOf(id)).fga) real.add(who);
  assert.equal(real.size, folder.readers_after.length + folder.hidden_readers, 'nobody who reads is left out');
});

void test('who reads only through a hidden share and is not in the source makes (a) to confirm, as another N', async () => {
  const closed = await channel(['carol']);
  const source = await sourceWith([{ docs: [{ list: lists('alice'), shares: [{ subject: 'channel', subject_id: closed }] }] }]);
  const mine: Setting = { kind: 'personal', owner_id: people.alice.id, classification: 'confidential' };
  // Nobody who may be named is new, and carol reads nothing that is confidential.
  assert.deepEqual(only(await preview(source, [mine])).items, []);
  const made = await preview(source, [{ ...mine, classification: 'internal' }]);
  assert.deepEqual(kindsOf(only(made)), ['new_readers', 'below_suggestion']);
  const { readers, hidden_new_readers } = item(made, 'new_readers');
  assert.deepEqual([readers, hidden_new_readers], [[], 1]);
  assert.deepEqual([only(made).hidden_readers, only(made).hidden_new_readers], [1, 1]);
  assert.equal(said(await apply(source, made, { confirmed: [item(made, 'below_suggestion').item_id] })), '422 UNCONFIRMED');
});

void test('a private channel you cannot read is the same 404 as none', async () => {
  const source = await sourceWith([{}]);
  const closed = await channel(['bob']);
  const to = (channelId: string): Setting[] => [{ kind: 'channel', channel_id: channelId, classification: 'confidential' }];
  const refused = await refusedPreview(source, to(closed));
  assert.equal(said(refused), '404 NOT_FOUND');
  assert.deepEqual(refused.json, (await refusedPreview(source, to('chn_preview_none'))).json);
  await admin.transaction().execute(addToChannel(closed, 'alice'));
  await push([{ type: 'channel', id: closed }]);
  await preview(source, to(closed));
});

// The database shows a core member every project's channel, to manage it. Only the preview's own question whether she may
// read the channel keeps these two.
void test('a project\'s channel you are not in is the same 404 as none', async () => {
  const source = await sourceWith([{}]);
  const { id, project } = await projectChannel(['bob']);
  const shown = await withSession(db, as('alice'), (tx) =>
    sql`select 1 from channels where tenant_id = ${tenantId} and id = ${id}`.execute(tx));
  assert.equal(shown.rows.length, 1, 'the database shows it to her');
  const to = (channelId: string): Setting[] => [{ kind: 'channel', channel_id: channelId, classification: 'confidential' }];
  const refused = await refusedPreview(source, to(id));
  assert.equal(said(refused), '404 NOT_FOUND');
  assert.deepEqual(refused.json, (await refusedPreview(source, to('chn_preview_none'))).json);
  await admin.transaction().execute(async (tx) => {
    await addToUnit(project, 'alice')(tx);
    await addToChannel(id, 'alice')(tx);
  });
  await push([{ type: 'org_unit', id: project }, { type: 'channel', id }]);
  await preview(source, to(id));
});

// Every channel of this file was made by the boss, who is in it only when a test says so.
const into = (channelId: string): Setting[] => [{ kind: 'channel', channel_id: channelId, classification: 'confidential' }];
const archive = (id: string) => admin.transaction().execute((tx) =>
  sql`update channels set archived = true where tenant_id = ${tenantId} and id = ${id}`.execute(tx));

void test('a preview takes a private channel only while its maker is in it', async () => {
  const source = await sourceWith([{}]);
  const left = await channel(['boss', 'alice']);
  await preview(source, into(left), 'boss');
  await admin.transaction().execute(leaveChannel(left, 'boss'));
  await push([{ type: 'channel', id: left }]);
  const before = await stored(source);
  const refused = await refusedPreview(source, into(left), 'boss');
  assert.equal(said(refused), '404 NOT_FOUND');
  assert.deepEqual(refused.json, (await refusedPreview(source, into('chn_preview_none'), 'boss')).json);
  assert.equal(await stored(source), before, 'no preview was made');
  // One that has had no member yet: the database shows it to the boss, who made it, and the boss is not in it.
  const empty = await channel([]);
  const state = await sql`select c.had_member, (select count(*)::int from channel_members m
    where m.tenant_id = c.tenant_id and m.channel_id = c.id) as members
    from channels c where c.tenant_id = ${tenantId} and c.id = ${empty}`.execute(admin);
  assert.deepEqual(state.rows, [{ had_member: false, members: 0 }], 'no member yet: nobody is or was in it');
  const shown = await withSession(db, as('boss'), (tx) =>
    sql`select br_can_read_channel(${tenantId}, ${empty}) as readable`.execute(tx));
  assert.deepEqual(shown.rows, [{ readable: true }], 'no member yet: the database shows it to the boss');
  const kept = await stored(source);
  const refusedEmpty = await refusedPreview(source, into(empty), 'boss');
  assert.equal(said(refusedEmpty), '404 NOT_FOUND', 'no member yet: it is refused');
  assert.deepEqual(refusedEmpty.json, (await refusedPreview(source, into('chn_preview_none'), 'boss')).json,
    'no member yet: the same answer as none');
  assert.equal(await stored(source), kept, 'no member yet: no preview was made');
  // Control: who is in it, and a public channel the caller is not in.
  await preview(source, into(left));
  const open = await channel(['dave'], 'public');
  assert.equal((await apply(source, await preview(source, into(open), 'boss'), { who: 'boss' })).status, 200);
  // Back in the channel, it is taken again.
  const next = await sourceWith([{}]);
  await admin.transaction().execute(addToChannel(left, 'boss'));
  await push([{ type: 'channel', id: left }]);
  assert.equal((await apply(next, await preview(next, into(left), 'boss'), { who: 'boss' })).status, 200);
});

void test('a preview takes no archived channel, private or public', async () => {
  const source = await sourceWith([{}]);
  for (const visibility of ['private', 'public'] as const) {
    const archived = await channel(['alice'], visibility);
    await preview(source, into(archived));
    await archive(archived);
    const before = await stored(source);
    const refused = await refusedPreview(source, into(archived));
    assert.equal(said(refused), '404 NOT_FOUND', visibility);
    assert.deepEqual(refused.json, (await refusedPreview(source, into('chn_preview_none'))).json, visibility);
    assert.equal(await stored(source), before, visibility + ': no preview was made');
  }
});

void test('a preview locks the channels of its folders by id, not in the order asked', async () => {
  const source = await sourceWith([{}, {}]);
  const [first, second] = [await channel(['alice']), await channel(['alice'])].sort();
  const lock = (id: string) => (tx: DbTransaction) => sql`select from channels where tenant_id = ${tenantId} and id = ${id}
    for no key update nowait`.execute(tx);
  await quiet();
  // It waits for the first channel while the second one is still free, although the second one is asked first.
  const { answer, waited } = await during(lock(first),
    () => call('alice', source.path, askedFor(source, [...into(second), ...into(first)])), lock(second));
  assert.equal(waited, true, 'it waits for the first channel');
  assert.equal(answer.status, 201, answer.text);
});

/** The API with something done each time Postgres has answered a query of the knowledge service with `text` in it, before
 *  the service goes on. The transaction of that query stays open meanwhile. */
const appPausing = (text: string, pause: () => Promise<void>) => {
  const found = new WeakSet<object>();
  const plugin: KyselyPlugin = {
    transformQuery({ node, queryId }) {
      if (node.kind === 'RawNode' && node.sqlFragments.some((part) => part.includes(text))) found.add(queryId);
      return node;
    },
    async transformResult({ queryId, result }) {
      if (found.has(queryId)) await pause();
      return result;
    },
  };
  return appWith({ kb: new KbService(db.withPlugin(plugin), sync, () => undefined) });
};
const readingFolders = 'br_kb_setup_preview_people(';
/** Whether the row that a message in the channel changes is free, asked without waiting for it. */
const isFree = (channelId: string) => admin.transaction().execute((tx) => sql`select from channels
  where tenant_id = ${tenantId} and id = ${channelId} for no key update nowait`.execute(tx)).then(() => true, (error: unknown) => {
  if (error instanceof Error && 'code' in error && error.code === '55P03') return false;
  throw error;
});

void test('a message is posted in the channel while a preview still reads its folders', async () => {
  const source = await sourceWith([{}]);
  const chosen = await channel(['alice']);
  await quiet();
  const posted: string[] = [];
  const through = appPausing(readingFolders, async () => {
    // Only into a free channel: a message that waits for the preview would keep the preview waiting for it.
    posted.push(await isFree(chosen)
      ? said(await call('alice', '/channels/' + chosen + '/messages', { topic: 'FAKE', body: 'FAKE' })) : 'the channel is locked');
  });
  const answer = await call('alice', source.path, askedFor(source, into(chosen)), { through });
  assert.deepEqual(posted, ['201']);
  assert.equal(answer.status, 201, answer.text);
});

void test('a preview takes no channel that is archived while it is made', async () => {
  const source = await sourceWith([{}]);
  const none = await refusedPreview(source, into('chn_preview_none'));
  assert.equal(said(none), '404 NOT_FOUND');
  // The archive has not committed yet when the preview asks for the channel.
  const racing = await channel(['alice']);
  await quiet();
  const { answer, waited } = await during((tx) => sql`update channels set archived = true
    where tenant_id = ${tenantId} and id = ${racing}`.execute(tx), () => call('alice', source.path, askedFor(source, into(racing))));
  assert.equal(waited, true, 'the preview waited for the archive to commit');
  assert.equal(said(answer), '404 NOT_FOUND');
  assert.deepEqual(answer.json, none.json);
  // The channel is in use when the folders are read, and archived before the preview is made.
  const later = await channel(['alice']);
  await quiet();
  const through = appPausing(readingFolders, async () => { if (await isFree(later)) await archive(later); });
  const refused = await call('alice', source.path, askedFor(source, into(later)), { through });
  assert.equal(said(refused), '404 NOT_FOUND');
  assert.deepEqual(refused.json, none.json);
  assert.equal(await stored(source), 0, 'no preview was made');
});

void test('a preview answers within seconds while its channel or the members are locked, and is not made', { timeout: 60_000 }, async () => {
  const source = await sourceWith([{}]);
  const chosen = await channel(['alice']);
  const holds: [string, (tx: DbTransaction) => Promise<unknown>][] = [
    ['the channel', (tx) => sql`select from channels where tenant_id = ${tenantId} and id = ${chosen} for no key update`.execute(tx)],
    ['the members', (tx) => sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx)],
  ];
  for (const [name, hold] of holds) {
    await quiet();
    // What the request said while the lock was still held; undefined when it was still waiting after 10 s.
    const held = await admin.transaction().execute(async (tx) => {
      await hold(tx);
      const sent = call('alice', source.path, askedFor(source, into(chosen)));
      const stop = new AbortController();
      const answer = await Promise.race([sent, delay(10_000, undefined, { signal: stop.signal })]).finally(() => { stop.abort(); });
      return { sent, answer };
    });
    await held.sent;
    assert.ok(held.answer, name + ': it answered while the lock was held');
    assert.equal(said(held.answer), '503 UNAVAILABLE', name);
    assert.equal((held.answer.json as { error: { retryable: boolean } }).error.retryable, true, name);
    assert.equal(await stored(source), 0, name + ': no preview was made');
  }
  await preview(source, into(chosen));
});

void test('a preview starts over once after a deadlock, and is not made after a second one', async () => {
  const source = await sourceWith([{}]);
  const chosen = await channel(['alice']);
  /** Makes a preview while the first `deadlocks` times that the channel is locked end in a deadlock. */
  const make = async (deadlocks: number) => {
    let locked = 0;
    const through = appPausing('select 1 from channels where tenant_id', () => {
      locked += 1;
      return locked > deadlocks ? Promise.resolve()
        : Promise.reject(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
    });
    await quiet();
    return { answer: await call('alice', source.path, askedFor(source, into(chosen)), { through }), locked: () => locked };
  };
  const second = await make(2);
  assert.equal(said(second.answer), '503 UNAVAILABLE');
  assert.equal(second.locked(), 2);
  assert.equal(await stored(source), 0, 'no preview was made');
  const first = await make(1);
  assert.equal(first.answer.status, 201, first.answer.text);
  assert.equal(first.locked(), 2);
  assert.equal(await stored(source), 1);
  const made = kbImportPreview.parse(first.answer.json);
  assert.deepEqual((await auditsOf(made.preview_id)).map(({ action }) => action), ['kb.import_preview_created']);
});

// A preview made while the channel was already as it is now is not out of date. Another core member who is in the channel
// makes it here, and the row is then given to the boss: the version is of the same inputs.
void test('applying asks again whether the caller is in the channel', async () => {
  const givenToBoss = async (source: Source, channelId: string) => {
    const made = await preview(source, into(channelId));
    await admin.transaction().execute((tx) => sql`update kb_import_previews set created_by = ${people.boss.id}
      where tenant_id = ${tenantId} and id = ${made.preview_id}`.execute(tx));
    return made;
  };
  const source = await sourceWith([{}]);
  const made = await givenToBoss(source, await channel(['alice']));
  const refused = await apply(source, made, { who: 'boss' });
  assert.equal(said(refused), '404 NOT_FOUND');
  assert.equal(await stateOf(made), 'open');
  assert.deepEqual(await waiting(source), [true], 'nothing was saved');
  assert.ok((await auditsOf(made.preview_id)).every(({ action }) => action !== 'kb.import_preview_applied'));
  // Control: the same with the boss in the channel is applied.
  const next = await sourceWith([{}]);
  const kept = await givenToBoss(next, await channel(['alice', 'boss']));
  assert.equal((await apply(next, kept, { who: 'boss' })).status, 200);
  assert.deepEqual(await waiting(next), [false]);
});

void test('who reads only through a project\'s channel you are not in is counted, not named', async () => {
  const { id } = await projectChannel(['bob']);
  const source = await sourceWith([{ docs: [{ shares: [{ subject: 'channel', subject_id: id }] }] }]);
  const made = await preview(source, [{ kind: 'personal', owner_id: people.alice.id, classification: 'internal' }]);
  assert.deepEqual([countsOf(only(made).readers_after), only(made).hidden_readers], [{ alice: 1 }, 1]);
  assert.ok(!JSON.stringify(made).includes(people.bob.id) && !JSON.stringify(made).includes(people.bob.name));
});

// ---- The records -----------------------------------------------------------------------------------------------------
void test('created, applied and void each write one audit without names or titles', async () => {
  const source = await sourceWith([{ docs: [{ list: lists('boss', 'alice', 'dave') }] }, { docs: [{ list: null }] }]);
  const { made, audits, text } = await told(source);
  const [created, applied] = audits;
  assert.deepEqual([created.actor_id, created.metadata], [people.alice.id, { preview_id: made.preview_id, source_id: source.id,
    folder_count: 2, new_readers: 1, below_suggestion: 0, source_unreadable: 1 }]);
  const [first, second] = source.folders.map(({ spaceId }) => spaceId);
  assert.deepEqual([applied.actor_id, applied.metadata], [people.alice.id, { preview_id: made.preview_id,
    confirmed: [{ item_id: first + ':new_readers', kind: 'new_readers' }, { item_id: second + ':source_unreadable', kind: 'source_unreadable' }],
    space_ids: [first, second], new_reader_ids: [people.bob.id], hidden_readers: 0, hidden_new_readers: 0 }]);
  const recorded = JSON.stringify(audits);
  for (const { name, email } of Object.values(people)) assert.ok(!recorded.includes(name) && !text.includes(email));
  for (const { name, docs } of source.folders) assert.ok(!recorded.includes(name) && docs.every(({ title }) => !recorded.includes(title)));

  const next = await sourceWith([{}]);
  const old = await preview(next);
  await push([tenantObject]);
  for (let i = 0; i < 2; i++) assert.deepEqual(staleOf(await apply(next, old)), ['409 PREVIEW_STALE', 'stale']);
  assert.deepEqual((await auditsOf(old.preview_id)).map(({ action, actor_id, metadata }) => [action, actor_id, metadata]).slice(1),
    [['kb.import_preview_void', people.alice.id, { preview_id: old.preview_id, reason: 'stale' }]], 'closed once');
});

void test('the applied audit names (a) by member id and gives hidden readers as a count only', async () => {
  const closed = await channel(['carol']);
  const mine = await channel(['alice', 'bob']);
  const source = await sourceWith([{ docs: [{ list: lists('alice'), shares: [{ subject: 'channel', subject_id: closed }] }] }]);
  const made = await preview(source, [{ kind: 'channel', channel_id: mine, classification: 'internal' }]);
  assert.equal((await apply(source, made)).status, 200);
  const applied = (await auditsOf(made.preview_id)).at(-1);
  assert.equal(applied?.action, 'kb.import_preview_applied');
  assert.deepEqual([applied.metadata.new_reader_ids, applied.metadata.hidden_readers, applied.metadata.hidden_new_readers],
    [[people.bob.id], 1, 1]);
  assert.ok(!JSON.stringify(applied).includes(people.carol.id));
});

// ---- The key of the source's accounts --------------------------------------------------------------------------------
void test('a source email is stored keyed, so a plain hash of a member\'s email matches nothing', async () => {
  const source = await sourceWith([{ docs: [{ list: lists('bob') }] }]);
  const entries = async () => (await sql<{ entries: { email_hmac: string }[] }>`select entries from kb_source_acls
    where tenant_id = ${tenantId} and source_id = ${source.id}`.execute(admin)).rows[0].entries;
  const { email } = people.bob;
  assert.equal((await entries())[0].email_hmac,
    createHmac('sha256', fakeSourceEmailKey).update(tenantId + '\n' + email).digest('hex'));
  assert.deepEqual(namesOf(item(await preview(source), 'new_readers').readers), ['boss', 'alice', 'dave']);
  // What somebody who knows the address but not the key could work out.
  const plainHash = createHash('sha256').update(email).digest('hex');
  await sql`update kb_source_acls set entries = ${JSON.stringify([{ type: 'user', email_hmac: plainHash, role: 'reader' }])}::jsonb
    where tenant_id = ${tenantId} and source_id = ${source.id}`.execute(admin);
  assert.deepEqual(namesOf(item(await preview(source), 'new_readers').readers), inner);
});

void test('without the source email key the preview gives 503', async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  const through = appWith({ sourceEmailHmacKey: undefined });
  const answers = [await call('alice', source.path, askedFor(source), { through }), await call('alice', pathOf(source, made), undefined, { through }),
    await call('alice', pathOf(source, made) + '/apply', { preview_version: made.preview_version, confirmed: [] }, { through })];
  for (const answer of answers) {
    assert.equal(said(answer), '503 UNAVAILABLE');
    assert.ok(answer.text.includes('比對金鑰'), 'it says what is missing');
  }
  assert.equal(await stored(source), 1);
  assert.deepEqual(await waiting(source), [true]);
});

// ---- Limits ----------------------------------------------------------------------------------------------------------
void test('51 folders or 201 document groups are refused; 11 previews in a minute get 429', async () => {
  const source = await sourceWith([{}]);
  await quiet();
  const folders = (count: number) => ({ folders: Array.from({ length: count }, (_, index) => ({ folder: 'none-' + String(index), setting: plain })) });
  assert.equal(said(await call('alice', source.path, folders(51))), '413 PAYLOAD_TOO_LARGE');
  assert.equal(said(await call('alice', source.path, folders(50))), '409 NOT_AWAITING', '50 are looked at');
  // A list of its own for every document makes every document a group.
  const many = await sourceWith([{ docs: Array.from({ length: 201 }, () => ({ list: { ...listsEveryone } })) }]);
  assert.equal(said(await refusedPreview(many)), '413 PAYLOAD_TOO_LARGE');
  // More shares on one document than a question may carry.
  const wide = await sourceWith([{ docs: [{ shares: Array.from({ length: 101 }, (_, index) =>
    ({ subject: 'user' as const, subject_id: 'usr_nobody_' + String(index) })) }] }]);
  assert.equal(said(await refusedPreview(wide)), '413 PAYLOAD_TOO_LARGE');
  assert.equal(await stored(many) + await stored(wide), 0);

  const through = appWith({ rateLimits: {} });
  for (let i = 0; i < 10; i++) assert.equal((await call('alice', source.path, askedFor(source), { through })).status, 201);
  assert.equal(said(await call('alice', source.path, askedFor(source), { through })), '429 RATE_LIMITED');
});

void test('the 10 previews a minute are one person\'s, across tabs and sessions, and re-reading a preview counts', async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  const through = appWith({ rateLimits: {} });
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('alice', source.path, askedFor(source), { through, session: 'one' })).status, 201);
    assert.equal((await call('alice', pathOf(source, made), undefined, { through, session: 'two' })).status, 200);
  }
  for (const session of ['one', 'two', 'three']) {
    assert.equal(said(await call('alice', source.path, askedFor(source), { through, session })), '429 RATE_LIMITED', session);
    assert.equal(said(await call('alice', pathOf(source, made), undefined, { through, session })), '429 RATE_LIMITED', session);
  }
  assert.equal((await call('boss', source.path, askedFor(source), { through })).status, 201, 'the next person has their own');
});

void test('creating and reading a preview use the same quota as applying it', async () => {
  const source = await sourceWith([{}]);
  await quiet();
  let now = 0;
  const through = appWith({ rateLimits: { importPreview: slidingWindowLimiter(10, 60_000, () => now) } });
  const created = await call('alice', source.path, askedFor(source), { through });
  assert.equal(created.status, 201, created.text);
  const made = kbImportPreview.parse(created.json);
  const path = pathOf(source, made);
  for (let read = 0; read < 9; read++) {
    const answer = await call('alice', path, undefined, { through, session: 'two' });
    assert.equal(answer.status, 200, answer.text);
  }

  const batchesBefore = batches.asked.length;
  const payload = { preview_version: made.preview_version, confirmed: itemsOf(made) };
  const applyThis = () => call('alice', path + '/apply', payload, { through, session: 'three' });
  assert.equal(said(await applyThis()), '429 RATE_LIMITED');
  assert.equal(batches.asked.length, batchesBefore);
  assert.equal(await stateOf(made), 'open');
  assert.deepEqual(await waiting(source), [true]);
  assert.deepEqual((await auditsOf(made.preview_id)).map(({ action }) => action), ['kb.import_preview_created']);
  assert.deepEqual(await auditsOf(source.folders[0].spaceId), []);

  now = 60_000;
  const applied = await applyThis();
  assert.equal(applied.status, 200, applied.text);
  assert.equal(await stateOf(made), 'applied');
  assert.deepEqual(await waiting(source), [false]);
});

// ---- Around it -------------------------------------------------------------------------------------------------------
void test('a preview read again is the same preview', async () => {
  const source = await sourceWith([{ docs: [{ list: lists('alice') }] }]);
  const made = await preview(source);
  const again = await call('alice', pathOf(source, made));
  assert.equal(again.status, 200);
  assert.deepEqual(kbImportPreview.parse(again.json), made);
  assert.ok(Math.abs(Date.parse(made.expires_at) - Date.now() - 24 * 3600_000) < 60_000);
  for (const reader of only(made).readers_after) assert.ok(dataLevelRank[reader.highest_level] >= dataLevelRank.confidential);
});

void test('a Bridge token opens none of it, and no answer is cached', async () => {
  const source = await sourceWith([{}]);
  const made = await preview(source);
  const app = appWith({});
  for (const [method, path] of [['POST', source.path], ['GET', pathOf(source, made)], ['POST', pathOf(source, made) + '/apply']]) {
    const response = await app.request('/api' + path, { method, headers: { authorization: 'Bearer brb_fake', 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(response.status, 401, method + ' ' + path);
  }
  const response = await app.request('/api' + pathOf(source, made), { headers: { cookie: people.alice.id + ';one' } });
  assert.deepEqual([response.status, response.headers.get('cache-control')], [200, 'no-store']);
});
