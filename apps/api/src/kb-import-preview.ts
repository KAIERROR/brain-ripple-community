import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import { checkLimits, kbPreviewTuples } from '@brain-ripple/authz';
import { kbImportMaxFolders, kbImportMaxGroups, kbImportPreviewCreate } from '@brain-ripple/contracts/kb';
import type {
  KbImportFolder, KbImportItem, KbImportItemKind, KbImportPreview, KbImportSetting, KbImportStaleReason,
} from '@brain-ripple/contracts/kb';
import type { Tier } from '@brain-ripple/contracts/members';
import { dataLevelRank, type DataLevel } from '@brain-ripple/contracts/policy';
import type { Audit } from './audit-port.ts';
import type { KbShare } from './authz.ts';
import type { AuthzSync } from './authz-sync.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { withSession } from './db.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import { ApiError } from './http.ts';
import { asApp, requireChannelInUse, requireProject, spaceSettingOf, withKb } from './kb.ts';
import type { FolderBatch, KbService, SavedSpace, SaveRefusal } from './kb.ts';
import { folderOwner } from './kb-folder-owner.ts';
import { suggestLevel } from './kb-import-suggest.ts';
import { emailDomain, sourceEmailHmac } from './kb-source-acl.ts';
import { maxData } from './orchestration.ts';

type Db = ReturnType<typeof openDb>;

export interface AskedFolder { folder: string; setting: KbImportSetting }

/** Why a preview was not made, shown or applied. Told after the transaction, so that a closed preview stays closed. */
export type PreviewRefusal =
  | { refused: 'NOT_AWAITING' } | { refused: 'PREVIEW_EXPIRED' }
  | { refused: 'PREVIEW_STALE'; reason: KbImportStaleReason }
  | { refused: 'UNCONFIRMED'; missing: string[] };

interface DocGroup { declared_level: DataLevel; shares: KbShare[]; acl_id: string | null; docs: number; sensitive: number }
interface SourceList {
  acl_id: string; complete: boolean; acl_hash: string; users: string[]; domains: string[]; link_anyone: boolean;
  owner_only: boolean; folder_groups: number;
}
interface Member { id: string; name: string; email: string; verified: boolean; tier: Tier }
interface FolderInputs extends AskedFolder {
  space: { id: string; awaiting: boolean; max_level: DataLevel | null } | null;
  groups: DocGroup[];
  lists: SourceList[];
  /** One hash of who is in the channels, units and groups that the shares and the setting name. */
  people: string | null;
  /** The highest level anybody reads in the folder once it is set: what is above is held (198). null: nothing is held,
   *  or the setting is refused as a whole, as for a person's folder. */
  ceiling: DataLevel | null;
}
interface PreviewInputs {
  folders: FolderInputs[];
  members: Member[];
  /** The channels among the shares that the caller may read. */
  openChannels: Set<string>;
  mark: AuthzMark;
  version: string;
}
interface AuthzMark { fingerprint: string; pending: boolean }
interface StoredPreview {
  status: 'open' | 'applied' | 'void' | 'expired'; void_reason: KbImportStaleReason | null; past_expiry: boolean;
  version: string; folders: unknown; required_items: string[]; expires_at: Date;
}
/** Who newly reads something, for the audit of applying: the named ones by id, the others as numbers. */
interface AppliedReaders { version: string; newReaderIds: string[]; hidden: number; hiddenNew: number }

const syncing = () => new ApiError('UNAVAILABLE', '權限還在同步，請稍後再試。');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const itemId = (spaceId: string, kind: KbImportItemKind) => spaceId + ':' + kind;

const authzMark = async (tx: DbTransaction, lock: boolean): Promise<AuthzMark> =>
  (await sql<AuthzMark>`select fingerprint, pending from br_kb_preview_authz_mark(${lock})`.execute(tx)).rows[0];

/** Everything a preview is made of, read as the caller in withKb's transaction, and one hash of it. Making, showing and
 *  applying a preview all read it here: the same version means that nothing in it changed, the permission relations
 *  included (the mark). `lock` is for applying: it waits for a change of a relation that has not committed. */
