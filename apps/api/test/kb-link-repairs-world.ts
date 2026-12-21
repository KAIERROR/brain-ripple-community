import { randomUUID } from 'node:crypto';
import { audit } from '@brain-ripple/audit';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { Database, DbTransaction } from '../src/db.ts';
import { withKb, withKbSync } from '../src/kb.ts';
import { openSpaces } from './kb-space-fixture.ts';

/** A made-up company for the failed links between documents. Every name, folder and text here is FAKE. The rows go into
 *  the database directly: what is tested is the database, and nothing here asks the permission service. */
const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to set up documents, failures and rights');
export const db = openDb(url);
export const admin = openDb(adminUrl);

const hex = (length: number) => randomUUID().replaceAll('-', '').slice(0, length);
const run = hex(8);
export const tenantId = 'tnt_kblink_' + run;
const otherTenantId = 'tnt_kblink2_' + run;
const commit = 'a'.repeat(40);

/** boss made everything and is in no channel or project of the tests unless one says so. */
export const people = {
  boss: { id: 'usr_kblink_boss_' + run, tenant: tenantId, tier: 'core' },
  alice: { id: 'usr_kblink_alice_' + run, tenant: tenantId, tier: 'core' },
  bob: { id: 'usr_kblink_bob_' + run, tenant: tenantId, tier: 'inner' },
  dave: { id: 'usr_kblink_dave_' + run, tenant: tenantId, tier: 'inner' },
  erin: { id: 'usr_kblink_erin_' + run, tenant: tenantId, tier: 'inner' },
  gina: { id: 'usr_kblink_gina_' + run, tenant: tenantId, tier: 'guest' },
  stranger: { id: 'usr_kblink_stranger_' + run, tenant: otherTenantId, tier: 'core' },
} as const;
export type Who = keyof typeof people;
const everyone = Object.keys(people) as Who[];

const joinRows = async (tx: DbTransaction, who: Who) => {
  const { id, tenant, tier } = people[who];
  await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenant, userId: id, role: 'member', createdAt: new Date() }).execute();
  await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenant} and user_id = ${id}`.execute(tx);
};

export async function setUp() {
  await admin.transaction().execute(async (tx) => {
    for (const id of [tenantId, otherTenantId]) {
      await sql`insert into tenants (id, name) values (${id}, 'Link repairs fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${id}, 'Link repairs fixture', ${id}, now())`.execute(tx);
    }
    for (const who of everyone) {
      const { id } = people[who];
      await tx.insertInto('user').values({ id, name: 'FAKE ' + who, email: id + '@example.test', emailVerified: true }).execute();
      await joinRows(tx, who);
    }
  });
}

const sources: string[] = [];
/** Everything a test made goes with its sources. */
export async function cleanUp() {
  for (const id of sources.splice(0)) await sql`delete from kb_sources where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
}
export async function tearDown() {
  await cleanUp();
  await runner.close();
  await second.close();
  await db.destroy();
  await admin.destroy();
}

// ---- Transactions of a person and of the background work -----------------------------------------------------------
type Open = <T>(operation: (tx: DbTransaction) => Promise<T>) => Promise<T>;
export const as = (who: Who): Open => (operation) => withSession(db, { tenantId: people[who].tenant, userId: people[who].id }, operation);
export const asReader = (who: Who): Open => (operation) => withKb(db, { tenantId: people[who].tenant, userId: people[who].id }, operation);
export const asWriter: Open = (operation) => withKbSync(db, tenantId, operation);
const asSystem: Open = (operation) => withSystemTenant(db, tenantId, operation);

/** A process of the background work: one connection, because the lock that makes it the runner belongs to it. */
const worker = () => {
  let own: Kysely<Database> | undefined;
  const connection = () => {
    own ??= openDb(url, undefined, { max: 1 });
    return own;
  };
  const open: Open = (operation) => withKbSync(connection(), tenantId, operation);
  const ask = async (question: 'br_kb_link_runner_take' | 'br_kb_link_runner_release') => (await open((tx) =>
    sql<{ answer: unknown }>`select ${sql.raw(question)}() as answer`.execute(tx))).rows[0].answer;
  return {
    open,
    take: () => ask('br_kb_link_runner_take'),
    release: () => ask('br_kb_link_runner_release'),
    /** The process ends without a word; a new one is there and has the lock once the old connection is gone. */
    async restart() {
      await own?.destroy();
      own = undefined;
      for (let i = 0; i < 250; i++) {
        if (await ask('br_kb_link_runner_take') === true) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('fixture: the lock of a closed connection was not given back');
    },
    async close() {
      await own?.destroy();
      own = undefined;
    },
  };
};
export const runner = worker();
export const second = worker();

type Kind = 'link' | 'index';
/** No waiting between two tries, unless a test is about the waiting. */
const noWait = ['0 seconds', '0 seconds'] as const;
export const begin = async (source: string, docs: string[], kind: Kind = 'link', open: Open = runner.open) => (await open((tx) =>
  sql<{ doc: string; single: boolean }>`select doc, single from br_kb_link_begin(${source}, ${kind}, ${docs}::text[]) order by doc`
    .execute(tx))).rows;
export const end = (source: string, kind: Kind = 'link', open: Open = runner.open) => open((tx) =>
  sql`select br_kb_link_end(${source}, ${kind})`.execute(tx));
export const recover = (source: string, kind: Kind = 'link', open: Open = runner.open) => open((tx) =>
  sql`select br_kb_link_recover(${source}, ${kind}, ${[...noWait]}::interval[])`.execute(tx));
export const failedIn = async (tx: DbTransaction, doc: string, rev: number, kind: Kind = 'link', waits: readonly string[] = noWait) =>
  (await sql<{ count: number | null }>`select br_kb_link_failed(${doc}, ${kind}, ${rev}, 'timeout', ${[...waits]}::interval[]) as count`
    .execute(tx)).rows[0].count;
export const failed = (doc: string, rev: number, kind: Kind = 'link', waits: readonly string[] = noWait, open: Open = runner.open) =>
  open((tx) => failedIn(tx, doc, rev, kind, waits));

// ---- Folders and documents -----------------------------------------------------------------------------------------
export async function newSource() {
  const id = 'kbs_kblink_' + hex(12);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by, canonical,
      imported_at, imported_commit)
    values (${id}, ${tenantId}, 'FAKE', ${'example/' + id}, 'main', ${people.boss.id}, 60, ${people.boss.id}, 'postgres', now(), ${commit})`
    .execute(admin);
  sources.push(id);
  return id;
}

