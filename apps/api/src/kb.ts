import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import type { KbChange, KbImportSetting, KbMoveMoreReaders, KbRevisionSummary, KbSource } from '@brain-ripple/contracts/kb';
import { isAiExcluded, kbMaxFileBytes, kbSourceRecord, kbUtf8Bytes } from '@brain-ripple/contracts/kb';
import { dataLevelRank, tierDataCeiling, type DataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import { errorCode } from './attachment-retention.ts';
import { uploadLimitOf } from './attachment-limits.ts';
import { ApiError } from './http.ts';
import { type ImportedDoc, shareNames, sharesOf, type StoredDoc, storedDocs, writeImported } from './kb-import.ts';
import { fileKey, insertLinks, linkRow, linksFrom, linkTargets, retargetLinks } from './kb-links.ts';
import { markdownLinkSpans, markdownLinkTargets, wikiLinkSpans, wikiLinks } from './kb-parse.ts';
import type { KbSpace as PortKbSpace } from './authz.ts';
import type { AuthzSync } from './authz-sync.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { withSession } from './db.ts';
import { excludePatterns, withoutExcludedDocs } from './ai-exclude.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import { type FolderMember, folderOwner } from './kb-folder-owner.ts';
import { isWorkspaceAdmin, lockMembership } from './members.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import { takeTurn, turnDue } from './turns.ts';

/** Space settings row (kb_spaces): kind, binding and the optional classification floor. */
export interface KbSpaceSetting {
  kind: 'tenant' | 'channel' | 'personal' | 'unit';
  channel_id: string | null;
  owner_id: string | null;
  unit_id?: string | null;
  classification: DataLevel | null;
  max_level?: DataLevel | null;
}

/** The setting a request asks for, with the fields of the other kinds empty. */
export function spaceSettingOf(input: KbImportSetting): KbSpaceSetting {
  const base = input.kind === 'channel' ? { kind: input.kind, channel_id: input.channel_id, owner_id: null }
    : input.kind === 'personal' ? { kind: input.kind, channel_id: null, owner_id: input.owner_id }
    : input.kind === 'unit' ? { kind: input.kind, channel_id: null, owner_id: null, unit_id: input.unit_id }
    : { kind: input.kind, channel_id: null, owner_id: null };
  return { ...base, classification: input.classification ?? null, max_level: input.max_level };
}

/** A knowledge space is bound to a project, never to a department. */
export async function requireProject(tx: DbTransaction, session: DbSession, unitId: string) {
  const kind = (await sql<{ kind: string }>`select kind from org_units
    where tenant_id = ${session.tenantId} and id = ${unitId}`.execute(tx)).rows.at(0)?.kind;
  if (!kind) throw new ApiError('NOT_FOUND');
  if (kind !== 'project') throw new ApiError('UNIT_NOT_PROJECT');
}

// requireChannelInUse relies on a public channel never being archived: it does not lock one that the caller is not in. Two
// triggers of migration 081 keep it so, not a constraint: only a unit's channel is archived, and a unit's channel is private.
// This lock and those triggers belong together: when other channels can be archived, this lock has to cover them.
/** The channel a folder is set into, asked in the transaction that saves the setting, in the API's own role: one in use,
 *  and a private one has the caller among its members now. Having made it is not enough. Any other answers like one that
 *  does not exist. The row is locked first, so an archive waits for the commit. A row the caller may not change is not
 *  locked: then it is a public channel they are not in, which is never archived, or one this refuses anyway. */
export async function requireChannelInUse(tx: DbTransaction, session: DbSession, channelId: string) {
  await sql`select 1 from channels where tenant_id = ${session.tenantId} and id = ${channelId} for share`.execute(tx);
  const usable = await sql`select 1 from channels c where c.tenant_id = ${session.tenantId} and c.id = ${channelId}
    and not c.archived
    and (c.visibility = 'public' or exists (select from channel_members m where m.tenant_id = c.tenant_id
      and m.channel_id = c.id and m.user_id = ${session.userId}))`.execute(tx);
  if (usable.rows.length === 0) throw new ApiError('NOT_FOUND');
}

class CeilingBelowDocs extends Error {}
/** A folder that would become someone's personal space holds more than their tier may read. */
class AboveNewOwner extends Error {}
class ExcludedOriginal extends Error {}

class AlreadySetUp extends Error {}
class PreviewRequired extends Error {}
class MissingFolder extends Error {}

/** What a save did: first_setup = the folder waited for this. looks_personal is told only then. aboveOwner = the admin
 *  handed someone's notes to them although they hold more than that person's tier may read. */
export interface SavedSpace {
  spaceId: string; maxLevel: DataLevel | null; docIds: string[]; firstSetup: boolean; looksPersonal: boolean;
  /** Documents above the ceiling that nobody can read now. */
  heldCount: number;
  aboveOwner: boolean;
  /** The folder is frozen: its owner left, or is a member again and the folder is not unfrozen yet. */
  ownerLeft: boolean;
  /** The workspace admin raised the lowest level of a frozen folder; ownerBack: its owner is a member again. */
  raisedFrozenFloor: { ownerBack: boolean } | null;
}

/** What the permission service has to be told after these saves: every folder, and every document that is in one. */
const savedObjects = (saved: readonly SavedSpace[]) => saved.flatMap((space) => [
  { type: 'kb_space' as const, id: space.spaceId }, ...space.docIds.map((docId) => ({ type: 'kb_doc' as const, id: docId }))]);

/** confirmAboveOwner: the workspace admin hands over a folder of someone's notes that holds more than their tier may read. */
export interface FolderSetting { folder: string; setting: KbSpaceSetting; confirmAboveOwner?: boolean }

/** Folders to save together. fromPreview: the import preview applied in this transaction, which a folder that waits for
 *  its first setting needs. `record` runs once for every saved folder, in the API's own role. */
export interface FolderBatch {
  folders: readonly FolderSetting[]; expectAwaiting: boolean; fromPreview: string | null;
  record: (tx: DbTransaction, saved: SavedSpace, folder: FolderSetting) => Promise<void>;
}
export type SaveRefusal = 'level_above_space' | 'above_owner_level' | 'already_set_up' | 'preview_required';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;
/** Writes the audit record of a change, in the change's own transaction: if it fails, the change is undone with it. */
type RecordChange<T> = (tx: DbTransaction, change: T) => Promise<void>;

/** Another document has this path. Only the unique rule on a source's paths says so, not any unique rule. */
const isPathTaken = (error: unknown) => error instanceof Error && 'code' in error && error.code === '23505'
  && 'constraint' in error && error.constraint === 'kb_docs_tenant_id_source_id_path_key';

const maxData = (a: DataLevel, b: DataLevel): DataLevel => dataLevelRank[a] >= dataLevelRank[b] ? a : b;
const levelNames: Readonly<Record<string, DataLevel>> = {
  public: 'public', internal: 'internal', confidential: 'confidential', secret: 'secret',
  公開: 'public', 內部: 'internal', 機密: 'confidential', 極機密: 'secret',
};

const id = (prefix: string) => prefix + randomUUID().replaceAll('-', '');
const spaceId = () => 'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24);
const folderId = () => 'kbf_' + randomUUID().replaceAll('-', '').slice(0, 24);
const folderPrefixes = (path: string) => {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
};

// ---- Transactions ---------------------------------------------------------------------------
// Session-scoped kb work: switches to the knowledge role, keeps the signed-in user for RLS.
export function withKb<T>(db: Db, session: DbSession, operation: (tx: DbTransaction) => Promise<T>) {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${session.tenantId}, true), set_config('app.user_id', ${session.userId}, true)`.execute(tx);
    await sql`set local role brain_ripple_knowledge`.execute(tx);
    return operation(tx);
  });
}

// Sync writer: no user, app.kb_sync = 'on'. The kb_write RLS policies allow exactly this shape.
export function withKbSync<T>(db: Db, tenantId: string, operation: (tx: DbTransaction) => Promise<T>) {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.kb_sync', 'on', true)`.execute(tx);
    await sql`set local role brain_ripple_knowledge`.execute(tx);
    return operation(tx);
  });
}

/** A part of a knowledge transaction in the API's own role (members, permissions, audit, notices); whose it is stays. */
export async function asApp<T>(tx: DbTransaction, operation: () => Promise<T>) {
  await sql`set local role none`.execute(tx);
  const result = await operation();
  await sql`set local role brain_ripple_knowledge`.execute(tx);
  return result;
}

/** A part of the sync writer's transaction in the API's own role, as the person whose sync it is: its audit rows are theirs. */
async function asPerson<T>(tx: DbTransaction, userId: string, operation: () => Promise<T>) {
  await sql`select set_config('app.user_id', ${userId}, true), set_config('app.kb_sync', '', true)`.execute(tx);
  const result = await asApp(tx, operation);
  await sql`select set_config('app.user_id', '', true), set_config('app.kb_sync', 'on', true)`.execute(tx);
  return result;
}

/** The other way round: a part of withSession's transaction in the knowledge role; whose it is stays. */
async function asKnowledge<T>(tx: DbTransaction, operation: () => Promise<T>) {
  await sql`set local role brain_ripple_knowledge`.execute(tx);
  const result = await operation();
  await sql`set local role none`.execute(tx);
  return result;
}

/** A part of withKb's transaction as the sync writer, for what follows from a person's setting in rows that only the
 *  writer may change. The setting itself is written as the person. */
async function asKbWriter<T>(tx: DbTransaction, userId: string, operation: () => Promise<T>) {
  await sql`select set_config('app.user_id', '', true), set_config('app.kb_sync', 'on', true)`.execute(tx);
  const result = await operation();
  await sql`select set_config('app.user_id', ${userId}, true), set_config('app.kb_sync', '', true)`.execute(tx);
  return result;
}

/** For a transaction of the system that deletes documents for good, before it locks anything else: links that are being worked
 *  out in these sources must not come to point at a document that goes meanwhile. */
export const lockSources = (tx: DbTransaction, tenantId: string) => asKnowledge(tx, () => asKbWriter(tx, '', () =>
  sql`select from kb_sources where tenant_id = ${tenantId} order by id for no key update`.execute(tx)));

/** Whether this transaction is the one in which the caller applied the preview, and the folder is one of the preview's. */
const appliedHere = async (tx: DbTransaction, session: DbSession, sourceId: string, folder: string, previewId: string | null) =>
  previewId !== null && (await sql`select 1 from kb_import_previews p
    where p.tenant_id = ${session.tenantId} and p.id = ${previewId} and p.source_id = ${sourceId}
      and p.created_by = ${session.userId} and p.status = 'applied' and p.decided_xid = pg_current_xact_id()
      and exists (select from jsonb_array_elements(p.folders) f where f.value->>'folder' = ${folder})`.execute(tx)).rows.length > 0;

const membersForFolders = async (tx: DbTransaction, tenantId: string) => (await sql<FolderMember>`
  select u.id, u.name, u.email from "member" m join "user" u on u.id = m."userId"
  where m."organizationId" = ${tenantId}`.execute(tx)).rows;

// ---- Markdown parsing (pure; unit tested) ----------------------------------------------------
export interface KbHeading { depth: number; text: string; anchor: string }
export interface KbLink { raw: string; target: string; anchor: string | null }
export interface ParsedDoc {
  title: string;
  body: string;
  declared: DataLevel;
  archived: boolean;
  share: string[];
  headings: KbHeading[];
  links: KbLink[];
}