async function previewInputs(tx: DbTransaction, session: DbSession, sourceId: string, asked: readonly AskedFolder[],
  lock: boolean): Promise<PreviewInputs> {
  const mark = await asApp(tx, () => authzMark(tx, lock));
  const spaces = new Map((await sql<{ id: string; folder: string; awaiting: boolean; max_level: DataLevel | null }>`
    select id, folder, awaiting_setup as awaiting, max_level from kb_spaces where tenant_id = ${session.tenantId}
      and source_id = ${sourceId} and folder = any(${asked.map(({ folder }) => folder)}::text[])`.execute(tx)).rows
    .map(({ id, folder, awaiting, max_level }) => [folder, { id, awaiting, max_level }]));
  return asApp(tx, async () => {
    const members = (await sql<Member>`select u.id, u.name, u.email, u."emailVerified" as verified, t.tier
      from "member" m join "user" u on u.id = m."userId"
      join member_tiers t on t.tenant_id = m."organizationId" and t.user_id = m."userId"
      where m."organizationId" = ${session.tenantId}`.execute(tx)).rows.sort((a, b) => byText(a.id, b.id));
    const folders: FolderInputs[] = [];
    for (const { folder, setting } of asked) {
      const groups = (await sql<Omit<DocGroup, 'docs' | 'sensitive'> & { docs: string; sensitive: string }>`
        select declared_level, shares, acl_id, doc_count as docs, sensitive_count as sensitive
        from br_kb_setup_preview_docs(${sourceId}, ${folder})`.execute(tx)).rows
        .map((row) => ({ ...row, docs: Number(row.docs), sensitive: Number(row.sensitive) }));
      const lists = (await sql<Omit<SourceList, 'folder_groups'> & { folder_groups: string }>`
        select acl_id, complete, acl_hash, users, domains, link_anyone, owner_only, folder_groups
        from br_kb_setup_preview_acls(${sourceId}, ${folder})`.execute(tx)).rows
        .map((row) => ({ ...row, folder_groups: Number(row.folder_groups) }));
      const people = (await sql<{ people: string | null }>`select br_kb_setup_preview_people(${sourceId}, ${folder},
        ${setting.kind === 'channel' ? setting.channel_id : null}, ${setting.kind === 'unit' ? setting.unit_id : null}) as people`
        .execute(tx)).rows[0].people;
      const space = spaces.get(folder) ?? null;
      const ceiling = await ceilingAfter(tx, session, setting, space?.max_level ?? null);
      folders.push({ folder, setting, space, groups, lists, people, ceiling });
    }
    const channels = [...new Set(folders.flatMap(({ groups }) => groups.flatMap(({ shares }) => shares
      .filter(({ subject }) => subject === 'channel').map((share) => share.subject_id))))];
    const openChannels = new Set((await sql<{ id: string }>`select c.id from channels c where c.tenant_id = ${session.tenantId}
      and c.id = any(${channels}::text[]) and br_can_read_channel(c.tenant_id, c.id)`.execute(tx)).rows.map(({ id }) => id));
    const version = sha256(JSON.stringify([
      sourceId,
      mark.fingerprint,
      members.map((member) => [member.id, member.tier, member.name, member.email, member.verified]),
      [...openChannels].sort(byText),
      [...folders].sort((a, b) => byText(a.folder, b.folder)).map(({ folder, setting, space, groups, lists, people, ceiling }) => {
        const { kind, channel_id, owner_id, unit_id, classification, max_level } = spaceSettingOf(setting);
        return [folder, [kind, channel_id, owner_id, unit_id ?? null, classification, max_level === undefined ? 'kept' : max_level],
          space?.id ?? null, space?.awaiting ?? null,
          groups.map((group) => [group.declared_level, group.shares, group.acl_id, group.docs, group.sensitive]),
          lists.map((list) => [list.acl_id, list.complete, list.acl_hash]), people, ceiling];
      }),
    ]));
    return { folders, members, openChannels, mark, version };
  });
}