export interface Folder { source: string; space: string; name: string; channel: string | null; unit: string | null }
/** A folder of `source`: for the whole company, for the people of a channel or a project, or the first person's own. With
 *  `waiting` it still has to be set up. */
export async function folder(source: string, kind: 'tenant' | 'channel' | 'unit' | 'personal', who: readonly Who[] = [],
  waiting = false): Promise<Folder> {
  const id = hex(12);
  const channel = kind === 'channel' ? 'chn_kblink_' + id : null;
  const unit = kind === 'unit' ? 'ou_kblink_' + id : null;
  const made = { source, space: 'ksp_' + hex(24), name: kind + '-' + id, channel, unit };
  await admin.transaction().execute(async (tx) => {
    if (channel) {
      await sql`insert into channels (id, tenant_id, name, visibility, created_by)
        values (${channel}, ${tenantId}, ${'fake-' + id}, 'private', ${people.boss.id})`.execute(tx);
      for (const one of who) await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenantId}, ${channel}, ${people[one].id}, 'member')`.execute(tx);
    }
    if (unit) {
      await sql`insert into org_units (id, tenant_id, kind, name, data_level, created_by)
        values (${unit}, ${tenantId}, 'project', ${'fake-' + id}, 'internal', ${people.boss.id})`.execute(tx);
      for (const one of who) await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
        values (${tenantId}, ${unit}, 'user', ${people[one].id}, 'member', ${people.boss.id})`.execute(tx);
    }
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, channel_id, unit_id, owner_id, awaiting_setup)
      values (${made.space}, ${tenantId}, ${source}, ${made.name}, ${kind}, ${channel}, ${unit},
        ${kind === 'personal' ? people[who[0]].id : null}, true)`.execute(tx);
    if (!waiting) await openSpaces(tx, tenantId, [made.space]);
  });
  return made;
}
export const finishSetup = ({ space }: Folder) => openSpaces(admin, tenantId, [space]);

/** A document at version 2 whose links are still those of version 1; `caughtUp` for one whose links are right. */
export async function doc(place: Folder, { name = 'note-' + hex(12), body = 'FAKE text', level = 'internal', caughtUp = false }:
  { name?: string; body?: string; level?: 'public' | 'internal'; caughtUp?: boolean } = {}) {
  const id = 'kbd_kblink_' + hex(20);
  const path = place.name + '/' + name + '.md';
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev, links_rev)
      values (${id}, ${tenantId}, ${place.source}, ${place.space}, ${path}, ${name}, ${body}, ${level}, ${level}, ${commit}, 2,
        ${caughtUp ? 2 : 1})`.execute(tx);
    for (const rev of [1, 2]) await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
      values (${tenantId}, ${id}, ${rev}, ${path}, ${name}, ${body}, 'import', now(), ${commit})`.execute(tx);
  });
  return id;
}
/** A new text, as a save writes it: the links stay behind. */
export const saveIn = async (tx: DbTransaction, id: string, body = 'FAKE another text') => {
  await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
    select tenant_id, id, rev + 1, path, title, ${body}, 'import', now(), ${commit} from kb_docs
    where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
  await sql`update kb_docs set body = ${body}, rev = rev + 1, updated_at = now() where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
};
export const save = (id: string, body?: string) => admin.transaction().execute((tx) => saveIn(tx, id, body));
/** Works the links out again: the names it links to now, each with the document it finds. */
export const catchUpIn = async (tx: DbTransaction, id: string, links: { key: string; to: string | null }[] = []) => {
  await sql`delete from kb_links where tenant_id = ${tenantId} and from_doc_id = ${id}`.execute(tx);
  for (const [ord, { key, to }] of links.entries()) await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, to_doc_id)
    values (${tenantId}, ${id}, ${ord}, ${'[[' + key + ']]'}, ${key}, ${key}, ${to})`.execute(tx);
  await sql`update kb_docs set links_rev = rev where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
};
export const catchUp = (id: string, links?: { key: string; to: string | null }[]) => asWriter((tx) => catchUpIn(tx, id, links));