/** Very small YAML subset: `key: value`, `- item` lists and inline `[a, b]`. Enough for vault frontmatter. */
export function parseFrontmatter(raw: string): Record<string, string | string[]> {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const fields: Record<string, string | string[]> = {};
  let list: string[] | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '---' || line.trim() === '...') break;
    const item = /^-\s?(.*)$/.exec(line.trim());
    if (item && list) {
      list.push(item[1].trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }
    const keyPart = /^[A-Za-z_][\w-]*:/.exec(line);
    if (!keyPart) continue;
    const key = keyPart[0].slice(0, -1);
    const rest = line.slice(keyPart[0].length).trimStart();
    if (/[\r\n\u2028\u2029]/.test(rest)) continue;
    list = null;
    if (rest === '') {
      list = [];
      fields[key] = list;
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      fields[key] = rest.slice(1, -1).split(',').map((value) => value.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else {
      fields[key] = rest.trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return fields;
}

// GitHub-style heading anchors: lower-case, drop punctuation, spaces become hyphens. CJK letters survive.
export function anchorOf(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
}

export function parseHeading(line: string): { depth: number; text: string } | null {
  const marks = /^#{1,6}\s/.exec(line);
  if (!marks) return null;
  const depth = marks[0].length - 1;
  const text = line.slice(depth).trim();
  if (!text || /[\n\r\u2028\u2029]/.test(text)) return null;
  // Drop a closing run of #, then the spaces before it; the text keeps at least its first character.
  let end = text.length;
  while (end > 1 && text[end - 1] === '#') end -= 1;
  while (end > 1 && /\s/.test(text[end - 1] ?? '')) end -= 1;
  return { depth, text: text.slice(0, end) };
}

function decodeOrKeep(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** parseDoc looks level names up here; a name that is not in it counts as confidential. */
const levelByName: ReadonlyMap<string, DataLevel> = new Map(Object.entries(levelNames));

export function parseDoc(path: string, raw: string): ParsedDoc {
  const fields = parseFrontmatter(raw);
  const lines = raw.split(/\r?\n/);
  let body = raw;
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
    body = close > 0 ? lines.slice(close + 1).join('\n') : '';
  }
  body = body.replace(/^\r?\n/, '');
  const declared = levelByName.get(String(fields.classification).trim()) ?? 'confidential';
  const share = (Array.isArray(fields.share) ? fields.share : fields.share ? [fields.share] : [])
    .map((entry) => entry.trim()).filter(Boolean);
  const headings: KbHeading[] = [];
  const links: KbLink[] = [];
  let title = typeof fields.title === 'string' && fields.title.trim() ? fields.title.trim() : '';
  for (const line of body.split(/\r?\n/)) {
    const heading = parseHeading(line);
    if (heading) {
      headings.push({ ...heading, anchor: anchorOf(heading.text) });
      if (!title && heading.depth === 1) title = heading.text;
    }
  }
  for (const match of wikiLinks(body)) {
    links.push({ raw: match.target.trim() + (match.anchor ? '#' + match.anchor.trim() : ''), target: match.target.trim(), anchor: match.anchor?.trim() ?? null });
  }
  for (const target of markdownLinkTargets(body)) {
    if (/^([a-z]+:|#|\/\/)/i.test(target)) continue;
    const [pathPart, anchorPart] = target.split('#');
    links.push({ raw: target, target: decodeOrKeep(pathPart), anchor: anchorPart ? decodeOrKeep(anchorPart) : null });
  }
  return {
    title: title || fileKey(path), body, declared, archived: String(fields.archived).trim() === 'true',
    share, headings, links,
  };
}

/** What parseDoc made of a change of an import. Kept by the change itself, so a change read again is parsed again. */
const parsedAhead = new WeakMap<KbChange, ParsedDoc>();

/** Parses the files that are not parsed yet. Other requests get a turn in between: an import is every file there is. */
async function parseAhead(changes: readonly KbChange[]) {
  for (const change of changes) {
    if (change.op === 'delete' || parsedAhead.has(change)) continue;
    parsedAhead.set(change, parseDoc(change.path, change.content));
    if (turnDue()) await takeTurn();
  }
}

/** A Markdown link target's file name, escaped where a link target would end or change meaning. */
const markdownName = (name: string) => name.replace(/[%\s()<>#]/g, (char) => encodeURIComponent(char));

export function rewriteLinksTo(body: string, oldPath: string, newPath: string, maxBytes: number):
  { body: string; count: number } | { body: null; count: 0 } {
  const oldKey = fileKey(oldPath);
  const newName = newPath.slice(newPath.lastIndexOf('/') + 1);
  const newMarkdownName = markdownName(newName);
  const edits: { start: number; end: number; text: string }[] = [];
  for (const link of wikiLinkSpans(body)) {
    const written = body.slice(link.start, link.end);
    const target = written.trim();
    if (fileKey(target) !== oldKey) continue;
    const withMd = /\.md$/i.test(target);
    // A folder stays as it was written, as in a Markdown link below: links resolve by the file name alone.
    const next = target.slice(0, target.lastIndexOf('/') + 1) + newName.replace(/\.md$/i, '') + (withMd ? '.md' : '');
    const lead = written.length - written.trimStart().length;
    edits.push({ start: link.start + lead, end: link.start + lead + target.length, text: next });
  }
  for (const link of markdownLinkSpans(body)) {
    if (/^([a-z]+:|#|\/\/)/i.test(link.target)) continue;
    const pathPart = link.target.split('#')[0];
    if (fileKey(decodeOrKeep(pathPart)) !== oldKey) continue;
    const nameStart = link.start + pathPart.lastIndexOf('/') + 1;
    edits.push({ start: nameStart, end: link.start + pathPart.length, text: newMarkdownName });
  }
  edits.sort((a, b) => a.start - b.start);
  // Front to back. Where a wiki link and a Markdown link overlap in the text, the one that starts first is rewritten.
  const changes: typeof edits = [];
  let from = 0;
  for (const edit of edits) {
    if (edit.start < from || body.slice(edit.start, edit.end) === edit.text) continue;
    changes.push(edit);
    from = edit.end;
  }
  if (changes.length === 0) return { body, count: 0 };
  // Many edits write the same text: each text is measured once.
  const sizes = new Map<string, number>();
  let bytes = kbUtf8Bytes(body);
  for (const { start, end, text } of changes) {
    let size = sizes.get(text);
    if (size === undefined) sizes.set(text, size = kbUtf8Bytes(text));
    bytes += size - kbUtf8Bytes(body.slice(start, end));
  }
  if (bytes > maxBytes) return { body: null, count: 0 };
  const pieces: string[] = [];
  from = 0;
  for (const { start, end, text } of changes) {
    pieces.push(body.slice(from, start), text);
    from = end;
  }
  pieces.push(body.slice(from));
  return { body: pieces.join(''), count: changes.length };
}

const unlinkable = /[[\]|#]/;
const splitPath = (path: string) => ({ dir: path.slice(0, path.lastIndexOf('/') + 1), name: path.slice(path.lastIndexOf('/') + 1) });
/** The new name goes into links, so it must fit one; so must a new folder, though links keep the folder they have. */
function linkableName(from: string, to: string) {
  const [next, was] = [splitPath(to), splitPath(from)];
  return !unlinkable.test(next.name) && (next.dir === was.dir || !unlinkable.test(next.dir));
}
/** A document's text under a new path: the title follows the text or the name, unless the frontmatter set it. */
function renamedText(row: { path: string; title: string; body: string }, path: string, body: string) {
  const text = parseDoc(path, '---\n---\n' + body);
  const fromText = parseDoc(row.path, '---\n---\n' + row.body).title === row.title;
  return { ...text, title: fromText ? text.title : row.title };
}
/** A readable document that links to the one being renamed or moved, and whether the caller may edit it. */
interface KbLinker { id: string; path: string; can_edit: boolean }
export interface KbLockedDoc { id: string; space_id: string; path: string; rev: number; title: string; body: string }
type KbNotUpdated = { doc_id: string; path: string }[];

// ---- Rows -------------------------------------------------------------------------------------
export interface KbRow {
  id: string; source_id: string; path: string; title: string; body: string; data_level: DataLevel;
  archived: boolean; headings: KbHeading[]; commit: string; updated_at: Date; space_id: string; space_folder: string;
  awaiting_setup?: boolean;
}

/**
 * Who reads. The exclusion list keeps files from the AI only: a person keeps every right they have on a document,
 * and sees that the AI does not read it. Every caller names its reader; there is no default.
 */
export type KbReader = 'person' | 'ai';

/** `patterns` marks, for a person, a document the AI does not read. */
function docSummary(row: KbRow, patterns: readonly string[] = []) {
  return {
    id: row.id, source_id: row.source_id, space: row.space_folder, path: row.path, title: row.title,
    data_level: row.data_level, archived: row.archived, commit: row.commit, updated_at: row.updated_at.toISOString(),
    ...(row.awaiting_setup !== undefined && { awaiting_setup: row.awaiting_setup }),
    ...(isAiExcluded(row.path, patterns) && { ai_excluded: true }),
  };
}

function webUrl(repo: string, branch: string) {
  return `https://github.com/${repo}/blob/${branch}`;
}
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

const docColumns = (alias: string) => sql`${sql.raw(alias)}.id, ${sql.raw(alias)}.source_id, ${sql.raw(alias)}.path,
  ${sql.raw(alias)}.title, ${sql.raw(alias)}.body, ${sql.raw(alias)}.data_level, ${sql.raw(alias)}.archived,
  ${sql.raw(alias)}.headings, ${sql.raw(alias)}.commit, ${sql.raw(alias)}.updated_at, ${sql.raw(alias)}.space_id`;

interface RevisionRow {
  rev: number; origin: KbRevisionSummary['origin']; title: string; author_id: string | null;
  author_name: string | null; authored_at: Date; commit: string | null;
}
const revisionColumns = sql`rev, origin, title, author_id, author_name, authored_at, commit`;
function revisionSummary(row: RevisionRow) {
  return { rev: row.rev, origin: row.origin, title: row.title, author_id: row.author_id, author_name: row.author_name,
    authored_at: row.authored_at.toISOString(), commit: row.commit };
}

/**
 * Works out the links of one document from its text, in a transaction of the sync writer. The source is locked before the
 * document, as in everything that writes the lists of 193, so no rename in it comes in between.
 */
export async function rebuildLinks(tx: DbTransaction, tenantId: string, docId: string) {
  const { source } = (await sql<{ source: string | null }>`select br_kb_link_lock(${docId}) as source`.execute(tx)).rows[0];
  if (source === null) return;
  const doc = (await sql<{ path: string; body: string; rev: number; links_rev: number }>`select path, body, rev, links_rev
    from kb_docs where tenant_id = ${tenantId} and id = ${docId} for update`.execute(tx)).rows.at(0);
  // Another reader or the save itself rebuilt them in the meantime.
  if (!doc || doc.links_rev >= doc.rev) return;
  const { links } = parseDoc(doc.path, '---\n---\n' + doc.body);
  await sql`delete from kb_links where tenant_id = ${tenantId} and from_doc_id = ${docId}`.execute(tx);
  const docs = (await sql<{ id: string; path: string }>`select id, path from kb_docs
    where tenant_id = ${tenantId} and source_id = ${source}`.execute(tx)).rows;
  await insertLinks(tx, tenantId, linksFrom(docId, links, await linkTargets(docs)));
  await sql`update kb_docs set links_rev = ${doc.rev} where tenant_id = ${tenantId} and id = ${docId}`.execute(tx);
}

// ---- Service -----------------------------------------------------------------------------------
export const kbRetryMinutes = { network: 5, other: 15 } as const;

export interface KbShareResult {
  copy_id: string; rev: number; created: boolean; changed: boolean; space_id: string; data_level: DataLevel;
}
export interface KbShareConflict { status: 'conflict'; revision: number; modified_at: Date }
export interface KbUnresolvedShares { doc_id: string; path: string; names: string[]; owner_id: string | null; new: boolean }

/**
 * A new path that takes a file out of the 「AI 不讀」 list lets the AI read it: that opens access, so it waits while the
 * caller's Computer Use may run. Staying in the list, or going into it, does not wait. Call it under the row lock.
 */
async function refuseLeavingAiExcludeWhileComputerUse(tx: DbTransaction, session: DbSession, from: string, to: string) {
  const patterns = await excludePatterns(tx, session.tenantId);
  if (isAiExcluded(from, patterns) && !isAiExcluded(to, patterns)) await refuseWhileComputerUse(tx, session);
}

/** How long the last request of a sync or an import goes on pushing its documents to OpenFGA. */
const syncPushMs = 5000;

export class KbService {
  readonly db: Db;
  readonly sync: AuthzSync;
  readonly log: Log;
  private timer: NodeJS.Timeout | undefined;
  onUnresolvedShares: ((tenantId: string, items: readonly KbUnresolvedShares[]) => Promise<void>) | undefined;
  onSynced: ((tenantId: string, sourceId: string) => Promise<void>) | undefined;
  /** Writes the audit rows of the documents a transaction has just held, inside that transaction. */
  onHeld: ((tx: DbTransaction, tenantId: string, actorId: string) => Promise<void>) | undefined;
  levelSuggester: ((session: DbSession, input: { title: string; text: string }) => Promise<DataLevel | null>) | undefined;

  constructor(db: Db, sync: AuthzSync, log: Log = (message) => { console.warn(message); }) {
    this.db = db;
    this.sync = sync;
    this.log = log;
  }

  /**
   * Document ids OpenFGA (fail closed) allows; row reads re-check the identical RLS rule. For the AI, minus the files
   * it must never read.
   */
  async readableIds(session: DbSession, reader: KbReader): Promise<Set<string>> {
    const allowed = await this.sync.authz.listReadableKbDocs(session.tenantId, session.userId);
    if (allowed.length === 0) return new Set();
    const patterns = reader === 'ai' ? await this.patterns(session) : [];
    const ids = new Set(await withKb(this.db, session, async (tx) => {
      const kept = reader === 'ai' ? await withoutExcludedDocs(tx, session.tenantId, allowed, patterns) : allowed;
      if (kept.length === 0) return [];
      return (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${session.tenantId}
        and id = any(${kept}::text[]) and trashed_at is null`.execute(tx)).rows.map((row) => row.id);
    }));
    return ids;
  }

  private async patterns(session: DbSession) {
    return withSession(this.db, session, (tx) => excludePatterns(tx, session.tenantId));
  }

  /** What marks a document 「AI 不讀」 for this reader; the AI gets neither the document nor the mark. */
  private async marks(session: DbSession, reader: KbReader) {
    return reader === 'person' ? this.patterns(session) : [];
  }

  async listSources(session: DbSession): Promise<KbSource[]> {
    const rows = (await withKb(this.db, session, (tx) => sql<{
      id: string; name: string; repo: string; branch: string; sync_user_id: string; status: string; interval_minutes: number;
      head_commit: string | null; last_synced_at: Date | null; last_error: string | null; created_at: Date;
      canonical: string; imported_at: Date | null; imported_commit: string | null; import_error: string | null;
    }>`select s.id, s.name, s.repo, s.branch, s.sync_user_id, s.interval_minutes, s.canonical, s.imported_at, s.imported_commit, case when r.status = 'running' then 'syncing' when r.status = 'succeeded' then 'idle' else coalesce(r.status, 'idle') end as status,
        s.head_commit, s.last_synced_at, r.error_kind as last_error, s.created_at,
        case when s.canonical = 'github' and i.status = 'failed' then i.error_kind end as import_error
      from kb_sources s
      left join lateral (select status, error_kind from kb_sync_runs
        where tenant_id = s.tenant_id and source_id = s.id order by created_at desc, id desc limit 1) r
        on true
      -- the latest import, so its reason outlives the next ordinary sync.
      left join lateral (select status, error_kind from kb_sync_runs
        where tenant_id = s.tenant_id and source_id = s.id and trigger = 'import' order by created_at desc, id desc limit 1) i
        on true
      where s.tenant_id = ${session.tenantId} order by s.created_at, s.id`.execute(tx))).rows;
    const patterns = await this.patterns(session);
    const { waiting, unresolved } = await withKb(this.db, session, async (tx) => ({
      waiting: (await sql<{ source_id: string; folder: string }>`select source_id, folder from kb_spaces
        where tenant_id = ${session.tenantId} and awaiting_setup order by source_id, folder`.execute(tx)).rows,
      unresolved: (await sql<{ source_id: string; id: string; path: string; unresolved_share: string[] }>`
        select source_id, id, path, unresolved_share from kb_docs where tenant_id = ${session.tenantId}
          and cardinality(unresolved_share) > 0 order by source_id, path`.execute(tx)).rows,
    }));
    // Documents above their space's ceiling. The two functions alone decide what this person is told (198): the files the
    // AI never reads are listed too, so the paths match the count.
    const held = await withSession(this.db, session, async (tx) => ({
      counts: (await sql<{ source_id: string; folder: string; personal: boolean; data_level: DataLevel | null; doc_count: number }>`
        select source_id, folder, personal, data_level, doc_count from br_kb_held_counts()
        order by source_id, folder, data_level`.execute(tx)).rows,
      paths: (await sql<{ source_id: string; folder: string; path: string }>`
        select source_id, folder, path from br_kb_held_paths() order by source_id, path`.execute(tx)).rows,
    }));
    const heldFolders = (source: string) => {
      const counts = held.counts.filter((row) => row.source_id === source);
      return [...new Set(counts.map((row) => row.folder))].slice(0, 200).map((folder) => {
        const own = counts.filter((row) => row.folder === folder);
        return {
          folder, personal: own.some((row) => row.personal), doc_count: own.reduce((sum, row) => sum + row.doc_count, 0),
          levels: own.flatMap((row) => row.data_level === null ? [] : [{ data_level: row.data_level, doc_count: row.doc_count }]),
          paths: held.paths.filter((doc) => doc.source_id === source && doc.folder === folder).slice(0, 200).map((doc) => doc.path),
        };
      });
    };
    return rows.map((row) => kbSourceRecord.parse({
      id: row.id, name: row.name, repo: row.repo, branch: row.branch, sync_user_id: row.sync_user_id,
      interval_minutes: row.interval_minutes, status: row.status, head_commit: row.head_commit,
      last_synced_at: row.last_synced_at?.toISOString() ?? null, last_error: row.last_error,
      web_url: webUrl(row.repo, row.branch), created_at: row.created_at.toISOString(),
      canonical: row.canonical, imported_at: row.imported_at?.toISOString() ?? null, imported_commit: row.imported_commit,
      import_error: row.import_error,
      awaiting_setup_folders: waiting.filter((space) => space.source_id === row.id).map((space) => space.folder).slice(0, 200),
      unresolved_shares: unresolved.filter((doc) => doc.source_id === row.id && !isAiExcluded(doc.path, patterns)).slice(0, 200)
        .map((doc) => ({ doc_id: doc.id, path: doc.path, names: doc.unresolved_share })),
      held_folders: heldFolders(row.id),
    }));
  }

  async createSource(session: DbSession, input: { name: string; repo: string; branch: string;
    sync_user_id: string; interval_minutes?: number }, record: RecordChange<KbSource>): Promise<KbSource> {
    const sourceId = id('kbs_');
    const interval = input.interval_minutes ?? 60;
    const source = kbSourceRecord.parse({
      id: sourceId, name: input.name, repo: input.repo, branch: input.branch, sync_user_id: input.sync_user_id,
      interval_minutes: interval, status: 'idle', head_commit: null, last_synced_at: null, last_error: null,
      web_url: webUrl(input.repo, input.branch), created_at: new Date().toISOString(),
    });
    await this.withCoreWrite(session, async (tx) => {
      if (input.sync_user_id !== session.userId) throw new ApiError('FORBIDDEN');
      await asKbWriter(tx, session.userId, () => sql`insert into kb_sources
        (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
        values (${sourceId}, ${session.tenantId}, ${input.name}, ${input.repo}, ${input.branch},
          ${input.sync_user_id}, ${interval}, ${session.userId})`.execute(tx));
      await asApp(tx, () => record(tx, source));
    });
    return source;
  }

  async updateSource(session: DbSession, sourceId: string,
    patch: { name?: string; repo?: string; branch?: string; sync_user_id?: string; interval_minutes?: number },
    record: RecordChange<string>) {
    return this.withCoreWrite(session, async (tx) => {
      const updated = await asKbWriter(tx, session.userId, async () => {
        const row = (await sql<{ id: string; sync_user_id: string; canonical: string }>`select id, sync_user_id, canonical
          from kb_sources where tenant_id = ${session.tenantId} and id = ${sourceId} for update`.execute(tx)).rows.at(0);
        if (!row) return null;
        if (row.canonical === 'postgres' && (patch.repo !== undefined || patch.branch !== undefined
          || patch.sync_user_id !== undefined || patch.interval_minutes !== undefined)) throw new ApiError('CONFLICT');
        const changesWhat = patch.repo !== undefined || patch.branch !== undefined || patch.sync_user_id !== undefined;
        const syncUser = patch.sync_user_id ?? row.sync_user_id;
        if (changesWhat && syncUser !== session.userId) throw new ApiError('FORBIDDEN');
        await sql`update kb_sources set
          name = ${patch.name ?? sql`name`}, repo = ${patch.repo ?? sql`repo`}, branch = ${patch.branch ?? sql`branch`},
          sync_user_id = ${patch.sync_user_id ?? sql`sync_user_id`},
          interval_minutes = ${patch.interval_minutes ?? sql`interval_minutes`}, updated_at = now()
          where tenant_id = ${session.tenantId} and id = ${sourceId}`.execute(tx);
        return row.id;
      });
      if (updated !== null) await asApp(tx, () => record(tx, updated));
      return updated;
    });
  }

  async hasSource(session: DbSession, sourceId: string) {
    return (await withKb(this.db, session, async (tx) => (await sql`select 1 from kb_sources
      where tenant_id = ${session.tenantId} and id = ${sourceId}`.execute(tx)).rows.length)) > 0;
  }

  async runs(session: DbSession, sourceId: string) {
    const rows = (await withKb(this.db, session, async (tx) => await sql<{
      id: string; source_id: string; trigger: string; status: string; base_commit: string | null;
      head_commit: string | null; upserted: number; deleted: number; renamed: number; error_kind: string | null;
      created_at: Date; finished_at: Date | null; unresolved_share_list: { doc_id?: string; path: string; names: string[] }[];
      new_folders: string[];
    }>`select id, source_id, trigger, status, base_commit, head_commit, upserted, deleted, renamed, error_kind,
        created_at, finished_at, unresolved_share_list, new_folders from kb_sync_runs where tenant_id = ${session.tenantId} and source_id = ${sourceId}
      order by created_at desc, id desc limit 50`.execute(tx))).rows;
    const listed = [...new Set(rows.flatMap((row) => row.unresolved_share_list.flatMap((item) => item.doc_id ?? [])))];
    const readable = listed.length === 0 ? new Set<string>() : new Set((await withKb(this.db, session, async (tx) =>
      await sql<{ id: string }>`select id from kb_docs where tenant_id = ${session.tenantId}
        and id = any(${listed}::text[])`.execute(tx))).rows.map((row) => row.id));
    const patterns = await this.patterns(session);
    return rows.map((row) => ({
      id: row.id, source_id: row.source_id, trigger: row.trigger as 'schedule' | 'manual' | 'import',
      status: row.status as 'queued' | 'waiting_bridge' | 'running' | 'succeeded' | 'failed',
      base_commit: row.base_commit, head_commit: row.head_commit, upserted: row.upserted,
      deleted: row.deleted, renamed: row.renamed, error_kind: row.error_kind,
      created_at: row.created_at.toISOString(), finished_at: row.finished_at?.toISOString() ?? null,
      unresolved_shares: row.unresolved_share_list.filter((item) => item.doc_id !== undefined && readable.has(item.doc_id)
        && !isAiExcluded(item.path, patterns))
        .map((item) => ({ path: item.path, names: item.names })),
      new_folders: row.new_folders,
    }));
  }

  /** The tree of readable documents, grouped by source and space. Unreadable documents are left out entirely. */
  async tree(session: DbSession, reader: KbReader, sourceId?: string) {
    const readable = await this.readableIds(session, reader);
    // The caller's own personal space: how many documents, by level, are above its ceiling. Not which ones.
    const ownHeld = (await withSession(this.db, session, (tx) => sql<{ data_level: DataLevel; doc_count: number }>`
      select data_level, doc_count from br_kb_own_held() order by data_level`.execute(tx))).rows;
    const held = ownHeld.length === 0 ? {} : { own_held: ownHeld };
    if (readable.size === 0) return { items: [], ...held };
    const marks = await this.marks(session, reader);
    const ids = [...readable];
    const rows = (await withKb(this.db, session, (tx) => sql<KbRow & { awaiting_setup: boolean }>`select ${docColumns('d')},
        sp.folder as space_folder, sp.awaiting_setup
      from kb_docs d join kb_spaces sp on sp.tenant_id = d.tenant_id and sp.id = d.space_id
      where d.tenant_id = ${session.tenantId} and not d.archived and d.id = any(${ids}::text[])
        ${sourceId ? sql`and d.source_id = ${sourceId}` : sql``}`.execute(tx))).rows;
    const bySpace = new Map<string, { source_id: string; space: string; awaiting_setup: boolean; docs: KbRow[] }>();
    for (const row of rows) {
      const key = row.source_id + '/' + row.space_folder;
      let group = bySpace.get(key);
      if (!group) {
        bySpace.set(key, group = { source_id: row.source_id, space: row.space_folder, awaiting_setup: row.awaiting_setup, docs: [] });
      }
      group.docs.push(row);
    }
    return {
      items: [...bySpace.values()].sort((a, b) => a.source_id.localeCompare(b.source_id) || a.space.localeCompare(b.space))
        .map(({ source_id, space, awaiting_setup, docs }) => ({
          source_id, space, awaiting_setup,
          docs: docs.sort((a, b) => a.path.localeCompare(b.path)).map((row) => docSummary(row, marks)),
        })),
      ...held,
    };
  }

  /** Full document, or null when it does not exist or the reader may not see it. */
  async detail(session: DbSession, reader: KbReader, docId: string,
    onOpened?: (tx: DbTransaction, document: Pick<KbRow, 'id' | 'data_level'>) => Promise<void>) {
    const readable = await this.readableIds(session, reader);
    if (!readable.has(docId)) return null;
    const marks = await this.marks(session, reader);
    const editable = (await withSession(this.db, session, (tx) => sql<{ ok: boolean }>`
      select br_kb_can_edit(${session.tenantId}, ${docId}) as ok`.execute(tx))).rows[0].ok;
    const shareable = await this.ownPersonalDoc(session, docId) !== undefined;
    const state = (await withKb(this.db, session, (tx) => sql<{ rev: number; links_rev: number }>`
      select rev, links_rev from kb_docs where tenant_id = ${session.tenantId} and id = ${docId}`.execute(tx))).rows.at(0);
    if (!state) return null;
    if (state.links_rev < state.rev) await this.relinkDocs(session.tenantId, [docId], 'on opening a document');
    return withKb(this.db, session, async (tx) => {
      const row = (await sql<KbRow & { repo: string; branch: string; rev: number; links_pending: boolean }>`
      select ${docColumns('d')}, d.rev, d.links_rev < d.rev as links_pending, sp.folder as space_folder, sp.awaiting_setup, s.repo, s.branch
      from kb_docs d join kb_spaces sp on sp.tenant_id = d.tenant_id and sp.id = d.space_id
      join kb_sources s on s.tenant_id = d.tenant_id and s.id = d.source_id
      where d.tenant_id = ${session.tenantId} and d.id = ${docId}`.execute(tx)).rows.at(0);
      if (!row) return null;
      // Links that are behind belong to an earlier text: neither this document nor the ones they lead to show them.
      const linkRows = row.links_pending ? [] : (await sql<{ raw: string; anchor: string | null; to_doc_id: string | null;
      to_level: DataLevel | null }>`
      select l.raw, l.anchor, l.to_doc_id, t.data_level as to_level from kb_links l
      left join kb_docs t on t.tenant_id = l.tenant_id and t.id = l.to_doc_id
      where l.tenant_id = ${session.tenantId} and l.from_doc_id = ${docId}
      order by l.ord`.execute(tx)).rows;
      const backlinkRows = (await sql<KbRow>`select ${docColumns('d')}, sp.folder as space_folder,
        sp.awaiting_setup
      from kb_links l join kb_docs d on d.tenant_id = l.tenant_id and d.id = l.from_doc_id
      join kb_spaces sp on sp.tenant_id = d.tenant_id and sp.id = d.space_id
      where l.tenant_id = ${session.tenantId} and l.to_doc_id = ${docId} and not d.archived and d.links_rev >= d.rev`
        .execute(tx)).rows;
      const copyRows = (await sql<{ id: string; space_id: string; space_folder: string;
        origin_revision_id: number | null; rev: number; archived: boolean }>`
        select c.id, c.space_id, csp.folder as space_folder, c.origin_revision_id, d.rev, c.archived
        from kb_docs d join kb_spaces sp on sp.tenant_id = d.tenant_id and sp.id = d.space_id
        join kb_docs c on c.tenant_id = d.tenant_id and c.origin_doc_id = d.id
        join kb_spaces csp on csp.tenant_id = c.tenant_id and csp.id = c.space_id
        where d.tenant_id = ${session.tenantId} and d.id = ${docId} and sp.kind = 'personal'
          and sp.owner_id = ${session.userId}
        order by csp.folder, c.id`.execute(tx)).rows;
      if (onOpened) {
        // The restricted knowledge role can read the document, while the app role can write the audit chain.
        await sql`set local role none`.execute(tx);
        await onOpened(tx, { id: row.id, data_level: row.data_level });
      }
      return {
        ...docSummary(row, marks),
        body: row.body,
        headings: row.headings,
        links: linkRows.map((link) => ({
          raw: link.raw,
          doc_id: link.to_doc_id !== null && readable.has(link.to_doc_id) ? link.to_doc_id : null,
          anchor: link.anchor,
          data_level: link.to_doc_id !== null && readable.has(link.to_doc_id) ? link.to_level : null,
        })),
        backlinks: backlinkRows.filter((backRow) => readable.has(backRow.id))
          .sort((a, b) => a.path.localeCompare(b.path)).map((backRow) => docSummary(backRow, marks)),
        web_url: webUrl(row.repo, row.branch) + '/' + encodePath(row.path),
        obsidian_url: 'obsidian://open?vault=' + encodeURIComponent(row.repo.split('/')[1])
          + '&file=' + encodeURIComponent(row.path.replace(/\.md$/i, '')),
        ...(shareable ? {
          company_copies: copyRows.filter((copy) => readable.has(copy.id)).map((copy) => ({
            doc_id: copy.id, space_id: copy.space_id, space: copy.space_folder,
            // An archived copy takes no update (157), so there is nothing to remind about.
            outdated: !copy.archived && (copy.origin_revision_id === null || copy.origin_revision_id < copy.rev),
          })),
        } : {}),
        rev: row.rev,
        links_pending: row.links_pending,
        editable,
      };
    });
  }

  /**
   * A document of the caller's own personal space in an imported source (canonical 'postgres', as 157 requires), or
   * undefined. RLS: only its owner reads a personal document.
   */
  private async ownPersonalDoc(session: DbSession, docId: string) {
    return (await withKb(this.db, session, (tx) => sql<{ path: string; title: string; body: string;
      data_level: DataLevel }>`
      select d.path, d.title, d.body, d.data_level from kb_docs d
      join kb_spaces sp on sp.tenant_id = d.tenant_id and sp.id = d.space_id
      join kb_sources so on so.tenant_id = d.tenant_id and so.id = d.source_id
      where d.tenant_id = ${session.tenantId} and d.id = ${docId} and sp.kind = 'personal'
        and sp.owner_id = ${session.userId} and so.canonical = 'postgres'`.execute(tx))).rows.at(0);
  }

  async shareToCompany(session: DbSession, docId: string,
    input: { space_id: string; data_level: DataLevel; expected_revision?: number; force?: boolean },
    record: (tx: DbTransaction, copy: KbShareResult) => Promise<void>):
    Promise<{ status: 'not_found' } | { status: 'forbidden' } | KbShareConflict | ({ status: 'shared' } & KbShareResult)> {
    const own = await this.ownPersonalDoc(session, docId);
    if (!own) return { status: 'not_found' };
    let copy: KbShareResult | KbShareConflict;
    let changedSource: string | null = null;
    try {
      copy = await withSession(this.db, session, async (tx) => {
        await refuseWhileComputerUse(tx, session);
        // Before any document, as in everything that writes links: no other change of links or names in the company's
        // source comes in between. A person may not lock the source, so the system does.
        await asKnowledge(tx, () => asKbWriter(tx, session.userId, () => sql`select from kb_sources s
          join kb_spaces sp on sp.tenant_id = s.tenant_id and sp.source_id = s.id
          where sp.tenant_id = ${session.tenantId} and sp.id = ${input.space_id} for no key update of s`.execute(tx)));
        const row = (await sql<{ copy_id: string; copy_rev: number; copy_level: DataLevel; created: boolean;
          changed: boolean; copy_path: string; copy_source: string; original_path: string; original_body: string;
          conflict: boolean; modified_at: Date | null }>`
          select * from br_kb_share_to_company(${session.tenantId}, ${docId}, ${input.space_id}, ${input.data_level},
            ${input.expected_revision ?? null}::int, ${input.force ?? false}::boolean)`.execute(tx)).rows[0];
        if (isAiExcluded(row.original_path, await excludePatterns(tx, session.tenantId))) throw new ExcludedOriginal();
        if (row.conflict) {
          if (!row.modified_at) throw new Error('the company copy has no version row for its current version');
          return { status: 'conflict' as const, revision: row.copy_rev, modified_at: row.modified_at };
        }
        if (row.changed) {
          changedSource = row.copy_source;
          const links = parseDoc(row.copy_path, '---\n---\n' + row.original_body).links.map(linkRow);
          await sql`select br_kb_set_share_links(${session.tenantId}, ${row.copy_id},
            ${JSON.stringify(links)}::jsonb)`.execute(tx);
        }
        const result = { copy_id: row.copy_id, rev: row.copy_rev, created: row.created, changed: row.changed,
          space_id: input.space_id, data_level: row.copy_level };
        await record(tx, result);
        return result;
      });
    } catch (problem) {
      if (problem instanceof ExcludedOriginal) return { status: 'forbidden' };
      const code = problem && typeof problem === 'object' && 'code' in problem ? problem.code : undefined;
      if (code === 'P0002') return { status: 'not_found' };
      if (code === '42501') return { status: 'forbidden' };
      throw problem;
    }
    if ('status' in copy) return copy;
    if (copy.changed) await this.pushSettings(session.tenantId, [{ type: 'kb_doc', id: copy.copy_id }]);
    await this.queueVectors(session.tenantId, changedSource);
    return { status: 'shared', ...copy };
  }

  async shareSpaces(session: DbSession, docId: string):
    Promise<{ items: { space_id: string; space: string; kind: 'tenant' | 'channel'; levels: DataLevel[] }[] } | undefined> {
    if (!(await this.ownPersonalDoc(session, docId))) return undefined;
    const candidates = (await withKb(this.db, session, (tx) => sql<{ id: string; folder: string; kind: string }>`
      select id, folder, kind from kb_spaces where tenant_id = ${session.tenantId} and kind <> 'personal'
      order by folder, id`.execute(tx))).rows;
    if (candidates.length === 0) return { items: [] };
    const allowed = (await withSession(this.db, session, (tx) => sql<{ id: string; level: DataLevel }>`
      select s.id, l.level from unnest(${candidates.map((one) => one.id)}::text[]) as s(id)
      cross join unnest(array['public', 'internal', 'confidential', 'secret']) with ordinality as l(level, rank)
      where br_kb_can_share_to(s.id, l.level) order by s.id, l.rank`.execute(tx))).rows;
    const levels = new Map<string, DataLevel[]>();
    for (const row of allowed) levels.set(row.id, [...(levels.get(row.id) ?? []), row.level]);
    return { items: candidates.flatMap((space) => {
      const accepted = levels.get(space.id);
      return accepted && (space.kind === 'tenant' || space.kind === 'channel')
        ? [{ space_id: space.id, space: space.folder, kind: space.kind, levels: accepted }] : [];
    }) };
  }

  async suggestShareLevel(session: DbSession, docId: string):
    Promise<{ level: DataLevel; by: 'ai' | 'default'; reason?: 'confidential' | 'excluded' | 'no_ai' } | null> {
    const own = await this.ownPersonalDoc(session, docId);
    if (!own) return null;
    if (dataLevelRank[own.data_level] >= dataLevelRank.confidential) {
      return { level: own.data_level, by: 'default', reason: 'confidential' };
    }
    const patterns = await withSession(this.db, session, (tx) => excludePatterns(tx, session.tenantId));
    if (isAiExcluded(own.path, patterns)) return { level: own.data_level, by: 'default', reason: 'excluded' };
    if (!this.levelSuggester) return { level: own.data_level, by: 'default', reason: 'no_ai' };
    try {
      const level = await this.levelSuggester(session, { title: own.title, text: cutText(own.body, 2000) });
      if (level) return { level, by: 'ai' };
    } catch {
      this.log('[kb] the level suggestion failed; suggesting the level it has');
    }
    return { level: own.data_level, by: 'default', reason: 'no_ai' };
  }

  async revisions(session: DbSession, docId: string) {
    if (!(await this.readableIds(session, 'person')).has(docId)) return null;
    const rows = (await withKb(this.db, session, (tx) => sql<RevisionRow>`select ${revisionColumns} from kb_revisions
      where tenant_id = ${session.tenantId} and doc_id = ${docId} order by rev desc`.execute(tx))).rows;
    return rows.map(revisionSummary);
  }

  /** One version with its text, or null (not readable, or no such version). onOpened gets the version's own level. */
  async revision(session: DbSession, docId: string, rev: number,
    onOpened?: (tx: DbTransaction, version: { data_level: DataLevel }) => Promise<void>) {
    if (!(await this.readableIds(session, 'person')).has(docId)) return null;
    return withKb(this.db, session, async (tx) => {
      const row = (await sql<RevisionRow & { path: string; body: string; declared_level: DataLevel }>`
        select ${revisionColumns}, path, body, declared_level from kb_revisions
        where tenant_id = ${session.tenantId} and doc_id = ${docId} and rev = ${rev}`.execute(tx)).rows.at(0);
      if (!row) return null;
      if (onOpened) {
        // As in detail(): only the app role writes the audit chain.
        await sql`set local role none`.execute(tx);
        await onOpened(tx, { data_level: row.declared_level });
      }
      return { ...revisionSummary(row), path: row.path, body: row.body };
    });
  }

  async saveDoc(session: DbSession, docId: string, input: { base_rev: number } & ({ body: string } | { restore: number }),
    record: RecordChange<{ rev: number; origin: 'edit' | 'restore' }>):
    Promise<{ status: 'not_found' } | { status: 'forbidden' } | { status: 'conflict'; rev: number }
      | { status: 'saved'; rev: number; changed: boolean; origin: 'edit' | 'restore' }> {
    if (!(await this.readableIds(session, 'person')).has(docId)) return { status: 'not_found' };
    const allowed = (await withSession(this.db, session, (tx) => sql<{ ok: boolean }>`
      select br_kb_can_edit(${session.tenantId}, ${docId}) as ok`.execute(tx))).rows[0].ok;
    if (!allowed) return { status: 'forbidden' };
    const origin = 'restore' in input ? 'restore' as const : 'edit' as const;
    let changedSource = null as string | null;
    const result = await retryDeadlockOnce(() => withSession(this.db, session, async (tx) => {
      changedSource = null;
      // FOR UPDATE takes the kb_edit_app policy too, so a document that stopped being editable (an archive, a
      // GitHub-canonical source, a tier change) since the check above comes back empty: re-checked under the lock.
      const doc = (await sql<{ source_id: string; space_id: string; path: string; rev: number; title: string; body: string;
        declared_level: DataLevel }>`
        select d.source_id, d.space_id, d.path, d.rev, d.title, d.body, d.declared_level from kb_docs d
        where d.tenant_id = ${session.tenantId} and d.id = ${docId} for update of d`.execute(tx)).rows.at(0);
      if (!doc) return { status: 'forbidden' as const };
      if (doc.rev !== input.base_rev) return { status: 'conflict' as const, rev: doc.rev };
      // An empty frontmatter first, so a body that starts with its own '---' line is kept whole, never read as metadata.
      const parse = (body: string) => parseDoc(doc.path, '---\n---\n' + body);
      const firstHeading = (headings: { depth: number; text: string }[]) => headings.find((h) => h.depth === 1)?.text ?? null;
      let text: string;
      let title: string;
      if ('restore' in input) {
        // RLS (094 kb_read_app) hides a version whose own level the person is not cleared for: not found.
        const old = (await sql<{ body: string; title: string; declared_level: DataLevel; space_id: string }>`
          select body, title, declared_level, space_id from kb_revisions where tenant_id = ${session.tenantId} and doc_id = ${docId} and rev = ${input.restore}`
          .execute(tx)).rows.at(0);
        if (!old) return { status: 'not_found' as const };
        if (dataLevelRank[old.declared_level] > dataLevelRank[doc.declared_level]) return { status: 'forbidden' as const };
        if (old.space_id !== doc.space_id) return { status: 'forbidden' as const };
        text = old.body;
        title = old.title;
      } else {
        text = input.body;
        const heading = firstHeading(parse(text).headings);
        title = heading !== null && heading !== firstHeading(parse(doc.body).headings) ? heading : doc.title;
      }
      const parsed = { ...parse(text), title };
      if (parsed.title === doc.title && parsed.body === doc.body) {
        return { status: 'saved' as const, rev: doc.rev, changed: false, origin };
      }
      const rev = doc.rev + 1;
      const written = (await sql`update kb_docs set title = ${parsed.title}, body = ${parsed.body},
          headings = ${JSON.stringify(parsed.headings)}::jsonb, rev = ${rev}, updated_at = now()
        where tenant_id = ${session.tenantId} and id = ${docId} and rev = ${input.base_rev}`.execute(tx)).numAffectedRows;
      if (written !== 1n) return { status: 'conflict' as const, rev: doc.rev };
      await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
        values (${session.tenantId}, ${docId}, ${rev}, ${doc.path}, ${parsed.title}, ${parsed.body}, ${origin},
          ${session.userId}, now())`.execute(tx);
      await record(tx, { rev, origin });
      changedSource = doc.source_id;
      return { status: 'saved' as const, rev, changed: true, origin };
    }));
    if (changedSource !== null) await this.relinkDocs(session.tenantId, [docId], 'after an edit');
    await this.queueVectors(session.tenantId, changedSource);
    return result;
  }

  async queueVectors(tenantId: string, changedSource: string | null) {
    if (changedSource === null || !this.onSynced) return;
    try { await this.onSynced(tenantId, changedSource); } catch {
      this.log('[kb] queueing the vector index after an edit failed; the next edit or sync queues it again');
    }
  }

  async organizeDoc(session: DbSession, docId: string, input: { base_rev: number;
    action: 'archive' | 'unarchive' | 'trash' | 'untrash'; }, record: RecordChange<{ rev: number }>):
    Promise<{ status: 'not_found' } | { status: 'forbidden' } | { status: 'conflict'; rev: number }
      | { status: 'saved'; rev: number; changed: boolean }> {
    const leaving = input.action === 'unarchive' || input.action === 'untrash';
    if (input.action === 'untrash') {
      if (!(await this.manageableTrash(session)).has(docId)) return { status: 'not_found' };
    } else if (!(await this.readableIds(session, 'person')).has(docId)) return { status: 'not_found' };
    const allowed = (await withSession(this.db, session, (tx) => sql<{ ok: boolean }>`
      select ${leaving ? sql`br_kb_can_manage` : sql`br_kb_can_edit`}(${session.tenantId}, ${docId}) as ok`
      .execute(tx))).rows[0].ok;
    if (!allowed) return { status: 'forbidden' };
    let changedSource = null as string | null;
    const result = await retryDeadlockOnce(() => withSession(this.db, session, async (tx) => {
      changedSource = null; // a second attempt starts over
      const doc = (await sql<{ source_id: string; path: string; rev: number; title: string; body: string;
        archived: boolean; trashed: boolean }>`
        select d.source_id, d.path, d.rev, d.title, d.body, d.archived, d.trashed_at is not null as trashed
        from kb_docs d where d.tenant_id = ${session.tenantId} and d.id = ${docId} for update of d`.execute(tx)).rows.at(0);
      if (!doc) return { status: 'forbidden' as const };
      if (doc.rev !== input.base_rev) return { status: 'conflict' as const, rev: doc.rev };
      const already = input.action === 'archive' ? doc.archived : input.action === 'unarchive' ? !doc.archived
        : input.action === 'trash' ? doc.trashed : !doc.trashed;
      if (already) return { status: 'saved' as const, rev: doc.rev, changed: false };
      if (input.action === 'untrash') await refuseWhileComputerUse(tx, session);
      const rev = doc.rev + 1;
      await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at)
        values (${session.tenantId}, ${docId}, ${rev}, ${doc.path}, ${doc.title}, ${doc.body}, ${input.action},
          ${session.userId}, now())`.execute(tx);
      const change = input.action === 'archive' || input.action === 'unarchive'
        ? sql`archived = ${input.action === 'archive'}`
        : input.action === 'trash' ? sql`trashed_at = now(), trashed_by = ${session.userId}`
          : sql`trashed_at = null, trashed_by = null`;
      const written = (await sql`update kb_docs set ${change}, rev = ${rev}, updated_at = now()
        where tenant_id = ${session.tenantId} and id = ${docId} and rev = ${input.base_rev}`.execute(tx)).numAffectedRows;
      if (written !== 1n) throw new Error('kb organize: the locked row changed');
      await record(tx, { rev }); // last: it holds the tenant's audit lock until the commit
      changedSource = doc.source_id;
      return { status: 'saved' as const, rev, changed: true };
    }));
    // The same text, but links count for one version only (094 links_rev).
    if (changedSource !== null) await this.relinkDocs(session.tenantId, [docId], 'after an organize change');
    if (changedSource !== null && this.onSynced) {
      try { await this.onSynced(session.tenantId, changedSource); } catch {
        this.log('[kb] queueing the vector index after an organize change failed; the next edit or sync queues it again');
      }
    }
    return result;
  }

  /** A move that lets anyone read the document who does not read it now is refused with who that is (as far as the caller
   *  may know), until the caller confirms it. */
  async moveDoc(session: DbSession, docId: string,
    input: { base_rev: number; space_id: string; path?: string; confirm_more_readers?: boolean },
    record: RecordChange<{ rev: number; from_space_id: string; from_level: DataLevel; to_level: DataLevel; operation_id: string;
      readers_grew: boolean; updated?: readonly string[] }>):
    Promise<{ status: 'not_found' } | { status: 'forbidden' } | { status: 'bad_request' } | { status: 'bad_name' }
      | { status: 'too_large' } | { status: 'conflict'; reason: 'stale' | 'level_above_space' | 'path_taken' | 'links_pending'; rev: number }
      | { status: 'more_readers'; readers: KbMoveMoreReaders }
      | { status: 'saved' | 'unconfirmed'; rev: number; changed: boolean; from_space_id: string; from_level: DataLevel;
        to_level: DataLevel; operation_id: string | null; updated?: string[]; not_updated?: KbNotUpdated }> {
    const readable = await this.readableIds(session, 'person');
    if (!readable.has(docId)) return { status: 'not_found' };
    // The target space is readable when the caller could read a document there (br_kb_can_see_space, 084: the
    // personal owner, a channel or project member, or anyone in the workspace for a tenant-wide one, cleared for its floor).
    // Anything else is the same 404 as a space that does not exist. kb_spaces is read through the knowledge role.
    const space = (await withKb(this.db, session, (tx) => sql<{ id: string; source_id: string; folder: string;
      kind: string; classification: DataLevel | null }>`select id, source_id, folder, kind, classification from kb_spaces
      where tenant_id = ${session.tenantId} and id = ${input.space_id}
        and br_kb_can_see_space(tenant_id, id)`.execute(tx))).rows.at(0);
    if (!space) return { status: 'not_found' };
    const target = await withSession(this.db, session, async (tx) => {
      const doc = (await sql<{ source_id: string; space_id: string; path: string; declared_level: DataLevel;
        data_level: DataLevel; can_edit: boolean }>`select d.source_id, d.space_id, d.path, d.declared_level,
          d.data_level, br_kb_can_edit(d.tenant_id, d.id) as can_edit
        from kb_docs d where d.tenant_id = ${session.tenantId} and d.id = ${docId}`.execute(tx)).rows.at(0);
      if (!doc) return null;
      const level = maxData(doc.declared_level, space.classification ?? 'public');
      const flags = (await sql<{ can_add: boolean; channel_takes: boolean; ceiling: DataLevel }>`select
          br_kb_can_add(${session.tenantId}, ${space.id}, ${level}) as can_add,
          br_kb_channel_takes(${session.tenantId}, ${space.id}, ${level}) as channel_takes,
          br_kb_space_ceiling(${session.tenantId}, ${space.id}) as ceiling`.execute(tx)).rows[0];
      return { doc, level, ...flags };
    });
    if (!target) return { status: 'not_found' };
    const { doc, level } = target;
    if (space.source_id !== doc.source_id) return { status: 'bad_request' };
    if (!doc.can_edit) return { status: 'forbidden' };
    if (space.kind === 'personal' && space.id !== doc.space_id) {
      const from = (await withKb(this.db, session, (tx) => sql<{ kind: string }>`select kind from kb_spaces
        where tenant_id = ${session.tenantId} and id = ${doc.space_id}`.execute(tx))).rows.at(0);
      if (from?.kind !== 'personal') return { status: 'forbidden' };
    }
    if (dataLevelRank[level] > dataLevelRank[target.ceiling]) {
      return { status: 'conflict', reason: 'level_above_space', rev: -1 };
    }
    if (!target.can_add) return { status: 'forbidden' };
    // A channel's folder also takes nothing while the channel is archived or above the channel's own level (210);
    // the database refuses the same move on its own (kb_docs_move_channel_guard).
    if (!target.channel_takes) return { status: 'forbidden' };
    const fileName = doc.path.includes('/') ? doc.path.slice(doc.path.indexOf('/') + 1) : doc.path;
    const path = input.path ?? (space.folder === '' ? fileName : space.folder + '/' + fileName);
    const firstFolder = path.includes('/') ? path.slice(0, path.indexOf('/')) : '';
    if (firstFolder !== space.folder) return { status: 'bad_request' };
    if (space.id === doc.space_id && path === doc.path) {
      const rev = (await withSession(this.db, session, (tx) => sql<{ rev: number }>`select rev from kb_docs
        where tenant_id = ${session.tenantId} and id = ${docId}`.execute(tx))).rows[0].rev;
      return { status: 'saved', rev, changed: false, from_space_id: doc.space_id, from_level: doc.data_level,
        to_level: doc.data_level, operation_id: null };
    }
    // A new file name is a rename as well: the same rules for its name and for the links that point at it (renameDoc).
    // The same name keeps every link resolvable (they resolve by file name), so nothing else is written.
    const renamed = splitPath(path).name !== splitPath(doc.path).name;
    if (renamed && !linkableName(doc.path, path)) return { status: 'bad_name' };
    const operationId = 'kbo_' + randomUUID().replaceAll('-', '').slice(0, 24);
    let result: Awaited<ReturnType<KbService['moveDoc']>>;
    try {
      result = await retryDeadlockOnce(() => withSession(this.db, session, async (tx) => {
        const passedOver = await this.lockSourceForLinks(tx, session, doc.source_id, docId);
        if (!passedOver) return { status: 'conflict' as const, reason: 'links_pending' as const, rev: -1 };
        const linkers = renamed ? await this.linkersOf(tx, session.tenantId, docId, readable, passedOver) : [];
        // The target space is locked before the document, in saveSpace's order: what was decided above about its kind,
        // floor and ceiling must still be so, and then holds until commit.
        const same = (await asKnowledge(tx, async () => (await sql<{ same: boolean }>`select kind = ${space.kind}
            and classification is not distinct from ${space.classification}::text as same
          from kb_spaces where tenant_id = ${session.tenantId} and id = ${space.id} for share`.execute(tx)).rows.at(0)?.same));
        const canAdd = (await sql<{ ok: boolean }>`select br_kb_can_add(${session.tenantId}, ${space.id}, ${level}) as ok`
          .execute(tx)).rows[0].ok;
        if (same !== true || !canAdd) return { status: 'forbidden' as const };
        const rows = await this.lockForRelink(tx, session.tenantId, docId, linkers);
        const row = rows.find((locked) => locked.id === docId);
        if (!row) return { status: 'forbidden' as const };
        if (row.rev !== input.base_rev) return { status: 'conflict' as const, reason: 'stale' as const, rev: row.rev };
        if (space.id !== row.space_id) await refuseWhileComputerUse(tx, session);
        await refuseLeavingAiExcludeWhileComputerUse(tx, session, row.path, path);
        const rev = row.rev + 1;
        // Under a new name the document's own links to itself follow it in the same version, as in a rename.
        let text: ReturnType<typeof renamedText> | null = null;
        if (renamed) {
          const own = rewriteLinksTo(row.body, doc.path, path, kbMaxFileBytes);
          if (own.body === null) return { status: 'too_large' as const };
          text = renamedText(row, path, own.body);
        }
        // The last question before anything is written, with the document and the target space locked.
        const readers = (await sql<KbMoveMoreReaders & { grew: boolean; asks: boolean }>`select grew, asks, people, people_count, others
          from br_kb_move_readers(${docId}, ${space.id}, ${level})`.execute(tx)).rows.at(0);
        if (!readers) return { status: 'forbidden' as const };
        if (readers.asks && input.confirm_more_readers !== true) {
          const asked = renamed ? await this.linkersToAsk(tx, session.tenantId, row, readable, passedOver) : [];
          return { status: 'more_readers' as const, readers: { people: readers.people, people_count: readers.people_count,
            others: readers.others, linking: asked.map((linker) => ({ doc_id: linker.id, path: linker.path })) } };
        }
        // The version goes first: a moved document is pending, so the version policy (edit right) would refuse it after.
        // The database gives this version the new space when the row below moves (098 br_kb_move_revision_space).
        await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at,
            operation_id)
          values (${session.tenantId}, ${docId}, ${rev}, ${path}, ${text?.title ?? row.title}, ${text?.body ?? row.body}, 'move',
            ${session.userId}, now(), ${operationId})`.execute(tx);
        const newText = text ? sql`title = ${text.title}, body = ${text.body}, headings = ${JSON.stringify(text.headings)}::jsonb,`
          : sql.raw('');
        const written = (await sql`update kb_docs set space_id = ${space.id}, path = ${path}, data_level = ${level}, ${newText}
            rev = ${rev}, updated_at = now()
          where tenant_id = ${session.tenantId} and id = ${docId} and rev = ${input.base_rev}`.execute(tx)).numAffectedRows;
        if (written !== 1n) throw new Error('kb move: the locked row changed');
        await this.sync.markPending(tx, session.tenantId, [{ type: 'kb_doc', id: docId }]);
        const relinked = renamed
          ? await this.relinkLinkers(tx, session, { linkers, rows, from: doc.path, to: path, origin: 'move', operationId }) : null;
        if (renamed) await this.followNewName(tx, session, docId, doc.source_id, [doc.path, path]);
        const change = { rev, from_space_id: doc.space_id, from_level: doc.data_level, to_level: level, operation_id: operationId,
          readers_grew: readers.grew, ...(relinked ? { updated: relinked.updated } : {}) };
        // The audit rows last: they hold the tenant's audit lock until the commit.
        await this.onHeld?.(tx, session.tenantId, session.userId);
        await record(tx, change);
        return { status: 'saved' as const, changed: true, ...change, ...(relinked ? { not_updated: relinked.not_updated } : {}) };
      }));
    } catch (error) {
      // The same source's paths are unique (readable or not, 2.3): one fixed answer, from the constraint itself.
      if (isPathTaken(error)) return { status: 'conflict', reason: 'path_taken', rev: -1 };
      if (errorCode(error) === '55P03') return { status: 'conflict', reason: 'links_pending', rev: -1 };
      throw error;
    }
    if (result.status !== 'saved') return result;
    await this.relinkDocs(session.tenantId, [docId, ...(result.updated ?? [])], 'after a move');
    if (this.onSynced) {
      try { await this.onSynced(session.tenantId, doc.source_id); } catch {
        this.log('[kb] queueing the vector index after a move failed; the next edit or sync queues it again');
      }
    }
    // Answer only once OpenFGA holds the new space and level (2.2): until then the document stays pending.
    if (!(await this.sync.flush(session.tenantId, [{ type: 'kb_doc', id: docId }]))) {
      return { ...result, status: 'unconfirmed' };
    }
    return result;
  }

  async renameDoc(session: DbSession, docId: string, input: { base_rev: number; path: string },
    record: RecordChange<{ rev: number; from_path: string; operation_id: string; updated: readonly string[] }>):
    Promise<{ status: 'not_found' } | { status: 'forbidden' } | { status: 'bad_request' } | { status: 'bad_name' }
      | { status: 'too_large' } | { status: 'conflict'; reason: 'stale' | 'path_taken' | 'links_pending'; rev: number }
      | { status: 'saved'; rev: number; changed: boolean; from_path: string; operation_id: string | null;
        updated: string[]; not_updated: { doc_id: string; path: string }[] }> {
    const readable = await this.readableIds(session, 'person');
    if (!readable.has(docId)) return { status: 'not_found' };
    const doc = (await withSession(this.db, session, (tx) => sql<{ source_id: string; path: string; rev: number;
      can_edit: boolean }>`select d.source_id, d.path, d.rev, br_kb_can_edit(d.tenant_id, d.id) as can_edit
      from kb_docs d where d.tenant_id = ${session.tenantId} and d.id = ${docId}`.execute(tx))).rows.at(0);
    if (!doc) return { status: 'not_found' };
    if (!doc.can_edit) return { status: 'forbidden' };
    const folderOf = (path: string) => path.includes('/') ? path.slice(0, path.indexOf('/')) : '';
    if (folderOf(input.path) !== folderOf(doc.path)) return { status: 'bad_request' };
    if (input.path === doc.path) {
      return { status: 'saved', rev: doc.rev, changed: false, from_path: doc.path, operation_id: null, updated: [],
        not_updated: [] };
    }
    if (!linkableName(doc.path, input.path)) return { status: 'bad_name' };
    const operationId = 'kbo_' + randomUUID().replaceAll('-', '').slice(0, 24);
    let result: Awaited<ReturnType<KbService['renameDoc']>>;
    try {
      result = await retryDeadlockOnce(() => withSession(this.db, session, async (tx) => {
        const passedOver = await this.lockSourceForLinks(tx, session, doc.source_id, docId);
        if (!passedOver) return { status: 'conflict' as const, reason: 'links_pending' as const, rev: -1 };
        const linkers = await this.linkersOf(tx, session.tenantId, docId, readable, passedOver);
        const rows = await this.lockForRelink(tx, session.tenantId, docId, linkers);
        const self = rows.find((row) => row.id === docId);
        if (!self) return { status: 'forbidden' as const };
        if (self.rev !== input.base_rev) return { status: 'conflict' as const, reason: 'stale' as const, rev: self.rev };
        await refuseLeavingAiExcludeWhileComputerUse(tx, session, self.path, input.path);
        // The renamed document's own links to itself follow the new name in the same version.
        const own = rewriteLinksTo(self.body, doc.path, input.path, kbMaxFileBytes);
        if (own.body === null) return { status: 'too_large' as const };
        const rev = await this.writeRenamed(tx, session, self, input.path, own.body, 'rename', operationId);
        const { updated, not_updated } = await this.relinkLinkers(tx, session,
          { linkers, rows, from: doc.path, to: input.path, origin: 'rename', operationId });
        await this.followNewName(tx, session, docId, doc.source_id, [doc.path, input.path]);
        const change = { rev, from_path: doc.path, operation_id: operationId, updated };
        await record(tx, change); // last: it holds the tenant's audit lock until the commit
        return { status: 'saved' as const, changed: true, ...change, not_updated };
      }));
    } catch (error) {
      // The same source's paths are unique (readable or not): one fixed answer, from the constraint itself.
      if (isPathTaken(error)) return { status: 'conflict', reason: 'path_taken', rev: -1 };
      if (errorCode(error) === '55P03') return { status: 'conflict', reason: 'links_pending', rev: -1 };
      throw error;
    }
    if (result.status !== 'saved') return result;
    await this.relinkDocs(session.tenantId, [docId, ...result.updated], 'after a rename');
    if (this.onSynced) {
      try { await this.onSynced(session.tenantId, doc.source_id); } catch {
        this.log('[kb] queueing the vector index after a rename failed; the next edit or sync queues it again');
      }
    }
    return result;
  }

  /**
   * Takes the source, before any document and until the commit, so that no link in it changes meanwhile (rename, move).
   * Returns the documents to pass over because their links failed three times, or undefined while others still wait for
   * theirs: one of those may link to the old name and would be missed. The caller is told of neither, only to come back.
   */
  private async lockSourceForLinks(tx: DbTransaction, session: DbSession, sourceId: string, docId: string):
    Promise<Set<string> | undefined> {
    const behind = await asKnowledge(tx, () => asKbWriter(tx, session.userId, async () => {
      await sql`set local lock_timeout = '5s'`.execute(tx);
      await sql`select br_kb_link_lock(${docId})`.execute(tx);
      await sql`set local lock_timeout to default`.execute(tx);
      return (await sql<{ id: string; failed: boolean }>`select d.id, exists (select from kb_link_attempts a
            where a.tenant_id = d.tenant_id and a.doc_id = d.id and a.kind = 'link' and a.rev = d.rev and a.failures >= 3) as failed
          from kb_docs d where d.tenant_id = ${session.tenantId} and d.source_id = ${sourceId} and d.id <> ${docId}
            and d.links_rev < d.rev and d.trashed_at is null`.execute(tx)).rows;
    }));
    return behind.every((row) => row.failed) ? new Set(behind.map((row) => row.id)) : undefined;
  }

  /** Documents linking to this one, as the caller sees them: only readable ones are considered at all (rename, move). */
  private async linkersOf(tx: DbTransaction, tenantId: string, docId: string, readable: Set<string>,
    passedOver: Set<string>): Promise<KbLinker[]> {
    return (await sql<KbLinker>`select d.id, d.path, br_kb_can_edit(d.tenant_id, d.id) as can_edit
      from kb_docs d where d.tenant_id = ${tenantId} and d.id <> ${docId}
        and exists (select from kb_links l where l.tenant_id = d.tenant_id and l.from_doc_id = d.id
          and l.to_doc_id = ${docId})
      order by d.id`.execute(tx)).rows.filter((row) => readable.has(row.id) && !passedOver.has(row.id));
  }

  /**
   * Every document the caller reads that may link here, for the question before a move under a new name; only rewriting
   * passes over the ones whose links failed three times. kb_links may be out of date for those, and has nothing after an
   * import, so their present text counts as well: the old name in it, or an escaped character, is enough, as in
   * br_kb_link_passed_over (193). So one that only mentions the name is listed too.
   */
  private async linkersToAsk(tx: DbTransaction, tenantId: string, doc: { id: string; path: string }, readable: Set<string>,
    passedOver: Set<string>): Promise<{ id: string; path: string }[]> {
    const failed = [...passedOver].filter((id) => readable.has(id));
    return (await sql<{ id: string; path: string }>`select d.id, d.path from kb_docs d
      where d.tenant_id = ${tenantId} and d.id <> ${doc.id} and d.id in (
        select l.from_doc_id from kb_links l where l.tenant_id = ${tenantId} and l.to_doc_id = ${doc.id}
        union
        select f.id from kb_docs f where f.tenant_id = ${tenantId} and f.id = any(${failed}::text[])
          and (f.body ~ '%[0-9A-Fa-f]{2}' or strpos(translate(lower(f.body collate "und-x-icu"), 'ς', 'σ'),
            translate(lower(${fileKey(doc.path)}::text collate "und-x-icu"), 'ς', 'σ')) > 0))
      order by d.id`.execute(tx)).rows.filter((row) => readable.has(row.id));
  }

  /**
   * The document and the linking ones the caller may edit, locked in id order. FOR UPDATE takes the update policies too,
   * so a linking document that stopped being editable since the check is not returned and is listed as not updated.
   */
  private async lockForRelink(tx: DbTransaction, tenantId: string, docId: string, linkers: KbLinker[]): Promise<KbLockedDoc[]> {
    const ids = [docId, ...linkers.filter((row) => row.can_edit).map((row) => row.id)];
    return (await sql<KbLockedDoc>`select d.id, d.space_id, d.path, d.rev, d.title, d.body from kb_docs d
      where d.tenant_id = ${tenantId} and d.id = any(${ids}::text[])
      order by d.id for update of d`.execute(tx)).rows;
  }

  /** A locked document's next version under `path` with `body`, signed by the caller as part of one operation. */
  async writeRenamed(tx: DbTransaction, session: DbSession, row: KbLockedDoc, path: string, body: string,
    origin: 'rename' | 'move', operationId: string) {
    const parsed = renamedText(row, path, body);
    const rev = row.rev + 1;
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_id, authored_at,
        operation_id)
      values (${session.tenantId}, ${row.id}, ${rev}, ${path}, ${parsed.title}, ${parsed.body}, ${origin},
        ${session.userId}, now(), ${operationId})`.execute(tx);
    const written = (await sql`update kb_docs set path = ${path}, title = ${parsed.title}, body = ${parsed.body},
        headings = ${JSON.stringify(parsed.headings)}::jsonb, rev = ${rev}, updated_at = now()
      where tenant_id = ${session.tenantId} and id = ${row.id} and rev = ${row.rev}`.execute(tx)).numAffectedRows;
    if (written !== 1n) throw new Error(`kb ${origin}: the locked row changed`);
    return rev;
  }

  /**
   * Points the links of the locked, editable linking documents at the new path, in the caller's transaction (rename,
   * move). Readable ones the caller may not edit, and any whose text would pass 1 MiB, stay as they were and are listed.
   * Documents the caller cannot read were never in `linkers`: they are not written, listed or counted.
   */
  private async relinkLinkers(tx: DbTransaction, session: DbSession, input: { linkers: KbLinker[]; rows: KbLockedDoc[];
    from: string; to: string; origin: 'rename' | 'move'; operationId: string }): Promise<{ updated: string[]; not_updated: KbNotUpdated }> {
    const editable = new Set(input.linkers.filter((row) => row.can_edit).map((row) => row.id));
    const fits = new Set<string>();
    const updated: string[] = [];
    for (const row of input.rows) {
      if (!editable.has(row.id)) continue;
      const next = rewriteLinksTo(row.body, input.from, input.to, kbMaxFileBytes);
      if (next.body === null) continue; // listed in not_updated
      fits.add(row.id);
      if (next.count === 0) continue;
      await this.writeRenamed(tx, session, row, row.path, next.body, input.origin, input.operationId);
      updated.push(row.id);
    }
    const not_updated = input.linkers.filter((row) => !fits.has(row.id)).map((row) => ({ doc_id: row.id, path: row.path }))
      .sort((a, b) => a.doc_id.localeCompare(b.doc_id));
    return { updated, not_updated };
  }

  /**
   * What else follows a new file name, in the caller's transaction and after every version. Links nobody rewrote still
   * name the old file and stop resolving here; links naming the new file may start to (derived data, the system writer).
   * The documents that were passed over go on the list of those to put right (193).
   */
  private async followNewName(tx: DbTransaction, session: DbSession, docId: string, sourceId: string, paths: string[]) {
    const { tenantId } = session;
    await sql`select br_kb_link_passed_over(${docId})`.execute(tx);
    await asKnowledge(tx, () => asKbWriter(tx, session.userId, async () => {
      const docs = (await sql<{ id: string; path: string }>`select id, path from kb_docs
        where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(tx)).rows;
      for (const key of new Set(paths.map(fileKey))) {
        const matches = docs.filter((candidate) => fileKey(candidate.path) === key);
        const to = matches.length === 1 ? matches[0].id : null;
        await sql`update kb_links l set to_doc_id = ${to}::text
          from kb_docs d where l.tenant_id = ${tenantId} and l.target_key = ${key} and d.tenant_id = l.tenant_id
            and d.id = l.from_doc_id and d.source_id = ${sourceId}
            and l.to_doc_id is distinct from ${to}::text`.execute(tx);
      }
    }));
  }

  /** Trashed documents this person may manage: OpenFGA's readable list, through RLS. The AI has no trash. */
  private async manageableTrash(session: DbSession, sourceId?: string): Promise<Set<string>> {
    const allowed = await this.sync.authz.listReadableKbDocs(session.tenantId, session.userId);
    if (allowed.length === 0) return new Set();
    // As the person: kb_read_app (098) shows a trashed row only to those br_kb_can_manage allows; the explicit
    // check repeats it in the query so the rule does not rest on the policy alone.
    return new Set((await withSession(this.db, session, (tx) => sql<{ id: string }>`select d.id from kb_docs d
      where d.tenant_id = ${session.tenantId} and d.id = any(${allowed}::text[]) and d.trashed_at is not null
        and br_kb_can_manage(d.tenant_id, d.id) ${sourceId ? sql`and d.source_id = ${sourceId}` : sql``}`
      .execute(tx))).rows.map((row) => row.id));
  }

  async trash(session: DbSession, sourceId?: string) {
    const ids = [...await this.manageableTrash(session, sourceId)];
    if (ids.length === 0) return { items: [] };
    const marks = await this.marks(session, 'person');
    const rows = (await withKb(this.db, session, (tx) => sql<KbRow & { rev: number; trashed_at: Date;
      trashed_by: string }>`select ${docColumns('d')}, d.rev, d.trashed_at, d.trashed_by, sp.folder as space_folder,
        sp.awaiting_setup
      from kb_docs d join kb_spaces sp on sp.tenant_id = d.tenant_id and sp.id = d.space_id
      where d.tenant_id = ${session.tenantId} and d.id = any(${ids}::text[]) and d.trashed_at is not null
      order by d.trashed_at desc, d.id`.execute(tx))).rows;
    return {
      items: rows.map((row) => ({ ...docSummary(row, marks), rev: row.rev, trashed_at: row.trashed_at.toISOString(),
        trashed_by: row.trashed_by })),
    };
  }

  async purgeDoc(session: DbSession, docId: string,
    beforeDelete: (tx: DbTransaction, record: { space_id: string; revision_count: number }) => Promise<void>):
    Promise<{ status: 'not_found' } | { status: 'forbidden' } | { status: 'not_trashed' }
      | { status: 'purged'; revision_count: number }> {
    if (!(await this.readableIds(session, 'person')).has(docId) && !(await this.manageableTrash(session)).has(docId)) {
      return { status: 'not_found' };
    }
    const result = await retryDeadlockOnce(() => withSession(this.db, session, async (tx) => {
      const check = (await sql<{ can_purge: boolean }>`select br_kb_can_purge(${session.tenantId}, ${docId}) as can_purge`
        .execute(tx)).rows[0];
      if (!check.can_purge) return { status: 'forbidden' as const };
      // The source first: links that are being worked out in it must not come to point at a document that goes meanwhile.
      await sql`select br_kb_link_lock(${docId})`.execute(tx);
      // The purge right includes the manage right, so kb_organize_app lets this caller lock the row.
      const doc = (await sql<{ space_id: string; rev: number; trashed: boolean }>`select d.space_id, d.rev,
          d.trashed_at is not null as trashed
        from kb_docs d where d.tenant_id = ${session.tenantId} and d.id = ${docId} for update of d`.execute(tx)).rows.at(0);
      if (!doc) return { status: 'forbidden' as const };
      if (!doc.trashed) return { status: 'not_trashed' as const };
      // Versions count from 1 without gaps. Counting the rows would leave out those this person may not read (written in
      // an earlier space or at a higher level, 094), and the record must say how many are deleted.
      const revisions = doc.rev;
      await beforeDelete(tx, { space_id: doc.space_id, revision_count: revisions });
      const purged = (await sql<{ ok: boolean }>`select br_kb_purge(${session.tenantId}, ${docId}) as ok`
        .execute(tx)).rows[0].ok;
      // Every check passed above under the same lock; a refusal here means the rules disagree. Roll back the record.
      if (!purged) throw new Error('kb purge: br_kb_purge refused a document the checks allowed');
      return { status: 'purged' as const, revision_count: revisions };
    }));
    if (result.status === 'purged' && !(await this.sync.flush(session.tenantId, [{ type: 'kb_doc', id: docId }]))) {
      this.log('[kb] authz push after a purge pending; the reconciler will clear the tuples');
    }
    return result;
  }

  /** Works out the links of documents one by one, while a person waits. So it does not wait itself: it ends at the first
   *  lock that somebody else has. A document that is left keeps its links behind; nobody is shown them, and the next read
   *  of it tries again. */
  private async relinkDocs(tenantId: string, docIds: readonly string[], when: string) {
    for (const docId of docIds) {
      try {
        await withKbSync(this.db, tenantId, async (tx) => {
          await sql`set local lock_timeout = '50ms'`.execute(tx);
          await rebuildLinks(tx, tenantId, docId);
        });
      } catch (error) {
        if (errorCode(error) === '55P03') return;
        this.log(`[kb] rebuilding the links ${when} failed; the next read of this document rebuilds them`);
      }
    }
  }

  async search(session: DbSession, reader: KbReader, query: string, sourceId: string | undefined, limit: number) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    if (terms.length === 0) return { items: [], total: 0 };
    const readable = await this.readableIds(session, reader);
    if (readable.size === 0) return { items: [], total: 0 };
    const marks = await this.marks(session, reader);
    const ids = [...readable];
    const rows = (await withKb(this.db, session, (tx) => sql<KbRow>`select ${docColumns('d')}, sp.folder as space_folder,
        sp.awaiting_setup
      from kb_docs d join kb_spaces sp on sp.tenant_id = d.tenant_id and sp.id = d.space_id
      where d.tenant_id = ${session.tenantId} and not d.archived and d.id = any(${ids}::text[])
        ${sourceId ? sql`and d.source_id = ${sourceId}` : sql``}
        and d.grams @> (select coalesce(array_agg(distinct g), '{}')
          from unnest(${terms}::text[]) t, unnest(br_kb_bigrams(t)) g)
        and (select bool_and(strpos(d.search_text, t) > 0) from unnest(${terms}::text[]) t)`.execute(tx))).rows;
    const titleHit = (row: KbRow) => terms.every((term) => row.title.toLowerCase().includes(term));
    rows.sort((a, b) => Number(titleHit(b)) - Number(titleHit(a)) || b.updated_at.getTime() - a.updated_at.getTime()
      || a.id.localeCompare(b.id));
    return {
      items: rows.slice(0, limit).map((row) => {
        const haystack = row.title + '\n' + row.body;
        const lowered = haystack.toLowerCase();
        const first = Math.min(...terms.map((term) => {
          const found = lowered.indexOf(term);
          return found < 0 ? Number.MAX_SAFE_INTEGER : found;
        }));
        const start = first === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, first - 80);
        const snippet = (start > 0 ? '…' : '') + haystack.slice(start, start + 200).trim()
          + (start + 200 < haystack.length ? '…' : '');
        const position = first === Number.MAX_SAFE_INTEGER ? 0 : first;
        const heading = [...row.headings].reverse().find((entry) => {
          const at = lowered.indexOf(entry.text.toLowerCase());
          return at >= 0 && at <= position;
        }) ?? row.headings.at(0);
        return { doc: docSummary(row, marks), snippet, anchor: heading?.anchor ?? null };
      }),
      total: rows.length,
    };
  }

  // ---- Spaces (core tier settings) ------------------------------------------------------------
  /** `record` writes the audit row and the notices in the same transaction, as the caller: no setting without them. */
  async updateSpace(session: DbSession, sourceId: string, folder: string, input: KbSpaceSetting,
    options: { expectAwaiting?: boolean; confirmAboveOwner?: boolean;
      record: (tx: DbTransaction, saved: SavedSpace) => Promise<void> }):
    Promise<{ space_id: string; max_level: DataLevel | null; held_count: number } | SaveRefusal | null> {
    const result = await this.saveFolders(session, sourceId, async (tx) => {
      await this.requireCoreNow(tx, session);
      const channelId = input.kind === 'channel' ? input.channel_id : null;
      if (channelId !== null) await asApp(tx, () => requireChannelInUse(tx, session, channelId));
      return { folders: [{ folder, setting: input, confirmAboveOwner: options.confirmAboveOwner === true }],
        expectAwaiting: options.expectAwaiting === true, fromPreview: null, record: options.record };
    });
    if (typeof result === 'string') return result;
    if (!result || 'stop' in result) return null;
    const [saved] = result.saved;
    return { space_id: saved.spaceId, max_level: saved.maxLevel, held_count: saved.heldCount };
  }

  /** Saves the settings of a batch of folders, all of them or none, in one transaction as the caller. `prepare` runs
   *  first in it, asks who the caller is (requireCoreNow) before it locks a row, and says what to save; with `stop` it
   *  ends the transaction there, and what it wrote itself is kept. Who the caller is is asked again before a setting is
   *  saved, whatever `prepare` asked. null: one of the folders does not exist. */
  async saveFolders<Stop>(session: DbSession, sourceId: string,
    prepare: (tx: DbTransaction) => Promise<FolderBatch | { stop: Stop }>):
    Promise<{ saved: SavedSpace[] } | { stop: Stop } | SaveRefusal | null> {
    let result: { saved: SavedSpace[] } | { stop: Stop };
    try {
      result = await this.withWriteLimits(session, async (tx) => {
        const batch = await prepare(tx);
        if ('stop' in batch) return batch;
        await this.requireCoreNow(tx, session);
        const saved: SavedSpace[] = [];
        for (const asked of batch.folders) {
          const space = await this.saveSpace(tx, session, sourceId, asked, batch);
          if (!space) throw new MissingFolder();
          await asApp(tx, () => batch.record(tx, space, asked));
          saved.push(space);
        }
        await asApp(tx, async () => this.onHeld?.(tx, session.tenantId, session.userId));
        // Last, and in the transaction of the settings: all are there or none. It locks them until the commit.
        await asApp(tx, () => this.sync.markAllPending(tx, session.tenantId, savedObjects(saved)));
        return { saved };
      });
    } catch (error) {
      if (error instanceof MissingFolder) return null;
      if (error instanceof AlreadySetUp) return 'already_set_up';
      if (error instanceof PreviewRequired) return 'preview_required';
      if (error instanceof AboveNewOwner) return 'above_owner_level';
      if (error instanceof CeilingBelowDocs
        || (error instanceof Error && 'constraint' in error && error.constraint === 'kb_spaces_project_level')) {
        return 'level_above_space';
      }
      throw error;
    }
    if ('stop' in result) return result;
    await this.pushMarked(session.tenantId, savedObjects(result.saved));
    // Nothing of the folder was indexed while it waited. Queued after the setting is saved, never with it.
    if (result.saved.some((space) => space.firstSetup) && this.onSynced) {
      try { await this.onSynced(session.tenantId, sourceId); } catch {
        this.log('[kb] queueing the vector index after a folder was set up failed; the next edit or sync queues it again');
      }
    }
    return result;
  }

  /** Membership is checked before any source or folder rows are locked. */
  private withCoreWrite<T>(session: DbSession, write: (tx: DbTransaction) => Promise<T>) {
    return this.withWriteLimits(session, async (tx) => {
      await this.requireCoreNow(tx, session);
      return write(tx);
    });
  }

  /** A transaction as the caller that waits two seconds at most for each lock, then answers that the service is busy,
   *  and that runs once more after a deadlock. `write` asks who the caller is (requireCoreNow) before it locks a row. */
  private async withWriteLimits<T>(session: DbSession, write: (tx: DbTransaction) => Promise<T>) {
    try {
      return await retryDeadlockOnce(() => withKb(this.db, session, async (tx) => {
        await sql`set local lock_timeout = '2s'`.execute(tx);
        return write(tx);
      }));
    } catch (error) {
      if (errorCode(error) === '55P03') throw new ApiError('UNAVAILABLE');
      throw error;
    }
  }

  /** withWriteLimits for a transaction that locks rows and writes nothing: the one that reads what an import preview is about. */
  withLockLimits<T>(session: DbSession, read: (tx: DbTransaction) => Promise<T>) {
    return this.withWriteLimits(session, read);
  }

  /** Asked in the transaction that writes, whatever was answered when the request came in: the tier and the permission
   *  the person has now. The lock is the one every tier change and removal takes, so the answer holds until commit. */
  async requireCoreNow(tx: DbTransaction, session: DbSession) {
    await lockMembership(tx, session.tenantId);
    const core = (await sql<{ ok: boolean }>`select br_kb_is_core(br_user()) as ok`.execute(tx)).rows.at(0)?.ok;
    if (core !== true) throw new ApiError('FORBIDDEN');
    await asApp(tx, () => this.sync.require(tx, session, 'manage_knowledge'));
  }

  private async saveSpace(tx: DbTransaction, session: DbSession, sourceId: string,
    { folder, setting: input, confirmAboveOwner = false }: FolderSetting,
    { expectAwaiting, fromPreview }: Pick<FolderBatch, 'expectAwaiting' | 'fromPreview'>): Promise<SavedSpace | null> {
    // A personal space's ceiling is its owner's tier. The tier is locked before the space, the order a tier change takes:
    // it either finds this space afterwards, or has finished and the marks below follow what it left.
    if (input.kind === 'personal') {
      await asKbWriter(tx, session.userId, () => sql`select br_kb_lock_owner_tier(${input.owner_id})`.execute(tx));
    }
    const space = (await sql<{ id: string; kind: string; owner_id: string | null; max_level: DataLevel | null;
      awaiting_setup: boolean; frozen_at: Date | null }>`
      select id, kind, owner_id, max_level, awaiting_setup, frozen_at
      from kb_spaces where tenant_id = ${session.tenantId} and source_id = ${sourceId} and folder = ${folder} for update`
      .execute(tx)).rows.at(0);
    if (!space) return null;
    if (expectAwaiting && !space.awaiting_setup) throw new AlreadySetUp();
    // The first setting only follows a preview that the same person applied in this very transaction.
    if (space.awaiting_setup && !await asApp(tx, () => appliedHere(tx, session, sourceId, folder, fromPreview))) {
      throw new PreviewRequired();
    }
    // A folder that looks like one person's notes: a core member may only hand it to the person it looks like, and not
    // when that is themselves (they could read it, then open it to all). Anything else is the workspace admin's. Asked
    // here, with the members as they are now: what the request or an older page says is no way around it.
    const personalLook = space.awaiting_setup ? await asApp(tx, async () => {
      const { looksPersonal, ownerId } = folderOwner(folder, await membersForFolders(tx, session.tenantId));
      if (!looksPersonal) return null;
      const toItsOwner = input.kind === 'personal' && ownerId !== null && input.owner_id === ownerId;
      if ((!toItsOwner || ownerId === session.userId) && !await isWorkspaceAdmin(tx)) throw new ApiError('FORBIDDEN');
      return { toItsOwner };
    }) : null;
    const looksPersonal = personalLook !== null;
    const ownNotes = personalLook?.toItsOwner === true;
    const othersPersonal = space.kind === 'personal' && space.owner_id !== null && space.owner_id !== session.userId;
    if (othersPersonal && (input.kind !== 'personal' || input.owner_id !== space.owner_id)) throw new ApiError('FORBIDDEN');
    // A frozen space keeps its owner: only the end of their departure unfreezes it, and with another owner it would stay
    // closed to them. An owner who is back hands it on once it is unfrozen. Turning it into another kind is refused too.
    // The row is locked above, so a departure that commits meanwhile is seen. The answer does not say why.
    if (space.frozen_at !== null && input.owner_id !== space.owner_id) throw new ApiError('FORBIDDEN');
    const maxLevel = input.max_level === undefined ? space.max_level : input.max_level;
    const becomesOthersPersonal = space.awaiting_setup && input.kind === 'personal' && input.owner_id !== session.userId;
    if ((othersPersonal || becomesOthersPersonal) && maxLevel !== space.max_level) throw new ApiError('FORBIDDEN');
    // A higher lowest level for a frozen folder holds what it raises, with nobody to undo it: the workspace admin's only,
    // its owner's too. The same level or a lower one is anyone's who may save the folder (no level means public).
    // Its own query: level-ceiling-setting-passes-a-sync.patch names the select above line by line. That one locked the row.
    const floor = (await sql<{ classification: DataLevel | null }>`select classification from kb_spaces
      where tenant_id = ${session.tenantId} and id = ${space.id}`.execute(tx)).rows.at(0)?.classification;
    const raisesFrozenFloor = space.kind === 'personal' && space.frozen_at !== null
      && dataLevelRank[input.classification ?? 'public'] > dataLevelRank[floor ?? 'public'];
    if (raisesFrozenFloor && !await asApp(tx, () => isWorkspaceAdmin(tx))) {
      throw new ApiError('FORBIDDEN', '只有工作區管理員能調高已離開成員資料夾的最低等級。');
    }
    const ownerBack = raisesFrozenFloor && await asApp(tx, async () => (await sql`select from "member"
      where "organizationId" = ${session.tenantId} and "userId" = ${space.owner_id}`.execute(tx)).rows.length > 0);
    await sql`update kb_spaces set kind = ${input.kind}, channel_id = ${input.channel_id},
      owner_id = ${input.owner_id}, unit_id = ${input.kind === 'unit' ? input.unit_id ?? null : null},
      classification = ${input.classification ?? null}, max_level = ${maxLevel},
      awaiting_setup = false, updated_at = now()
      where tenant_id = ${session.tenantId} and id = ${space.id}`.execute(tx);
    // The space classification raises (or resets) every document's effective level: the higher of the
    // frontmatter declaration and the space setting.
    const docs = await asKbWriter(tx, session.userId, async () => {
      await sql`update kb_docs set data_level = (array['public','internal','confidential','secret'])[
          greatest(array_position(array['public','internal','confidential','secret'], declared_level),
            coalesce(array_position(array['public','internal','confidential','secret'],
              ${input.classification ?? null}::text), 0))], updated_at = now()
        where tenant_id = ${session.tenantId} and space_id = ${space.id}`.execute(tx);
      // `kept`: the highest level among the versions made in this space. Its owner reads those whatever their level (094),
      // and they keep their level when the document's own is lowered.
      return (await sql<{ id: string; data_level: DataLevel; kept: DataLevel }>`select d.id, d.data_level,
          (array['public','internal','confidential','secret'])[coalesce((select
            max(array_position(array['public','internal','confidential','secret'], r.declared_level)) from kb_revisions r
            where r.tenant_id = d.tenant_id and r.doc_id = d.id and r.space_id = d.space_id), 1)] as kept
        from kb_docs d where d.tenant_id = ${session.tenantId} and d.space_id = ${space.id}`.execute(tx)).rows;
    });
    // Someone's personal space with a max_level below its own floor, or below a document of a folder that waited (archived
    // and trashed ones too: the writer sees every row), is refused, and the transaction keeps the old setting.
    if (input.kind === 'personal' && maxLevel !== null
      && [input.classification ?? 'public', ...(space.awaiting_setup ? docs.map((doc) => doc.data_level) : [])]
        .some((level) => dataLevelRank[level] > dataLevelRank[maxLevel])) throw new CeilingBelowDocs();
    // A folder that becomes someone's personal space can hold nothing above what their tier may read, versions made there
    // included, a custom max_level or not. A personal space that keeps its owner is not asked again and allows nothing new.
    // A folder of notes that looks like theirs may hold more, but the look is only a name: handing that over is for the
    // workspace admin, who has to say so (`confirmAboveOwner`), and the audit record keeps it. The tier is read under the
    // membership lock taken above.
    const sameOwner = !space.awaiting_setup && space.kind === 'personal' && space.owner_id === input.owner_id;
    let aboveOwner = false;
    if (input.kind === 'personal' && !sameOwner) {
      // Only to a member: who is none has no tier, so later documents would come in at any level, and all of them would
      // be theirs to read on the day they join. A space whose owner has left keeps them, as before.
      const isMember = await asApp(tx, async () => (await sql`select from "member"
        where "organizationId" = ${session.tenantId} and "userId" = ${input.owner_id}`.execute(tx)).rows.length > 0);
      if (!isMember) throw new ApiError('CONFLICT', '這個人不是工作區的成員，請重新選擇。');
      const { tier, admin } = await asApp(tx, async () => ({ admin: await isWorkspaceAdmin(tx),
        tier: (await sql<{ tier: keyof typeof tierDataCeiling }>`select tier from member_tiers
          where tenant_id = ${session.tenantId} and user_id = ${input.owner_id}`.execute(tx)).rows.at(0)?.tier }));
      const ownerCeiling = tier ? tierDataCeiling[tier] : 'public';
      aboveOwner = [input.classification ?? 'public', ...docs.flatMap((doc) => [doc.data_level, doc.kept])]
        .some((level) => dataLevelRank[level] > dataLevelRank[ownerCeiling]);
      const handedOver = ownNotes && admin && confirmAboveOwner;
      if (aboveOwner && !handedOver) throw new AboveNewOwner();
      // What was confirmed: the documents that are here now stay readable to this owner. What comes later is not covered.
      if (aboveOwner) await asApp(tx, () => sql`select br_kb_allow_owner(${space.id})`.execute(tx));
    }
    // The kind, the project, the owner or the ceiling may have changed: mark every document of the space again, both ways.
    const marked = await asKbWriter(tx, session.userId, async () => ({
      ceiling: (await sql<{ level: DataLevel | null }>`select br_kb_recheck_held(${space.id}) as level`.execute(tx)).rows[0].level,
      docs: (await sql<{ held: boolean; newly_held: boolean }>`select held, held and held_since = now() as newly_held
        from kb_docs where tenant_id = ${session.tenantId} and space_id = ${space.id}`.execute(tx)).rows,
    }));
    // A setting that would hold a document people read now is refused. A folder that waited had no reader yet: its
    // documents above the ceiling are held, and the save stands. Outside personal spaces the floor stays within the ceiling.
    // A personal space that is frozen because its owner left has no reader either: a higher floor holds what it raises,
    // which is then not in the owner's export any more, and the save stands. Here, whether the owner is a member again is not
    // asked: a frozen space has no reader, as br_kb_can_read and br_kb_user_can_read ask for frozen_at is null. The kind
    // and the owner are asked again here, though a frozen space keeps both (above): they stay as guards of their own.
    // The sync (indexCommit) does ask whether the owner is a member again, because there it measures files by their tier.
    const ownerLeft = input.kind === 'personal' && sameOwner && space.frozen_at !== null;
    if ((!space.awaiting_setup && !ownerLeft && marked.docs.some((doc) => doc.newly_held)) || (input.kind !== 'personal'
      && (marked.ceiling === null || dataLevelRank[input.classification ?? 'public'] > dataLevelRank[marked.ceiling]))) {
      throw new CeilingBelowDocs();
    }
    return { spaceId: space.id, maxLevel, docIds: docs.map((doc) => doc.id), firstSetup: space.awaiting_setup, looksPersonal, aboveOwner,
      heldCount: marked.docs.filter((doc) => doc.held).length, ownerLeft: space.frozen_at !== null,
      raisedFrozenFloor: raisesFrozenFloor ? { ownerBack } : null };
  }

  async listSpaces(session: DbSession, sourceId: string) {
    const rows = (await withKb(this.db, session, async (tx) => await sql<{
      source_id: string; folder: string; kind: string; channel_id: string | null; owner_id: string | null;
      unit_id: string | null; classification: DataLevel | null; max_level: DataLevel | null; awaiting_setup: boolean;
    }>`select ${sourceId} as source_id, folder, kind, channel_id, owner_id, unit_id, classification, max_level, awaiting_setup
      from kb_spaces
      where tenant_id = ${session.tenantId} and source_id = ${sourceId} order by folder`.execute(tx))).rows;
    const { counts, members } = await withSession(this.db, session, async (tx) => ({
      counts: new Map((await sql<{ folder: string; doc_count: string }>`select folder, doc_count::text
        from br_kb_setup_folders(${sourceId})`.execute(tx)).rows.map((row) => [row.folder, Number(row.doc_count)])),
      members: rows.some((row) => row.awaiting_setup) ? await membersForFolders(tx, session.tenantId) : [],
    }));
    return rows.map((row) => {
      const owner = row.awaiting_setup ? folderOwner(row.folder, members) : null;
      return {
        source_id: row.source_id, folder: row.folder, kind: row.kind as PortKbSpace['kind'],
        channel_id: row.channel_id, owner_id: row.owner_id, unit_id: row.unit_id, classification: row.classification,
        max_level: row.max_level, awaiting_setup: row.awaiting_setup,
        ...(owner && { doc_count: counts.get(row.folder) ?? 0, looks_personal: owner.looksPersonal,
          suggested_owner_id: owner.ownerId }),
      };
    });
  }

  // ---- Sync runs --------------------------------------------------------------------------------
  /** Creates runs for due sources and moves runs whose Bridge went offline to waiting_bridge (and back). */
  async sweep(onlineSecs = 15) {
    let tenants: string[];
    try {
      tenants = (await sql<{ tenant_id: string }>`select br_kb_tenants() as tenant_id`.execute(this.sync.syncDb)).rows
        .map((row) => row.tenant_id);
    } catch {
      return;
    }
    for (const tenantId of tenants) {
      try {
        await this.sweepTenant(tenantId, onlineSecs);
      } catch (error) {
        this.log('[kb] sweep failed for a tenant: ' + (error instanceof Error ? error.message : 'unknown'));
      }
    }
  }

  private async sweepTenant(tenantId: string, onlineSecs: number) {
    const touched = await withKbSync(this.db, tenantId, async (tx) => {
      await sql`update kb_sync_runs r set status = 'waiting_bridge', bridge_id = null, lease_until = null
        from kb_sources s where s.tenant_id = r.tenant_id and s.id = r.source_id
        and r.status in ('queued', 'running') and (r.status = 'running' and r.lease_until < now()
          or not br_kb_bridge_online(s.sync_user_id, ${onlineSecs}))`.execute(tx);
      // A waiting run whose Bridge came back is queued again.
      await sql`update kb_sync_runs r set status = 'queued'
        from kb_sources s where s.tenant_id = r.tenant_id and s.id = r.source_id
        and r.status = 'waiting_bridge' and br_kb_bridge_online(s.sync_user_id, ${onlineSecs})`.execute(tx);
      // Due sources: every interval, one run (queued when the sync user has a Bridge online).
      const due = (await sql<{ id: string; sync_user_id: string }>`select s.id, s.sync_user_id from kb_sources s
        where s.tenant_id = ${tenantId} and s.canonical = 'github'
        and not exists (select from kb_sync_runs r where r.tenant_id = s.tenant_id
          and r.source_id = s.id and r.status in ('queued', 'waiting_bridge', 'running'))
        and (s.head_commit is null or s.last_synced_at is null
          or s.last_synced_at < now() - make_interval(mins => s.interval_minutes))
        -- A failed run also counts as an attempt: without it a source that never synced (repo gone, not on the
        -- Bridge's --kb-repo list) was queued again on every sweep, piling up failed runs. how long it
        -- waits depends on why it failed; lasting causes wait the whole interval (kbRetryMinutes).
        and not exists (select from kb_sync_runs r where r.tenant_id = s.tenant_id and r.source_id = s.id
          and r.status = 'failed' and r.finished_at > now() - make_interval(mins => least(s.interval_minutes,
            case r.error_kind when 'network' then ${kbRetryMinutes.network} when 'other' then ${kbRetryMinutes.other}
              else s.interval_minutes end)))`.execute(tx)).rows;
      for (const source of due) {
        const online = (await sql<{ online: boolean }>`select br_kb_bridge_online(${source.sync_user_id}, ${onlineSecs}) as online`
          .execute(tx)).rows[0].online;
        await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status)
          values (${id('kbr_')}, ${tenantId}, ${source.id}, 'schedule', ${online ? 'queued' : 'waiting_bridge'})`.execute(tx);
      }
      return (await sql<{ id: string }>`select id from kb_sources where tenant_id = ${tenantId}
        and exists (select from kb_sync_runs r where r.tenant_id = kb_sources.tenant_id and r.source_id = kb_sources.id
          and r.status in ('queued', 'waiting_bridge', 'running'))`.execute(tx)).rows;
    });
    if (touched.length > 0) await this.refreshSourceStatus(tenantId, touched.map((row) => row.id));
    await this.queueReleased(tenantId);
  }

  /** Documents that fit their space again lost their vectors when they were held: their sources are indexed again. The
   *  mark is cleared after the queue took the work, and only if the document was not released anew meanwhile. */
  private async queueReleased(tenantId: string) {
    if (!this.onSynced) return;
    const due = await withKbSync(this.db, tenantId, async (tx) => (await sql<{ id: string; source_id: string; due: string }>`
      select id, source_id, index_due_at::text as due from kb_docs
      where tenant_id = ${tenantId} and index_due_at is not null order by id limit 5000`.execute(tx)).rows);
    if (due.length === 0) return;
    for (const sourceId of new Set(due.map((doc) => doc.source_id))) await this.onSynced(tenantId, sourceId);
    await withKbSync(this.db, tenantId, async (tx) => sql`update kb_docs d set index_due_at = null
      from unnest(${due.map((doc) => doc.id)}::text[], ${due.map((doc) => doc.due)}::text[]) as done(id, due)
      where d.tenant_id = ${tenantId} and d.id = done.id and d.index_due_at = done.due::timestamptz`.execute(tx));
  }

  async triggerSync(session: DbSession, sourceId: string, trigger: 'manual' | 'import',
    record: RecordChange<'queued' | 'waiting_bridge'>): Promise<'queued' | 'waiting_bridge' | 'busy' | 'imported' | null> {
    return this.withCoreWrite(session, async (tx) => {
      const result = await asKbWriter(tx, session.userId, async () => {
        const source = (await sql<{ sync_user_id: string; canonical: string }>`select sync_user_id, canonical
          from kb_sources where tenant_id = ${session.tenantId} and id = ${sourceId} for update`.execute(tx)).rows.at(0);
        if (!source) return null;
        if (source.canonical === 'postgres') return 'imported' as const;
        const busy = (await sql<{ id: string }>`select id from kb_sync_runs where tenant_id = ${session.tenantId}
          and source_id = ${sourceId} and status in ('queued', 'waiting_bridge', 'running')`.execute(tx)).rows.at(0);
        if (busy) return 'busy' as const;
        const online = (await sql<{ online: boolean }>`select br_kb_bridge_online(${source.sync_user_id}, 15) as online`
          .execute(tx)).rows[0].online;
        const status = online ? 'queued' : 'waiting_bridge';
        await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status, requested_by)
          values (${id('kbr_')}, ${session.tenantId}, ${sourceId}, ${trigger}, ${status}, ${session.userId})`.execute(tx);
        await this.writeSourceStatus(tx, session.tenantId, [sourceId]);
        return status;
      });
      if (result === 'queued' || result === 'waiting_bridge') await asApp(tx, () => record(tx, result));
      return result;
    });
  }

  /** Mirrors run state onto kb_sources.status for the source list. */
  private async refreshSourceStatus(tenantId: string, sourceIds: readonly string[]) {
    if (sourceIds.length === 0) return;
    await withKbSync(this.db, tenantId, (tx) => this.writeSourceStatus(tx, tenantId, sourceIds));
  }

  private async writeSourceStatus(tx: DbTransaction, tenantId: string, sourceIds: readonly string[]) {
    await sql`update kb_sources s set status = coalesce((
        select case r.status when 'running' then 'syncing' when 'succeeded' then 'idle' else r.status end
        from kb_sync_runs r where r.tenant_id = s.tenant_id and r.source_id = s.id
        order by r.created_at desc, r.id desc limit 1), 'idle'),
      last_error = (select r.error_kind from kb_sync_runs r where r.tenant_id = s.tenant_id and r.source_id = s.id
        order by r.created_at desc limit 1)
      where s.tenant_id = ${tenantId} and s.id = any(${[...sourceIds]}::text[])`.execute(tx);
  }

  /** The Bridge claims its owner's oldest queued run. Returns the job, or null when nothing to do. */
  async claim(session: DbSession, bridgeId: string, exclude: readonly string[] = []): Promise<{
    run_id: string; source_id: string; repo: string; branch: string; base_commit: string | null; exclude: string[];
    resend_all: boolean; import: boolean;
  } | null> {
    return withKbSync(this.db, session.tenantId, async (tx) => {
      const run = (await sql<{ id: string; source_id: string; repo: string; branch: string; sync_user_id: string;
        base_commit: string | null; resend_all: boolean; is_import: boolean }>`
        select r.id, r.source_id, s.repo, s.branch, s.sync_user_id, (r.trigger = 'import') as is_import,
          -- the import reads every file (no base), whatever was synced before.
          case when r.trigger = 'import' then null else s.head_commit end as base_commit,
          not (s.exclude_applied <@ ${[...exclude]}::text[]) as resend_all
        from kb_sync_runs r join kb_sources s on s.tenant_id = r.tenant_id and s.id = r.source_id
        where r.tenant_id = ${session.tenantId} and r.status = 'queued' and s.sync_user_id = ${session.userId}
          and br_kb_is_core(s.sync_user_id) and s.canonical = 'github'
        order by r.created_at, r.id limit 1 for update of r skip locked`.execute(tx)).rows
        .at(0);
      if (!run) return null;
      await sql`update kb_sync_runs set status = 'running', bridge_id = ${bridgeId},
        lease_until = now() + interval '10 minutes', started_at = now(),
        base_commit = ${run.base_commit}, head_commit = null, exclude = ${[...exclude]}::text[]
        where tenant_id = ${session.tenantId} and id = ${run.id}`.execute(tx);
      await sql`delete from kb_sync_batches where tenant_id = ${session.tenantId} and run_id = ${run.id}`.execute(tx);
      return { run_id: run.id, source_id: run.source_id, repo: run.repo, branch: run.branch, base_commit: run.base_commit,
        exclude: [...exclude], resend_all: run.base_commit !== null && run.resend_all, import: run.is_import };
    });
  }

  async applyChanges(session: DbSession, bridgeId: string, runId: string, headCommit: string, changes: readonly KbChange[],
    filtered: readonly string[] = []) {
    return withKbSync(this.db, session.tenantId, async (tx) => {
      const syncRun = await this.activeRun(tx, session, bridgeId, runId);
      if (!syncRun || (syncRun.head_commit && syncRun.head_commit !== headCommit)) return null;
      const payload = JSON.stringify(changes);
      const digest = createHash('sha256').update(payload).digest('hex');
      await sql`insert into kb_sync_batches (tenant_id, run_id, digest, changes)
        values (${session.tenantId}, ${runId}, ${digest}, ${payload}::jsonb) on conflict do nothing`.execute(tx);
      await sql`update kb_sync_runs set head_commit = ${headCommit}, lease_until = now() + interval '10 minutes',
          exclude = array(select distinct p from unnest(exclude || ${[...filtered]}::text[]) p order by p)
        where tenant_id = ${session.tenantId} and id = ${runId}`.execute(tx);
      return changes.length;
    });
  }

  /** `anyTier`: also a run whose person left the core tier. Only to end it; the caller checks before anything is written. */
  private async activeRun(tx: DbTransaction, session: DbSession, bridgeId: string, runId: string, anyTier = false) {
    return (await sql<{ source_id: string; head_commit: string | null; exclude: string[]; trigger: string; requested_by: string | null }>`
      select r.source_id, r.head_commit, r.exclude, r.trigger, r.requested_by from kb_sync_runs r join kb_sources s
        on r.tenant_id = s.tenant_id and r.source_id = s.id
      where r.tenant_id = ${session.tenantId} and r.id = ${runId} and r.status = 'running'
        and r.bridge_id = ${bridgeId} and r.lease_until > now() and s.sync_user_id = ${session.userId}
        and (${anyTier}::boolean or br_kb_is_core(s.sync_user_id)) and s.canonical = 'github'
        and (r.base_commit is not distinct from s.head_commit or (r.trigger = 'import' and r.base_commit is null))
      for update of r, s`.execute(tx)).rows.at(0);
  }

  /** The files of an import, read and parsed before the lock that every change to the members waits for. Asks what
   *  activeRun asks, without its row locks, and finds nothing for any other run. Only work done early: under the locks
   *  the run and the people are asked again, and so is whether these are still the batches. */
  private async readAhead(session: DbSession, bridgeId: string, runId: string, headCommit: string) {
    const batches = await withKbSync(this.db, session.tenantId, async (tx) => (await sql<{ digest: string; changes: KbChange[] }>`
      select b.digest, b.changes from kb_sync_batches b
        join kb_sync_runs r on r.tenant_id = b.tenant_id and r.id = b.run_id
        join kb_sources s on s.tenant_id = r.tenant_id and s.id = r.source_id
      where b.tenant_id = ${session.tenantId} and b.run_id = ${runId} and r.trigger = 'import' and r.status = 'running'
        and r.bridge_id = ${bridgeId} and r.lease_until > now() and r.head_commit = ${headCommit}
        and s.sync_user_id = ${session.userId} and br_kb_is_core(s.sync_user_id) and s.canonical = 'github'
        and r.base_commit is null
      order by b.received_at, b.digest`.execute(tx)).rows);
    const changes = batches.flatMap((batch) => batch.changes);
    await parseAhead(changes);
    return { digests: batches.map((batch) => batch.digest), changes };
  }

  /** Takes the lock of every tier change and removal before any row, as requireCoreNow does, when the run is an import.
   *  The trigger of a run never changes, so it is read without a lock. */
  private async lockForImport(tx: DbTransaction, tenantId: string, runId: string) {
    const importing = (await sql`select from kb_sync_runs where tenant_id = ${tenantId} and id = ${runId}
      and trigger = 'import'`.execute(tx)).rows.length > 0;
    if (importing) await lockMembership(tx, tenantId);
    return importing;
  }

  /** Every change the Bridge sent for this run, in order. A batch is kept under the hash of its content, and a run that is
   *  claimed again loses its batches. Where the hashes are those of `ahead` in the same order, so are the changes; otherwise
   *  they are read again. */
  private async batchedChanges(tx: DbTransaction, tenantId: string, runId: string,
    ahead: { digests: readonly string[]; changes: readonly KbChange[] } | null): Promise<readonly KbChange[]> {
    if (ahead) {
      const digests = (await sql<{ digest: string }>`select digest from kb_sync_batches
        where tenant_id = ${tenantId} and run_id = ${runId} order by received_at, digest`.execute(tx)).rows.map((row) => row.digest);
      if (digests.join() === ahead.digests.join()) return ahead.changes;
    }
    return (await sql<{ changes: KbChange[] }>`select changes from kb_sync_batches
      where tenant_id = ${tenantId} and run_id = ${runId}
      order by received_at, digest`.execute(tx)).rows.flatMap((row) => row.changes);
  }

  /** Whether the person whose Bridge brings the import and the one who asked for it both have the tier and the permission
   *  now. Holds until commit (lockForImport). Tiers first: they are already true while a change is still on its way to the
   *  permission service. Throws when the permission cannot be told. */
  private async mayImport(tx: DbTransaction, session: DbSession, requestedBy: string | null) {
    if (requestedBy === null) return false;
    const core = (await sql<{ ok: boolean }>`select br_kb_is_core(${session.userId}) and br_kb_is_core(${requestedBy}) as ok`
      .execute(tx)).rows.at(0)?.ok;
    if (core !== true) return false;
    const people = new Set([session.userId, requestedBy]);
    return asApp(tx, async () => {
      for (const userId of people) {
        if (!await this.sync.check(tx, { tenantId: session.tenantId, userId }, 'manage_knowledge')) return false;
      }
      return true;
    });
  }

  private async indexCommit(tx: DbTransaction, session: DbSession, runId: string, run: { source_id: string; trigger: string },
    headCommit: string, changes: readonly KbChange[]) {
    const pending: { type: 'kb_space' | 'kb_doc'; id: string }[] = [];
    let upserted = 0, deleted = 0, renamed = 0, unresolvedShares = 0;
    const unresolved: KbUnresolvedShares[] = [];
    const newFolders: string[] = [];
    const spaceInfo = new Map<string, { kind: string; owner_id: string | null; frozen: boolean }>();
    // Frozen: its owner has left. A member who has no tier now is not that; their space takes no file above its ceiling.
    // Unlike saveSpace, which asks whether the owner is a member again only to know whom to tell, this measures files by
    // it: an owner who is back while frozen_at is still set is measured by their tier, the safer of the two.
    const infoOf = async (space: string) => {
      const known = spaceInfo.get(space);
      if (known) return known;
      const row = (await sql<{ kind: string; owner_id: string | null; frozen: boolean }>`select kind, owner_id,
          (frozen_at is not null and not br_kb_is_member(owner_id)) as frozen
        from kb_spaces where tenant_id = ${session.tenantId} and id = ${space}`.execute(tx)).rows[0];
      spaceInfo.set(space, row);
      return row;
    };
    let aboveOwner = 0;
    const ceilings = new Map<string, DataLevel | null>();
    const ceilingOf = async (space: string) => {
      if (ceilings.has(space)) return ceilings.get(space) ?? null;
      const ceiling = await asApp(tx, async () => (await sql<{ ceiling: DataLevel | null }>`select
        br_kb_space_ceiling(${session.tenantId}, ${space}) as ceiling`.execute(tx)).rows[0].ceiling);
      ceilings.set(space, ceiling);
      return ceiling;
    };
    const affectedKeys = new Set<string>();
    const folders = new Set<string>();
    for (const change of changes) {
      const path = change.path;
      folders.add(path.includes('/') ? path.slice(0, path.indexOf('/')) : '');
      if (change.op === 'rename') affectedKeys.add(fileKey(change.from));
      affectedKeys.add(fileKey(path));
    }
    // Every folder of the source is locked until commit, in id order and before any document, as saveSpace does: whose
    // space it is and its ceiling, read below, are those the files are written under. A change of a folder's settings or of
    // its owner's tier waits for this sync, or this sync for it, and they never wait for each other.
    const spaceIds = new Map((await sql<{ id: string; folder: string }>`select id, folder from kb_spaces
      where tenant_id = ${session.tenantId} and source_id = ${run.source_id}
      order by id for share`.execute(tx)).rows.map((row) => [row.folder, row.id]));
    for (const folder of folders) {
      if (!spaceIds.has(folder)) {
        const created = spaceId();
        await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
          values (${created}, ${session.tenantId}, ${run.source_id}, ${folder}, 'tenant', 'secret', true)`.execute(tx);
        newFolders.push(folder);
        spaceIds.set(folder, created);
        pending.push({ type: 'kb_space', id: created });
      }
    }
    // A sync asks and writes file by file. An import is every file of the source: what it needs to know is read once for
    // all of them, and the files are written many at a time.
    const importing = run.trigger === 'import';
    if (importing) await parseAhead(changes);
    const stored = importing ? await storedDocs(tx, session.tenantId, run.source_id) : null;
    const names = importing ? await shareNames(tx, changes.flatMap((change) => parsedAhead.get(change) ?? [])) : null;
    const spaceLevels = importing ? new Map((await sql<{ id: string; classification: DataLevel | null }>`select id, classification
      from kb_spaces where tenant_id = ${session.tenantId} and id = any(${[...spaceIds.values()]}::text[])`.execute(tx)).rows
      .map((row) => [row.id, row.classification])) : null;
    // The paths an import has asked about or removed. What was there at the start answers for a path once; after that a
    // file of this import may have changed it.
    const touched = new Set<string>();
    const docAt = async (path: string): Promise<(StoredDoc & { title?: string; body?: string }) | undefined> => {
      if (stored && !touched.has(path)) {
        touched.add(path);
        return stored.get(path);
      }
      return (await sql<StoredDoc & { title: string; body: string }>`
        select id, space_id, unresolved_share, rev, title, body, declared_level, data_level from kb_docs
        where tenant_id = ${session.tenantId} and source_id = ${run.source_id} and path = ${path}`.execute(tx)).rows.at(0);
    };
    const addFolders = async (path: string, space: string) => {
      for (const folderPath of folderPrefixes(path)) {
        await sql`insert into kb_folders (id, tenant_id, source_id, space_id, path)
          values (${folderId()}, ${session.tenantId}, ${run.source_id}, ${space}, ${folderPath})
          on conflict (tenant_id, source_id, path) do nothing`.execute(tx);
      }
    };
    const waiting: ImportedDoc[] = [];
    let waitingChars = 0;
    const foldersWritten = new Set<string>();
    const writeWaiting = async () => {
      if (waiting.length === 0) return;
      const newPaths = new Map(waiting.flatMap((doc) => folderPrefixes(doc.path).map((path) => [path, doc.space] as const))
        .filter(([path]) => !foldersWritten.has(path)));
      await writeImported(tx, { tenantId: session.tenantId, sourceId: run.source_id, runId, headCommit }, waiting,
        [...newPaths].map(([path, space]) => ({ id: folderId(), space, path })));
      for (const path of newPaths.keys()) foldersWritten.add(path);
      waiting.length = 0;
      waitingChars = 0;
    };
    for (const change of changes) {
      if (turnDue()) await takeTurn();
      // A path that comes again, a rename and a delete are about what is in the database, so what waits goes there first.
      if (change.op !== 'upsert' || touched.has(change.path) || waiting.length >= 200
        || waitingChars + change.content.length > 1_000_000) {
        await writeWaiting();
      }
      if (change.op === 'delete') {
        touched.add(change.path);
        if (await this.deleteDoc(tx, session.tenantId, run.source_id, change.path, pending)) deleted++;
        continue;
      }
      const parsed = parsedAhead.get(change) ?? parseDoc(change.path, change.content);
      const folder = change.path.includes('/') ? change.path.slice(0, change.path.indexOf('/')) : '';
      const space = spaceIds.get(folder);
      if (!space) throw new Error('Knowledge space is missing');
      const info = await infoOf(space);
      const resolved = parsed.share.length === 0 || info.frozen ? [] : names ? sharesOf(parsed.share, names)
        : (await sql<{ entry: string; subject: string; subject_id: string }>`
        select entry, subject, subject_id from br_kb_resolve_share(${parsed.share}::text[])`.execute(tx)).rows;
      const matched = new Set(resolved.map((row) => row.entry));
      const missing = info.frozen ? [] : [...new Set(parsed.share.filter((entry) => !matched.has(entry)))].slice(0, 50);
      const spaceLevel = spaceLevels ? spaceLevels.get(space)
        : (await sql<{ classification: DataLevel | null }>`select classification from kb_spaces
        where tenant_id = ${session.tenantId} and id = ${space}`.execute(tx)).rows[0].classification;
      const level = maxData(parsed.declared, spaceLevel ?? 'public');
      // Its owner reads everything in a personal space, so a file above what their tier may read now is left out and the
      // rest is written. The run keeps only how many. A document already there keeps its text and title, but what the file
      // now takes away from its readers is applied. A frozen space has no member to read it; its files go on as before.
      let above = false;
      if (info.kind === 'personal' && !info.frozen) {
        const ceiling = await ceilingOf(space);
        above = ceiling === null || dataLevelRank[level] > dataLevelRank[ceiling];
      }
      let existing = await docAt(change.path);
      if (change.op === 'rename') {
        renamed++;
        const from = await docAt(change.from);
        if (above && !existing && from?.space_id === space) {
          // The same document under its new name. From another space it goes: left there its readers would keep it, and
          // moved here its owner would get it.
          await sql`update kb_docs set path = ${change.path} where tenant_id = ${session.tenantId} and id = ${from.id}`.execute(tx);
          await addFolders(change.path, space);
          existing = from;
        } else {
          await this.deleteDoc(tx, session.tenantId, run.source_id, change.from, pending);
          deleted++;
        }
      }
      if (above) {
        aboveOwner++;
        if (existing) {
          await this.tightenDoc(tx, session.tenantId, existing,
            { declared: parsed.declared, level, archived: parsed.archived, shares: resolved });
          pending.push({ type: 'kb_doc', id: existing.id });
        }
        continue;
      }
      const doc = existing?.id ?? id('kbd_');
      pending.push({ type: 'kb_doc', id: doc });
      upserted++;
      unresolvedShares += missing.length;
      if (missing.length > 0) {
        const before = new Set(existing?.unresolved_share ?? []);
        unresolved.push({ doc_id: doc, path: change.path, names: missing, owner_id: info.kind === 'personal' ? info.owner_id : null,
          new: missing.some((name) => !before.has(name)) });
      }
      if (importing) {
        waiting.push({ id: doc, isNew: !existing, rev: (existing?.rev ?? 0) + 1, path: change.path, space, level, parsed, missing,
          shares: resolved, author: change.author ?? null, authoredAt: change.authored_at ?? null });
        waitingChars += change.content.length;
        continue;
      }
      await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level,
          data_level, archived, headings, share, commit, seen_run, unresolved_share)
        values (${doc}, ${session.tenantId}, ${run.source_id}, ${space}, ${change.path}, ${parsed.title},
          ${parsed.body}, ${parsed.declared}, ${level}, ${parsed.archived}, ${JSON.stringify(parsed.headings)}::jsonb,
          ${JSON.stringify(parsed.share)}::jsonb, ${headCommit}, ${runId}, ${missing}::text[])
        on conflict (tenant_id, source_id, path) do update set space_id = excluded.space_id, title = excluded.title,
          body = excluded.body, declared_level = excluded.declared_level, data_level = excluded.data_level,
          archived = excluded.archived, headings = excluded.headings, share = excluded.share,
          commit = excluded.commit, seen_run = excluded.seen_run, unresolved_share = excluded.unresolved_share,
          updated_at = now()`.execute(tx);
      if (existing?.title !== parsed.title || existing.body !== parsed.body) {
        const rev = (existing?.rev ?? 0) + 1;
        await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, author_name, authored_at, commit)
          values (${session.tenantId}, ${doc}, ${rev}, ${change.path}, ${parsed.title}, ${parsed.body},
            'sync', ${change.author ?? null}, ${change.authored_at ?? sql`now()`}, ${headCommit})`
          .execute(tx);
        // The links are those of this text only: the old ones go now, and LinkBackfill works out the new ones. A file with
        // the text it had keeps its links, because without a new version nothing would work them out again.
        await sql`update kb_docs set rev = ${rev} where tenant_id = ${session.tenantId} and id = ${doc}`.execute(tx);
        await sql`delete from kb_links where tenant_id = ${session.tenantId} and from_doc_id = ${doc}`.execute(tx);
      }
      await addFolders(change.path, space);
      await sql`delete from kb_doc_shares where tenant_id = ${session.tenantId} and doc_id = ${doc} and via = 'sync'`.execute(tx);
      for (const row of resolved) {
        await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
          values (${session.tenantId}, ${doc}, ${row.subject}, ${row.subject_id}) on conflict do nothing`.execute(tx);
      }
    }
    await writeWaiting();
    // Re-resolve links that point at renamed, created or deleted files (by file-name key), in the documents that keep theirs.
    const docs = (await sql<{ id: string; path: string }>`select id, path from kb_docs
      where tenant_id = ${session.tenantId} and source_id = ${run.source_id}`.execute(tx)).rows;
    const targetOf = await linkTargets(docs);
    const openLinks = (await sql<{ from_doc_id: string; ord: number; target_key: string; to_doc_id: string | null }>`
      select l.from_doc_id, l.ord, l.target_key, l.to_doc_id from kb_links l join kb_docs d
      on d.tenant_id = l.tenant_id and d.id = l.from_doc_id
      where l.tenant_id = ${session.tenantId} and d.source_id = ${run.source_id}
        and (l.to_doc_id is null or l.target_key = any(${[...affectedKeys]}::text[]))`.execute(tx)).rows;
    await retargetLinks(tx, session.tenantId, openLinks, targetOf);
    // A held document's path is not stored with the run, and nobody is told about its shares.
    const held = new Set(unresolved.length === 0 ? [] : (await sql<{ id: string }>`select id from kb_docs
      where tenant_id = ${session.tenantId} and held and id = any(${unresolved.map((item) => item.doc_id)}::text[])`.execute(tx)).rows
      .map((row) => row.id));
    const told = unresolved.filter((item) => !held.has(item.doc_id));
    const forCore = told.slice(0, 200).map((item) => ({ doc_id: item.doc_id, path: item.path, names: item.names }));
    await sql`update kb_sync_runs set upserted = ${upserted}, deleted = ${deleted},
      renamed = ${renamed}, unresolved_shares = ${unresolvedShares}, unresolved_share_list = ${JSON.stringify(forCore)}::jsonb,
      new_folders = ${newFolders.slice(0, 200)}::text[]
      where tenant_id = ${session.tenantId} and id = ${runId}`.execute(tx);
    return { pending, unresolved: told, aboveOwner };
  }

  async complete(session: DbSession, bridgeId: string, runId: string,
    status: 'succeeded' | 'failed', headCommit: string | null, errorKind: string | null, skipped = 0) {
    const finish = (full: boolean) => withKbSync(this.db, session.tenantId, async (tx) => {
      const importing = await this.lockForImport(tx, session.tenantId, runId);
      const run = await this.activeRun(tx, session, bridgeId, runId, importing);
      if (!run || (status === 'succeeded' && (!headCommit || run.head_commit !== headCommit))) return null;
      let outcome = full ? 'failed' as const : status, kind = full ? 'workspace_full' : errorKind;
      let pending: { type: 'kb_space' | 'kb_doc'; id: string }[] = [];
      let unresolved: KbUnresolvedShares[] = [];
      const changes = outcome === 'succeeded' ? await this.batchedChanges(tx, session.tenantId, runId, importing ? ahead : null) : [];
      if (outcome === 'succeeded' && run.trigger === 'import') {
        if (skipped > 0) [outcome, kind] = ['failed', 'import_incomplete'];
        else if (!changes.some((change) => change.op !== 'delete')) [outcome, kind] = ['failed', 'import_empty'];
        // Ended as failed, not left running: the next import is asked for by someone who may.
        else if (!await this.mayImport(tx, session, run.requested_by)) [outcome, kind] = ['failed', 'other'];
      }
      let left = skipped;
      if (outcome === 'succeeded' && headCommit) {
        if (importing) await sql`savepoint before_import`.execute(tx);
        const indexed = await this.indexCommit(tx, session, runId, run, headCommit, changes);
        left += indexed.aboveOwner;
        if (importing && indexed.aboveOwner > 0) {
          // An import takes every file or none: what it leaves out would be removed below for good.
          await sql`rollback to savepoint before_import`.execute(tx);
          [outcome, kind] = ['failed', 'import_above_owner_level'];
        } else {
          ({ pending, unresolved } = indexed);
          if (indexed.aboveOwner > 0) kind = 'above_owner_level';
        }
      }
      if (outcome === 'succeeded' && headCommit) {
        const exclude = run.exclude;
        const stored = (await sql<{ path: string }>`select path from kb_docs where tenant_id = ${session.tenantId}
          and source_id = ${run.source_id}`.execute(tx)).rows;
        for (const { path } of stored.filter((row) => isAiExcluded(row.path, exclude))) {
          await this.deleteDoc(tx, session.tenantId, run.source_id, path, pending);
        }
        if (run.trigger === 'import') {
          const gone = (await sql<{ path: string }>`select path from kb_docs where tenant_id = ${session.tenantId}
            and source_id = ${run.source_id} and seen_run is distinct from ${runId}`.execute(tx)).rows;
          for (const { path } of gone) await this.deleteDoc(tx, session.tenantId, run.source_id, path, pending);
        } else {
          // While GitHub is the source, a folder lives only as long as a document sits in it.
          await sql`delete from kb_folders f where f.tenant_id = ${session.tenantId} and f.source_id = ${run.source_id}
            and not exists (select from kb_docs d where d.tenant_id = f.tenant_id and d.source_id = f.source_id
              and starts_with(d.path, f.path || '/'))`.execute(tx);
        }
        await sql`update kb_sources set head_commit = ${headCommit}, last_synced_at = now(), exclude_applied = ${exclude}::text[]
          where tenant_id = ${session.tenantId} and id = ${run.source_id}`.execute(tx);
        if (run.trigger === 'import') {
          await sql`update kb_sources set canonical = 'postgres', imported_at = now(), imported_commit = ${headCommit},
            updated_at = now() where tenant_id = ${session.tenantId} and id = ${run.source_id}`.execute(tx);
        }
        await this.tryLinksAgain(tx, session.tenantId, runId);
      }
      await sql`delete from kb_sync_batches where tenant_id = ${session.tenantId} and run_id = ${runId}`.execute(tx);
      await sql`update kb_sync_runs set status = ${outcome}, head_commit = ${headCommit}, error_kind = ${kind},
        skipped = ${left}, finished_at = now() where tenant_id = ${session.tenantId} and id = ${runId}`.execute(tx);
      const { onHeld } = this;
      if (onHeld && outcome === 'succeeded') {
        await asPerson(tx, session.userId, () => onHeld(tx, session.tenantId, session.userId));
      }
      // Last, and in the transaction of the documents: both are there or neither. It locks every touched object until
      // the commit.
      await asApp(tx, () => this.sync.markAllPending(tx, session.tenantId, pending));
      return { sourceId: run.source_id, outcome, pending, unresolved };
    });
    const ahead = status === 'succeeded' && headCommit && skipped === 0
      ? await this.readAhead(session, bridgeId, runId, headCommit) : null;
    let done: Awaited<ReturnType<typeof finish>>;
    try {
      done = await finish(false);
    } catch (problem) {
      if (uploadLimitOf(problem) !== 'UPLOAD_LIMIT_WORKSPACE') throw problem;
      // The workspace has no room (migration 184) and the whole sync was undone: no document or version of it stays.
      // Record why, so that the source shows it.
      done = await finish(true);
    }
    if (!done) return false;
    await this.pushMarked(session.tenantId, done.pending, syncPushMs);
    await this.refreshSourceStatus(session.tenantId, [done.sourceId]);
    if (done.unresolved.length > 0 && this.onUnresolvedShares) {
      try {
        const patterns = await this.patterns(session);
        const announce = done.unresolved.filter((item) => item.new && !isAiExcluded(item.path, patterns));
        if (announce.length > 0) await this.onUnresolvedShares(session.tenantId, announce);
      } catch {
        this.log('[kb] unresolved share notice failed');
      }
    }
    if (done.outcome === 'succeeded' && this.onSynced) {
      try {
        await this.onSynced(session.tenantId, done.sourceId);
      } catch {
        this.log('[kb] queueing the vector index failed; the next sync queues it again');
      }
    }
    return true;
  }

  /** While GitHub is the source nobody can ask for another try of links that failed, so every sync that goes through is
   *  one, also a sync without a change. The database says whether this run is one of such a source and still going on; an
   *  import has made its source another kind by now. The failures go when the links catch up with the text (193), so for
   *  the length of these two statements they do. Nobody else sees that: the locks and the transaction are still held. */
  private async tryLinksAgain(tx: DbTransaction, tenantId: string, runId: string) {
    const failed = (await sql<{ id: string; links_rev: number }>`select d.id, d.links_rev from kb_sync_runs r
        join kb_sources s on s.tenant_id = r.tenant_id and s.id = r.source_id and s.canonical = 'github'
        join kb_docs d on d.tenant_id = s.tenant_id and d.source_id = s.id and d.links_rev < d.rev
      where r.tenant_id = ${tenantId} and r.id = ${runId} and r.status = 'running'
        and exists (select from kb_link_attempts a where a.tenant_id = d.tenant_id and a.doc_id = d.id and a.kind = 'link'
          and a.failures > 0)
      order by d.id for update of d`.execute(tx)).rows;
    if (failed.length === 0) return;
    const ids = failed.map((doc) => doc.id);
    await sql`update kb_docs set links_rev = rev where tenant_id = ${tenantId} and id = any(${ids}::text[])`.execute(tx);
    await sql`update kb_docs d set links_rev = v.links_rev
      from unnest(${ids}::text[], ${failed.map((doc) => doc.links_rev)}::int[]) as v(id, links_rev)
      where d.tenant_id = ${tenantId} and d.id = v.id`.execute(tx);
  }

  /** A document whose file is now above what the owner of its personal space may read. Nothing of the file is written;
   *  only what narrows who reads the document: a higher level, shares the file no longer has, the archive. Both levels,
   *  since a later setting of the folder works the effective one out from the declared one again. */
  private async tightenDoc(tx: DbTransaction, tenantId: string, doc: { id: string; declared_level: DataLevel; data_level: DataLevel },
    file: { declared: DataLevel; level: DataLevel; archived: boolean; shares: readonly { subject: string; subject_id: string }[] }) {
    await sql`update kb_docs set declared_level = ${maxData(doc.declared_level, file.declared)},
        data_level = ${maxData(doc.data_level, file.level)}, archived = archived or ${file.archived}::boolean, updated_at = now()
      where tenant_id = ${tenantId} and id = ${doc.id}`.execute(tx);
    const kept = file.shares.map((share) => share.subject + ':' + share.subject_id);
    await sql`delete from kb_doc_shares where tenant_id = ${tenantId} and doc_id = ${doc.id} and via = 'sync'
      and not (subject || ':' || subject_id = any(${kept}::text[]))`.execute(tx);
  }

  /** Removes a document and its rows; links pointing at it stay unresolved until re-resolution. */
  private async deleteDoc(tx: DbTransaction, tenantId: string, sourceId: string, path: string,
    pending: { type: 'kb_space' | 'kb_doc'; id: string }[]) {
    const existing = (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId}
      and source_id = ${sourceId} and path = ${path}`.execute(tx)).rows.at(0);
    if (!existing) return false;
    await sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${existing.id}`.execute(tx);
    pending.push({ type: 'kb_doc', id: existing.id });
    return true;
  }

  /**
   * Publishes touched kb objects to OpenFGA through the AuthzSync pending queue: the version is bumped first
   * (a reader's checkSynced then fails closed until the push lands), the push reads the committed Postgres
   * state, and a failed push stays pending for the reconciler.
   */
  async pushSettings(tenantId: string, objects: readonly { type: 'kb_space' | 'kb_doc'; id: string }[]) {
    if (objects.length === 0) return;
    try {
      for (const object of objects) await this.sync.markPendingCommitted(tenantId, object);
      const confirmed = await this.sync.flush(tenantId, objects);
      if (!confirmed) this.log('[kb] authz push pending; the reconciler will retry');
    } catch {
      this.log('[kb] objects could not be marked as pending; nothing was pushed');
    }
  }

  /** After the commit of a change that marked all it touched: pushes that in the order it comes, a space before its
   *  documents, and starts no further object once `limitMs` has passed. What is left stays pending until the reconciler
   *  pushes it, and nobody reads a document that is pending. */
  private async pushMarked(tenantId: string, objects: readonly { type: 'kb_space' | 'kb_doc'; id: string }[], limitMs?: number) {
    if (!await this.sync.flush(tenantId, objects, limitMs)) this.log('[kb] authz push pending; the reconciler will retry');
  }

  /** Background sweep: due sources, offline Bridges, expired leases. */
  start(intervalMs = 5000) {
    this.timer = setInterval(() => { void this.sweep(); }, intervalMs);
    this.timer.unref();
  }
  stop() { clearInterval(this.timer); }
}

export type { KbSource };