/** One member's documents: how many, and the highest level among them. */
class Tally {
  private readonly byMember = new Map<string, { docs: number; level: DataLevel }>();
  add(userId: string, group: { docs: number; level: DataLevel }) {
    const before = this.byMember.get(userId);
    this.byMember.set(userId, before ? { docs: before.docs + group.docs, level: maxData(before.level, group.level) }
      : { docs: group.docs, level: group.level });
  }
  has(userId: string) { return this.byMember.has(userId); }
  /** With the names, in the order of `members`. */
  readers(members: readonly Member[], you: string) {
    return members.flatMap(({ id, name, tier }) => {
      const found = this.byMember.get(id);
      return found ? [{ user_id: id, name, tier, doc_count: found.docs, highest_level: found.level, is_you: id === you }] : [];
    });
  }
}

/** Previews of a folder's first setting: who would read what, and what a core member has to confirm before it is saved.
 *  Who reads is always OpenFGA's answer, and without a full answer there is no preview. */
export class KbImportPreviews {
  private readonly db: Db;
  private readonly kb: KbService;
  private readonly sync: AuthzSync;
  private readonly audit: Audit;
  private readonly emailKey: string | undefined;

  constructor(db: Db, kb: KbService, sync: AuthzSync, audit: Audit, emailKey: string | undefined) {
    this.db = db;
    this.kb = kb;
    this.sync = sync;
    this.audit = audit;
    this.emailKey = emailKey;
  }