/** The rows of a document whose links or index failed, for tests that are not about the counting. */
export const alreadyFailed = (id: string, times = 3, kind: Kind = 'link') => sql`insert into kb_link_attempts
    (tenant_id, doc_id, kind, rev, failures, error_code, next_try_at)
  select tenant_id, id, ${kind}, rev, ${times}::int, 'timeout', case when ${times}::int < 3 then now() end from kb_docs
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
/** A document that failed three times and names `linkedNames` in its text. */
export async function givenUp(place: Folder, linkedNames: readonly string[], options: { level?: 'public' | 'internal' } = {}) {
  const id = await doc(place, { ...options, body: ['FAKE text', ...linkedNames.map((name) => '[[' + name + ']]')].join(' ') });
  await alreadyFailed(id);
  return id;
}

/** The rename as the API writes it: the version, then the document. The path stays in its folder. */
export const writeRename = async (tx: DbTransaction, who: Who, id: string, name: string, origin: 'rename' | 'move' | 'edit' = 'rename') => {
  await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at, operation_id)
    select tenant_id, id, rev + 1, split_part(path, '/', 1) || ${'/' + name + '.md'}, title, body, ${origin}, ${people[who].id}, now(),
      ${origin === 'edit' ? null : 'kbo_' + hex(24)} from kb_docs where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
  await sql`update kb_docs set path = split_part(path, '/', 1) || ${'/' + name + '.md'}, rev = rev + 1, updated_at = now()
    where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
};
export const passOver = (tx: DbTransaction, id: string) => sql`select br_kb_link_passed_over(${id})`.execute(tx);
export const renameIn = async (tx: DbTransaction, who: Who, id: string, name: string) => {
  await writeRename(tx, who, id, name);
  await passOver(tx, id);
};
export const rename = (who: Who, id: string, name: string) => as(who)((tx) => renameIn(tx, who, id, name));

export const settle = (id: string, open: Open = runner.open) => open((tx) => sql`select br_kb_link_settle(${id})`.execute(tx));
export const archive = (id: string, archived: boolean) => sql`update kb_docs set archived = ${archived}
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
export const trash = (who: Who, id: string, trashed: boolean) => as(who)((tx) => sql`update kb_docs
  set trashed_at = ${trashed ? sql`now()` : null}, trashed_by = ${trashed ? people[who].id : null}
  where tenant_id = ${tenantId} and id = ${id}`.execute(tx));
export const share = (id: string, who: Who) => sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
  values (${tenantId}, ${id}, 'user', ${people[who].id})`.execute(admin);
/** They leave, and the time their personal folder is kept is over. */
export async function leaveLongAgo(who: Who) {
  await admin.transaction().execute(async (tx) => {
    await sql`delete from member_tiers where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(tx);
    await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people[who].id}`.execute(tx);
    await sql`insert into member_departures (tenant_id, user_id, left_at) values (${tenantId}, ${people[who].id},
      now() - interval '45 days')`.execute(tx);
  });
}
/** Empties the personal folder of somebody who left as the daily work does; returns the documents that went. */
export const purge = ({ space }: Folder) => asSystem(async (tx) => {
  const due = (await sql<{ space_id: string; doc_count: number }>`select space_id, doc_count::int
    from br_kb_due_personal_spaces()`.execute(tx)).rows.find((row) => row.space_id === space);
  if (!due) throw new Error('fixture: this folder is not due');
  await audit.record(tx, { tenantId, actorId: null, action: 'kb.personal_space_purged', metadata: due });
  return (await sql<{ doc_id: string }>`select doc_id from br_kb_purge_personal_space(${due.space_id})`.execute(tx)).rows
    .map((row) => row.doc_id);
});

