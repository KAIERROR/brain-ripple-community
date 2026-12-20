import { kbSpaceList } from '@brain-ripple/contracts/kb';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { memoryAuthz } from '../src/authz.ts';
import type { Authz, MemoryAuthz } from '../src/authz.ts';
import type { Database } from '../src/db.ts';

/** FAKE: what keys the hashes of source emails in tests. */
export const fakeSourceEmailKey = 'fake-source-email-key-'.padEnd(64, 'x');

/** For folders that a test only needs as already set up. They are inserted waiting, like every folder, and opened here the
 *  way the database asks for: a preview applied in the same transaction. The preview is gone again afterwards. */
export async function openSpaces(admin: Kysely<Database>, tenantId: string, spaceIds: readonly string[]) {
  const open = async (tx: Kysely<Database>) => {
    const before = (await sql<{ id: string | null }>`select current_setting('app.user_id', true) as id`.execute(tx)).rows[0].id;
    await sql`select set_config('app.user_id', 'usr_fixture', true)`.execute(tx);
    await sql`insert into kb_import_previews (tenant_id, id, source_id, created_by, version, folders, required_items, status,
        decided_at, decided_xid)
      select tenant_id, 'kip_' || md5(random()::text || source_id), source_id, 'usr_fixture', repeat('0', 64),
        jsonb_agg(jsonb_build_object('folder', folder)), '{}', 'applied', now(), pg_current_xact_id()
      from kb_spaces where tenant_id = ${tenantId} and id = any(${[...spaceIds]}::text[]) group by tenant_id, source_id`.execute(tx);
    const opened = await sql`update kb_spaces set awaiting_setup = false
      where tenant_id = ${tenantId} and id = any(${[...spaceIds]}::text[]) and awaiting_setup`.execute(tx);
    if (Number(opened.numAffectedRows) !== spaceIds.length) throw new Error('fixture: every folder has to be there and waiting');
    await sql`delete from kb_import_previews where tenant_id = ${tenantId} and created_by = 'usr_fixture'`.execute(tx);
    await sql`select set_config('app.user_id', ${before ?? ''}, true)`.execute(tx);
  };
  if (admin.isTransaction) await open(admin);
  else await admin.transaction().execute(open);
}

interface Answer { status: number; json: unknown }
type Send<A> = (path: string, body: object, method: 'POST' | 'PUT') => Promise<A>;
/** The body of a folder's PUT: its folder and the setting, written out or spread in. */
interface SpaceInput { folder: string; [field: string]: unknown }

/** A folder's first setting over the API: preview it, confirm every item the server lists, apply. Answers like the PUT of
 *  a folder that is set up already: the saved setting, or the first answer that is not a yes. `input` is the PUT's body. */
export async function setUpFolder<A extends Answer>(send: Send<A>, sourceId: string, input: SpaceInput): Promise<A> {
  const { folder } = input;
  // Applying a preview always expects a waiting folder, so there is nothing to say about it.
  const setting = Object.fromEntries(Object.entries(input).filter(([name]) => name !== 'folder' && name !== 'expect_awaiting'));
  const path = '/kb/sources/' + sourceId + '/import-previews';
  // A preview is refused while a permission change is still on its way to the permission service.
  const until = Date.now() + 15_000;
  let made = await send(path, { folders: [{ folder, setting }] }, 'POST');
  while (made.status === 503 && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    made = await send(path, { folders: [{ folder, setting }] }, 'POST');
  }
  if (made.status !== 201) return made;
  const preview = made.json as { preview_id: string; preview_version: string; folders: { items: { item_id: string }[] }[] };
  const applied = await send(path + '/' + preview.preview_id + '/apply', { preview_version: preview.preview_version,
    confirmed: preview.folders.flatMap(({ items }) => items.map((item) => item.item_id)) }, 'POST');
  return applied.status === 200 ? { ...applied, json: kbSpaceList.parse(applied.json).items[0] } : applied;
}

/** Saves a setting the way the page does: the first one of a folder goes through a preview, every later one is a PUT. */
export async function saveSpace<A extends Answer>(send: Send<A>, sourceId: string, input: SpaceInput): Promise<A> {
  const saved = await send('/kb/sources/' + sourceId + '/spaces', input, 'PUT');
  const code = (saved.json as { error?: { code?: string } } | null)?.error?.code;
  return saved.status === 409 && code === 'PREVIEW_REQUIRED' ? setUpFolder(send, sourceId, input) : saved;
}

/** FAKE: the memory permission service with an answer about folders that are not set up yet, by its own rules. For running
 *  without OpenFGA only; what a preview says is tested against OpenFGA. */
export function previewingMemoryAuthz(): MemoryAuthz {
  const authz = memoryAuthz();
  let asked = 0;
  const previewKbReaders: Authz['previewKbReaders'] = async (tenantId, userIds, space, docs) => {
    const id = 'preview_' + String(asked++);
    const fence = () => authz.syncFence(tenantId, 'kb_doc', id);
    await authz.syncKbSpace(tenantId, id, space, await authz.syncFence(tenantId, 'kb_space', id));
    const readers: string[][] = [];
    for (const doc of docs) {
      await authz.syncKbDoc(tenantId, id, { ...doc, space_id: id }, await fence());
      const found: string[] = [];
      for (const userId of userIds) if (await authz.canReadKbDoc(tenantId, userId, id)) found.push(userId);
      readers.push(found.sort());
    }
    await authz.syncKbDoc(tenantId, id, null, await fence());
    return readers;
  };
  return Object.assign(authz, { previewKbReaders });
}