  async create(session: DbSession, sourceId: string, asked: readonly AskedFolder[]): Promise<KbImportPreview | PreviewRefusal> {
    const key = this.requireKey();
    const inputs = await this.kb.withLockLimits(session, async (tx) => {
      await this.kb.requireCoreNow(tx, session);
      if (asked.length > kbImportMaxFolders) throw new ApiError('PAYLOAD_TOO_LARGE');
      const source = await sql`select 1 from kb_sources where tenant_id = ${session.tenantId} and id = ${sourceId}`.execute(tx);
      if (source.rows.length === 0) throw new ApiError('NOT_FOUND');
      await asApp(tx, () => requireProjects(tx, session, asked));
      const read = await previewInputs(tx, session, sourceId, asked, false);
      // Asked last: it locks the channels, and a message in one of them waits for that lock.
      await asApp(tx, () => requireChannels(tx, session, asked));
      return read;
    });
    if (inputs.folders.some(({ space }) => !space?.awaiting)) return { refused: 'NOT_AWAITING' };
    if (inputs.mark.pending) throw syncing();
    const counted = await this.count(session, inputs, key);
    const items = counted.folders.flatMap((folder) => folder.items);
    const previewId = 'kip_' + randomUUID().replaceAll('-', '');
    const expires = await withKb(this.db, session, async (tx) => {
      await this.kb.requireCoreNow(tx, session);
      return asApp(tx, async () => {
        await requireSameMark(tx, inputs.mark);
        const expiresAt = (await sql<{ expires_at: Date }>`select br_kb_create_import_preview(${previewId}, ${sourceId},
          ${inputs.version}, ${JSON.stringify(asked.map(({ folder, setting }) => ({ folder, setting })))}::jsonb,
          ${items.map((item) => item.item_id)}::text[]) as expires_at`.execute(tx)).rows[0].expires_at;
        const ofKind = (kind: KbImportItemKind) => items.filter((item) => item.kind === kind).length;
        await this.audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'kb.import_preview_created', objectId: previewId,
          metadata: { preview_id: previewId, source_id: sourceId, folder_count: asked.length, new_readers: ofKind('new_readers'),
            below_suggestion: ofKind('below_suggestion'), source_unreadable: ofKind('source_unreadable') },
        });
        return expiresAt;
      });
    });
    return previewOf(previewId, inputs.version, expires, counted.folders);
  }

  /** The caller's own open preview, counted again. One that does not count the same any more is closed instead. */
  async read(session: DbSession, sourceId: string, previewId: string): Promise<KbImportPreview | PreviewRefusal> {
    const key = this.requireKey();
    const found = await withKb(this.db, session, async (tx) => {
      await this.kb.requireCoreNow(tx, session);
      const stored = await this.ownOpen(tx, session, sourceId, previewId);
      if ('refused' in stored) return stored;
      const inputs = await previewInputs(tx, session, sourceId, askedOf(stored), false);
      return inputs.version === stored.version ? { stored, inputs } : this.close(tx, session, previewId, 'stale');
    });
    if ('refused' in found) return found;
    const counted = await this.count(session, found.inputs, key);
    await withSession(this.db, session, (tx) => requireSameMark(tx, found.inputs.mark));
    return previewOf(previewId, found.stored.version, found.stored.expires_at, counted.folders);
  }

  /** Saves every folder of the caller's own preview, or none. The members, the documents, the lists and the permission
   *  relations are read again in the transaction that saves, and a preview they no longer match is closed: that is what
   *  protects the folders, whatever was changed at the same time. */
  async apply(session: DbSession, sourceId: string, previewId: string, input: { version: string; confirmed: readonly string[] },
    record: FolderBatch['record']): Promise<{ folders: readonly AskedFolder[]; saved: SavedSpace[] } | PreviewRefusal | SaveRefusal> {
    const key = this.requireKey();
    const readers = await this.readersNow(session, sourceId, previewId, key);
    let asked: AskedFolder[] = [];
    const result = await this.kb.saveFolders<PreviewRefusal | 'not_core'>(session, sourceId, async (tx) => {
      try {
        await this.kb.requireCoreNow(tx, session);
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'FORBIDDEN') throw error;
        await this.close(tx, session, previewId, 'tier_changed');
        return { stop: 'not_core' };
      }
      const stored = await this.ownOpen(tx, session, sourceId, previewId);
      if ('refused' in stored) return { stop: stored };
      // Applying opens the folders. The preview stays as it is, for after the run.
      await asApp(tx, () => refuseWhileComputerUse(tx, session));
      await asApp(tx, () => sql`select br_kb_lock_preview_places(${previewId})`.execute(tx));
      asked = askedOf(stored);
      const inputs = await previewInputs(tx, session, sourceId, asked, true);
      if (inputs.version !== stored.version) return { stop: await this.close(tx, session, previewId, 'stale') };
      // Only the page is old: the preview it should have shown can still be applied.
      if (input.version !== stored.version) return { stop: { refused: 'PREVIEW_STALE', reason: 'stale' } };
      const missing = stored.required_items.filter((item) => !input.confirmed.includes(item));
      if (missing.length > 0 || input.confirmed.some((item) => !stored.required_items.includes(item))) {
        return { stop: { refused: 'UNCONFIRMED', missing } };
      }
      if (readers?.version !== stored.version) throw syncing();
      await asApp(tx, async () => {
        await requireChannels(tx, session, asked);
        const applied = (await sql<{ ok: boolean }>`select br_kb_apply_import_preview(${previewId}, ${stored.version},
          ${[...input.confirmed]}::text[]) as ok`.execute(tx)).rows[0].ok;
        if (!applied) throw new ApiError('CONFLICT');
        await this.audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'kb.import_preview_applied', objectId: previewId,
          metadata: {
            preview_id: previewId,
            confirmed: stored.required_items.map((item) => ({ item_id: item, kind: item.split(':')[1] })),
            space_ids: inputs.folders.flatMap(({ space }) => space ? [space.id] : []),
            new_reader_ids: readers.newReaderIds, hidden_readers: readers.hidden, hidden_new_readers: readers.hiddenNew,
          },
        });
      });
      return { folders: asked.map(({ folder, setting }) => ({ folder, setting: spaceSettingOf(setting),
        confirmAboveOwner: setting.kind === 'personal' && setting.confirm_above_owner === true })),
        expectAwaiting: true, fromPreview: previewId, record };
    });
    if (result === null) return { refused: 'NOT_AWAITING' };
    if (typeof result === 'string') return result;
    if ('stop' in result) {
      if (result.stop === 'not_core') throw new ApiError('FORBIDDEN');
      return result.stop;
    }
    return { folders: asked, saved: result.saved };
  }

  private requireKey() {
    // Without it nobody of the source can be told from the members, and a key made up here would match nothing later.
    if (!this.emailKey) throw new ApiError('UNAVAILABLE', '伺服器還沒有設定來源帳號的比對金鑰，目前不能預覽。');
    return this.emailKey;
  }

  /** The caller's own preview, locked, when it can still be applied; past its time it is closed here. */
  private async ownOpen(tx: DbTransaction, session: DbSession, sourceId: string, previewId: string):
    Promise<StoredPreview | PreviewRefusal> {
    const stored = await asApp(tx, async () => (await sql<StoredPreview>`select status, void_reason, past_expiry, version,
      folders, required_items, expires_at from br_kb_lock_import_preview(${sourceId}, ${previewId})`.execute(tx)).rows.at(0));
    if (!stored) throw new ApiError('NOT_FOUND');
    if (stored.status === 'applied') return { refused: 'NOT_AWAITING' };
    if (stored.status === 'expired') return { refused: 'PREVIEW_EXPIRED' };
    if (stored.status === 'void') return { refused: 'PREVIEW_STALE', reason: stored.void_reason ?? 'stale' };
    return stored.past_expiry ? this.close(tx, session, previewId, 'expired') : stored;
  }

  /** Closes the caller's own open preview. The caller commits it before answering with what is returned. */
  private async close(tx: DbTransaction, session: DbSession, previewId: string, reason: KbImportStaleReason | 'expired'):
    Promise<PreviewRefusal> {
    await asApp(tx, async () => {
      const closed = (await sql<{ ok: boolean }>`select br_kb_close_import_preview(${previewId}, ${reason}) as ok`.execute(tx)).rows[0].ok;
      if (!closed) return;
      await this.audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'kb.import_preview_void', objectId: previewId,
        metadata: { preview_id: previewId, reason },
      });
    });
    return reason === 'expired' ? { refused: 'PREVIEW_EXPIRED' } : { refused: 'PREVIEW_STALE', reason };
  }

  /** Who newly reads something, asked before the transaction that applies, for its audit only: the preview keeps no
   *  names. undefined when the preview is not the caller's, not open or out of date; applying it then says which. */
  private async readersNow(session: DbSession, sourceId: string, previewId: string, key: string): Promise<AppliedReaders | undefined> {
    const inputs = await withKb(this.db, session, async (tx) => {
      const stored = await asApp(tx, async () => (await sql<{ version: string; folders: unknown }>`
        select version, folders from kb_import_previews where tenant_id = ${session.tenantId} and source_id = ${sourceId}
          and id = ${previewId} and status = 'open'`.execute(tx)).rows.at(0));
      if (!stored) return undefined;
      const now = await previewInputs(tx, session, sourceId, askedOf(stored), false);
      return now.version === stored.version ? now : undefined;
    });
    if (!inputs) return undefined;
    const { newReaders, hidden, hiddenNew } = await this.count(session, inputs, key);
    return { version: inputs.version, newReaderIds: [...newReaders].sort(byText), hidden: hidden.size, hiddenNew: hiddenNew.size };
  }

  /** Asks OpenFGA about every folder, outside any transaction, and puts the answers beside what the source says. */
  private async count(session: DbSession, { folders, members, openChannels }: PreviewInputs, key: string) {
    const counted: KbImportFolder[] = [];
    const newReaders = new Set<string>();
    const hidden = new Set<string>();
    const hiddenNew = new Set<string>();
    // Only an email somebody has proved is theirs says who they are in the source.
    const emails = new Map(members.filter(({ verified }) => verified)
      .map(({ id, email }) => [id, { hash: sourceEmailHmac(key, session.tenantId, email), domain: emailDomain(email) }]));
    for (const one of folders) {
      const result = await this.countFolder(session, one, members, emails, openChannels);
      counted.push(result.folder);
      result.newReaders.forEach((id) => newReaders.add(id));
      result.hidden.forEach((id) => hidden.add(id));
      result.hiddenNew.forEach((id) => hiddenNew.add(id));
    }
    return { folders: counted, newReaders, hidden, hiddenNew };
  }

  private async countFolder(session: DbSession, { folder, setting, space, groups, lists, ceiling }: FolderInputs,
    members: readonly Member[], emails: ReadonlyMap<string, { hash: string; domain: string }>, openChannels: ReadonlySet<string>) {
    if (!space) throw new ApiError('CONFLICT');
    if (groups.length > kbImportMaxGroups) throw new ApiError('PAYLOAD_TOO_LARGE');
    const listOf = new Map(lists.map((list) => [list.acl_id, list]));
    const floor = setting.classification ?? 'public';
    const questions: { level: DataLevel; shares: KbShare[] }[] = [];
    const ask = (level: DataLevel, shares: KbShare[]) => {
      const known = questions.findIndex((one) => one.level === level && JSON.stringify(one.shares) === JSON.stringify(shares));
      return known >= 0 ? known : questions.push({ level, shares }) - 1;
    };
    // A group's members are nobody's to see here, and a channel's only for who may read the channel. Whoever reads only
    // through one of those is counted without a name: a name would tell who is in it.
    const docs = groups.map((group) => {
      const level = maxData(group.declared_level, floor);
      const shown = group.shares.filter(({ subject, subject_id }) =>
        subject === 'user' || (subject === 'channel' && openChannels.has(subject_id)));
      const list = group.acl_id === null ? undefined : listOf.get(group.acl_id);
      return { docs: group.docs, level, list, trusted: list?.complete === true, all: ask(level, group.shares), shown: ask(level, shown) };
    });
    const target = spaceSettingOf(setting);
    if (questions.some((one) => kbPreviewTuples(session.tenantId, 'preview_', target, one).length > checkLimits.contextualTuplesPerCheck)) {
      throw new ApiError('PAYLOAD_TOO_LARGE');
    }
    const answers = (await this.sync.authz.previewKbReaders(session.tenantId, members.map(({ id }) => id), target, questions))
      .map((ids) => new Set(ids));
    const seenInSource = (userId: string, list: SourceList) => {
      const email = emails.get(userId);
      return email !== undefined && (list.users.includes(email.hash) || list.domains.includes(email.domain));
    };

    const all = new Tally();
    const unlisted = new Tally();
    const listed = new Set<string>();
    const unreadable = new Tally();
    const hidden = new Set<string>();
    const hiddenNew = new Set<string>();
    const hiddenUnreadable = new Set<string>();
    for (const group of docs) {
      // Above the folder's ceiling: held as soon as the setting is saved, so nobody becomes its reader.
      if (ceiling !== null && dataLevelRank[group.level] > dataLevelRank[ceiling]) continue;
      for (const { id } of members) {
        if (!answers[group.all].has(id)) continue;
        const isNew = group.trusted && group.list !== undefined && !seenInSource(id, group.list);
        if (!answers[group.shown].has(id)) {
          hidden.add(id);
          if (isNew) hiddenNew.add(id);
          if (!group.trusted) hiddenUnreadable.add(id);
          continue;
        }
        all.add(id, group);
        if (isNew) unlisted.add(id, group);
        else if (group.trusted) listed.add(id);
        else unreadable.add(id, group);
      }
    }

    const sensitiveNames = groups.reduce((sum, group) => sum + group.sensitive, 0);
    const suggested = suggestLevel({ folder, sensitiveNames, looksPersonal: folderOwner(folder, members).looksPersonal,
      audiences: docs.map(({ list }) => list
        ? { complete: list.complete, ownerOnly: list.owner_only, domains: list.domains, linkAnyone: list.link_anyone } : null) });
    const docsOf = (some: typeof docs) => some.reduce((sum, group) => sum + group.docs, 0);
    const below = docsOf(docs.filter(({ level }) => dataLevelRank[level] < dataLevelRank[suggested.level]));
    const unreadableDocs = docsOf(docs.filter(({ trusted }) => !trusted));
    const newReaders = unlisted.readers(members, session.userId);

    const items: KbImportItem[] = [];
    if (newReaders.length > 0 || hiddenNew.size > 0) {
      items.push({ item_id: itemId(space.id, 'new_readers'), kind: 'new_readers', readers: newReaders, hidden_new_readers: hiddenNew.size });
    }
    if (below > 0) {
      items.push({ item_id: itemId(space.id, 'below_suggestion'), kind: 'below_suggestion', chosen_level: setting.classification,
        suggested_level: suggested.level, doc_count: below, reasons: suggested.reasons });
    }
    if (unreadableDocs > 0) {
      items.push({ item_id: itemId(space.id, 'source_unreadable'), kind: 'source_unreadable', doc_count: unreadableDocs,
        readers: unreadable.readers(members, session.userId), hidden_readers: hiddenUnreadable.size });
    }
    const memberHashes = new Set([...emails.values()].map(({ hash }) => hash));
    const levelCount = (level: DataLevel) => docsOf(docs.filter((group) => group.level === level));
    const result: KbImportFolder = {
      folder, space_id: space.id, setting, doc_count: docsOf(docs),
      levels_after: { public: levelCount('public'), internal: levelCount('internal'), confidential: levelCount('confidential'),
        secret: levelCount('secret') },
      suggested_level: suggested.level, suggestion_reasons: suggested.reasons, sensitive_name_count: sensitiveNames,
      source: {
        complete_docs: docsOf(docs.filter(({ trusted }) => trusted)), unreadable_docs: unreadableDocs,
        outside_accounts: new Set(lists.flatMap(({ users }) => users).filter((hash) => !memberHashes.has(hash))).size,
        groups: Math.max(0, ...lists.map((list) => list.folder_groups)),
        link_anyone: lists.some((list) => list.link_anyone), domain_wide: lists.some(({ domains }) => domains.length > 0),
      },
      readers_after: all.readers(members, session.userId).map((reader) => ({ ...reader,
        seen_in_source: unlisted.has(reader.user_id) ? false : listed.has(reader.user_id) ? true : null })),
      hidden_readers: hidden.size, hidden_new_readers: hiddenNew.size, items,
    };
    return { folder: result, newReaders: newReaders.map((reader) => reader.user_id), hidden, hiddenNew };
  }
}