// ---- What is there, and what a person is told ----------------------------------------------------------------------
/** The rows themselves, whoever may read them. */
export const attempts = async (docs: readonly string[]) => (await sql<{ doc_id: string; kind: Kind; rev: number; failures: number;
  mark: string | null }>`select doc_id, kind, rev, failures, mark from kb_link_attempts
  where tenant_id = ${tenantId} and doc_id = any(${[...docs]}::text[])
  order by array_position(${[...docs]}::text[], doc_id), kind`.execute(admin)).rows;
export const repairs = async (source: string) => (await sql<{ doc_id: string; target_id: string; target_rev_before: number | null;
  target_rev_after: number; status: string }>`select doc_id, target_id, target_rev_before, target_rev_after, status from kb_link_repairs
  where tenant_id = ${tenantId} and source_id = ${source} order by target_rev_after, doc_id, target_id`.execute(admin)).rows;
export const bodyOf = async (id: string) => (await sql<{ body: string }>`select body from kb_docs
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0].body;

/** The documents whose rows this person reads in the two tables. */
export const rowsFor = async (open: Open, source: string) => open(async (tx) => ({
  attempts: (await sql<{ doc_id: string }>`select a.doc_id from kb_link_attempts a join kb_docs d on d.tenant_id = a.tenant_id
    and d.id = a.doc_id where d.source_id = ${source} order by a.doc_id`.execute(tx)).rows.map((row) => row.doc_id),
  repairs: (await sql<{ doc_id: string }>`select doc_id from kb_link_repairs where source_id = ${source} order by doc_id`.execute(tx))
    .rows.map((row) => row.doc_id),
}));
export const details = async (who: Who, source: string) => (await as(who)((tx) => sql<{ doc: string; kind: Kind; status: string;
  target: string | null; archived: boolean; can_retry: boolean }>`select doc, kind, status, target, archived, can_retry
  from br_kb_link_details(${source})`.execute(tx))).rows;
/** The whole answer, in its order, with the version and the time that go back with a confirmation. */
export const seen = async (who: Who, source: string) => (await as(who)((tx) => sql<{ doc: string; kind: Kind; status: string;
  target: string | null; archived: boolean; can_retry: boolean; rev: number; seen_at: Date | null }>`
  select * from br_kb_link_details(${source})`.execute(tx))).rows;
interface Look { rev: number; seen_at: Date }
/** What this person has before them about one document. */
export async function look(who: Who, source: string, id: string): Promise<Look> {
  const row = (await seen(who, source)).find((one) => one.doc === id);
  if (!row?.seen_at) throw new Error('fixture: no repair of this document is shown to them');
  return { rev: row.rev, seen_at: row.seen_at };
}
export const confirm = async (who: Who, id: string, { rev, seen_at }: Look) => (await as(who)((tx) =>
  sql<{ answer: string; closed: number }>`select * from br_kb_link_confirm(${id}, ${rev}, ${seen_at})`.execute(tx))).rows;
export const counts = async (who: Who, source: string) => (await as(who)((tx) => sql<{ kind: Kind; documents: number; elsewhere: number }>`
  select kind, documents::int, elsewhere::int from br_kb_link_counts(${source})`.execute(tx))).rows;
export const outdated = async (who: Who, source: string) => (await as(who)((tx) =>
  sql<{ answer: boolean }>`select br_kb_links_outdated(${source}) as answer`.execute(tx))).rows[0].answer;
export const retry = async (who: Who, id: string) => (await as(who)((tx) => sql<{ action: string; target: string | null;
  rev_before: number | null; rev_after: number | null }>`select * from br_kb_link_retry(${id})`.execute(tx))).rows;
export const retryIndex = async (who: Who, id: string) => (await as(who)((tx) =>
  sql<{ answer: boolean }>`select br_kb_index_retry(${id}) as answer`.execute(tx))).rows[0].answer;
export const rebuild = { action: 'rebuild', target: null, rev_before: null, rev_after: null };
export const byHand = { action: 'manual', target: null, rev_before: null, rev_after: null };

export const denied = { code: '42501' };
export const notTheRunner = { code: '55000' };

/** Sends `request` while a transaction of `open` that did `first` is not over, sees whether it waits for that transaction,
 *  then lets it commit. */
export async function during<T>(open: Open, first: (tx: DbTransaction) => Promise<unknown>, request: () => Promise<T>) {
  const sent = await open(async (tx) => {
    await first(tx);
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid;
    const answer = request();
    // The answer is looked at after the commit; until then a refusal is not an unhandled one.
    answer.catch(() => undefined);
    let waited = false;
    for (let i = 0; i < 250 && !waited; i++) {
      waited = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length > 0;
      if (!waited) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { answer, waited };
  });
  return { answer: await sent.answer, waited: sent.waited };
}