/** The folder's ceiling as its setting will leave it, by the rule of br_kb_space_level_limit (198). A setting that names
 *  no max_level keeps the one the folder has. */
async function ceilingAfter(tx: DbTransaction, session: DbSession, setting: KbImportSetting, kept: DataLevel | null) {
  if (setting.kind === 'personal') return null;
  const own = setting.max_level === undefined ? kept : setting.max_level;
  if (setting.kind === 'channel') return own ?? 'confidential';
  if (setting.kind === 'tenant') return own ?? 'secret';
  const project = (await sql<{ level: DataLevel }>`select data_level as level from org_units
    where tenant_id = ${session.tenantId} and id = ${setting.unit_id}`.execute(tx)).rows.at(0)?.level ?? null;
  return own !== null && project !== null && dataLevelRank[own] < dataLevelRank[project] ? own : project;
}

/** The projects the settings name. */
async function requireProjects(tx: DbTransaction, session: DbSession, asked: readonly AskedFolder[]) {
  for (const { setting } of asked) if (setting.kind === 'unit') await requireProject(tx, session, setting.unit_id);
}

/** Every channel the settings name is one the caller may set a folder into now (requireChannelInUse). Each is locked once,
 *  by id: the order lockChannels takes. The two sorts agree because every channel id is 'chn_' and a lowercase UUID.
 *  Applying asks after br_kb_lock_preview_places, which holds these rows already. */
async function requireChannels(tx: DbTransaction, session: DbSession, asked: readonly AskedFolder[]) {
  const channels = new Set(asked.flatMap(({ setting }) => setting.kind === 'channel' ? [setting.channel_id] : []));
  for (const id of [...channels].sort(byText)) await requireChannelInUse(tx, session, id);
}

/** No relation changed since the inputs were read, so what OpenFGA answered in between is about those inputs. Nothing was
 *  on its way to it then (a preview is only made when nothing is), and every later change raises a version. */
async function requireSameMark(tx: DbTransaction, before: AuthzMark) {
  if ((await authzMark(tx, false)).fingerprint !== before.fingerprint) throw syncing();
}

const askedOf = (stored: { folders: unknown }) => kbImportPreviewCreate.parse({ folders: stored.folders }).folders;

const previewOf = (previewId: string, version: string, expiresAt: Date, folders: KbImportFolder[]): KbImportPreview => ({
  preview_id: previewId, preview_version: version, expires_at: expiresAt.toISOString(), folders,
  needs_confirmation: folders.reduce((sum, folder) => sum + folder.items.length, 0),
});

