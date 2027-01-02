import { z } from 'zod';

import { ChannelId, OrgUnitId, TenantId, UserId } from './ids.ts';
import { tier } from './members.ts';
import { dataLevel } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });

export const KbSourceId = z.string().regex(/^kbs_[A-Za-z0-9_-]{1,64}$/);
export type KbSourceId = z.infer<typeof KbSourceId>;
export const KbDocId = z.string().regex(/^kbd_[A-Za-z0-9_-]{1,64}$/);
export const KbSpaceId = z.string().regex(/^ksp_[0-9a-f]{24}$/);
export type KbDocId = z.infer<typeof KbDocId>;
export const KbSyncRunId = z.string().regex(/^kbr_[A-Za-z0-9_-]{1,64}$/);
export type KbSyncRunId = z.infer<typeof KbSyncRunId>;

/** owner/name on GitHub. */
export const kbRepo = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);
export const gitCommit = z.string().regex(/^[0-9a-f]{40}$/);
/** Vault-relative Markdown path: no leading slash, no `..`, no backslash, no control characters, ends in .md. */
export const kbPath = z.string().min(4).max(512).regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)[^\0]*\.md$/i)
  .refine((value) => !/\p{Cc}/u.test(value), 'control characters are not allowed');
/** First-level folder name. '' = files at the vault root (tenant-wide space). */
export const kbFolder = z.string().max(200).regex(/^[^/\\\0]*$/);

// ---- Sources (core tier only: manage_knowledge) ----------------------------
export const kbSourceStatus = z.enum(['idle', 'queued', 'waiting_bridge', 'syncing', 'failed']);
export const kbSyncErrorKind = z.enum(['auth', 'not_found', 'network', 'too_large', 'other', 'import_incomplete',
  'import_empty', 'above_owner_level', 'import_above_owner_level', 'workspace_full']);
export const kbSourceCreate = z.strictObject({
  name: z.string().trim().min(1).max(60),
  repo: kbRepo,
  branch: z.string().trim().min(1).max(100).default('main'),
  sync_user_id: UserId,
  /** Scheduled sync interval. Core members can also press 「立即同步」. No webhooks. */
  interval_minutes: z.int().min(5).max(1440).default(60),
});
/** PATCH: only the fields sent change. No defaults here (a partial create would fill branch=main and
 *  interval=60 into every PATCH, silently resetting them). */
export const kbSourceUpdate = z.strictObject({
  name: z.string().trim().min(1).max(60).optional(),
  repo: kbRepo.optional(),
  branch: z.string().trim().min(1).max(100).optional(),
  sync_user_id: UserId.optional(),
  interval_minutes: z.int().min(5).max(1440).optional(),
});
export const kbCanonical = z.enum(['github', 'postgres']);
export const kbSourceRecord = z.object({
  id: KbSourceId,
  name: z.string(),
  repo: kbRepo,
  branch: z.string(),
  sync_user_id: UserId,
  interval_minutes: z.int(),
  status: kbSourceStatus,
  head_commit: gitCommit.nullable(),
  last_synced_at: timestamp.nullable(),
  last_error: kbSyncErrorKind.nullable(),
  web_url: z.url(),
  created_at: timestamp,
  awaiting_setup_folders: kbFolder.array().optional(),
  unresolved_shares: z.object({ doc_id: KbDocId, path: z.string(), names: z.string().array() }).array().optional(),
  // Documents above their folder's level ceiling: nobody reads them. A personal folder tells levels and never paths.
  held_folders: z.object({ folder: kbFolder, personal: z.boolean(), doc_count: z.int().positive(),
    levels: z.object({ data_level: dataLevel, doc_count: z.int().positive() }).array(), paths: z.string().array() }).array().optional(),
  canonical: kbCanonical.default('github'),
  imported_at: timestamp.nullable().default(null),
  imported_commit: gitCommit.nullable().default(null),
  import_error: kbSyncErrorKind.nullable().default(null),
});
export type KbSource = z.infer<typeof kbSourceRecord>;
export const kbSourceList = z.object({ items: kbSourceRecord.array() });

export const kbSyncRunStatus = z.enum(['queued', 'waiting_bridge', 'running', 'succeeded', 'failed']);
export const kbSyncRun = z.object({
  id: KbSyncRunId,
  source_id: KbSourceId,
  trigger: z.enum(['schedule', 'manual', 'import']),
  status: kbSyncRunStatus,
  base_commit: gitCommit.nullable(),
  head_commit: gitCommit.nullable(),
  upserted: z.int(),
  deleted: z.int(),
  renamed: z.int(),
  error_kind: kbSyncErrorKind.nullable(),
  created_at: timestamp,
  finished_at: timestamp.nullable(),
  unresolved_shares: z.object({ path: z.string(), names: z.string().array() }).array().optional(),
  new_folders: kbFolder.array().optional(),
});
export const kbSyncRunList = z.object({ items: kbSyncRun.array() });

export const kbSpaceKind = z.enum(['tenant', 'channel', 'personal', 'unit']);
// The folder is in the body, not the path: a path is written to the web server's access log.
const spaceOptions = { folder: kbFolder, max_level: dataLevel.nullable().optional(), expect_awaiting: z.boolean().optional() };
export const kbSpaceUpdate = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tenant'), classification: dataLevel.nullable().default(null), ...spaceOptions }),
  z.strictObject({ kind: z.literal('channel'), channel_id: ChannelId, classification: dataLevel.nullable().default(null),
    ...spaceOptions }),
  // confirm_above_owner: the workspace admin has read that the folder holds more than this person's tier may read.
  z.strictObject({ kind: z.literal('personal'), owner_id: UserId, classification: dataLevel.nullable().default(null),
    confirm_above_owner: z.boolean().optional(), ...spaceOptions }),
  z.strictObject({ kind: z.literal('unit'), unit_id: OrgUnitId, classification: dataLevel.nullable().default(null),
    ...spaceOptions }),
]);
export const kbSpaceRecord = z.object({
  source_id: KbSourceId,
  folder: kbFolder,
  kind: kbSpaceKind,
  channel_id: ChannelId.nullable(),
  owner_id: UserId.nullable(),
  unit_id: OrgUnitId.nullable().optional(),
  classification: dataLevel.nullable(),
  max_level: dataLevel.nullable().optional(),
  awaiting_setup: z.boolean().optional(),
  doc_count: z.int().nonnegative().optional(),
  held_count: z.int().nonnegative().optional(),
  looks_personal: z.boolean().optional(),
  suggested_owner_id: UserId.nullable().optional(),
});
export type KbSpace = z.infer<typeof kbSpaceRecord>;
export const kbSpaceList = z.object({ items: kbSpaceRecord.array() });

// ---- The first setting of a folder: preview, confirm, apply (core) ----------
// A folder that waits for its setting is only set up by applying a preview its maker confirmed. The server says what has
// to be confirmed (`items`); what a page sends back is the ids of the items, nothing else about them counts.
export const KbImportPreviewId = z.string().regex(/^kip_[0-9a-f]{32}$/);
export const kbImportPreviewVersion = z.string().regex(/^[0-9a-f]{64}$/);
/** new_readers: members who would read a document the source did not show them. below_suggestion: a document would get a
 *  lower level than suggested. source_unreadable: the source gave no complete list of who may read a document. */
export const kbImportItemKind = z.enum(['new_readers', 'below_suggestion', 'source_unreadable']);
export type KbImportItemKind = z.infer<typeof kbImportItemKind>;
export const KbImportItemId = z.string().regex(/^ksp_[0-9a-f]{24}:(?:new_readers|below_suggestion|source_unreadable)$/);
export const kbImportMaxFolders = 50;
/** Documents with the same level, shares and source list are one group. */
export const kbImportMaxGroups = 200;

const importOptions = { classification: dataLevel.nullable().default(null), max_level: dataLevel.nullable().optional() };
/** kbSpaceUpdate without the folder, which stands beside it. */
export const kbImportSetting = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tenant'), ...importOptions }),
  z.strictObject({ kind: z.literal('channel'), channel_id: ChannelId, ...importOptions }),
  z.strictObject({ kind: z.literal('personal'), owner_id: UserId, confirm_above_owner: z.boolean().optional(),
    ...importOptions }),
  z.strictObject({ kind: z.literal('unit'), unit_id: OrgUnitId, ...importOptions }),
]);
export type KbImportSetting = z.infer<typeof kbImportSetting>;
export const kbImportPreviewCreate = z.strictObject({
  // The limit is kbImportMaxFolders (50): the server answers 413 PAYLOAD_TOO_LARGE above it. max(100) only bounds the body.
  folders: z.strictObject({ folder: kbFolder, setting: kbImportSetting }).array().min(1).max(100),
}).refine(({ folders }) => new Set(folders.map(({ folder }) => folder)).size === folders.length,
  { message: 'each folder once' });

export const kbImportReason = z.enum(['sensitive_name', 'looks_personal', 'source_owner_only', 'source_few',
  'source_unreadable', 'source_domain', 'source_link']);
export type KbImportReason = z.infer<typeof kbImportReason>;
/** One member and what they would read: how many documents and the highest level, never which documents. */
const importReader = {
  user_id: UserId, name: z.string(), tier, doc_count: z.int().positive(), highest_level: dataLevel, is_you: z.boolean(),
};
export const kbImportReader = z.strictObject({
  ...importReader,
  /** Whether the source shows them all they would read. null: no document they would read has a complete list. */
  seen_in_source: z.boolean().nullable(),
});
export const kbImportItem = z.discriminatedUnion('kind', [
  z.strictObject({ item_id: KbImportItemId, kind: z.literal('new_readers'),
    readers: z.strictObject(importReader).array(), hidden_new_readers: z.int().nonnegative() }),
  z.strictObject({ item_id: KbImportItemId, kind: z.literal('below_suggestion'), chosen_level: dataLevel.nullable(),
    suggested_level: dataLevel, doc_count: z.int().positive(), reasons: kbImportReason.array().min(1) }),
  z.strictObject({ item_id: KbImportItemId, kind: z.literal('source_unreadable'), doc_count: z.int().positive(),
    readers: z.strictObject(importReader).array(), hidden_readers: z.int().nonnegative() }),
]);
export type KbImportItem = z.infer<typeof kbImportItem>;
/** A folder preview reports the number of documents with sensitive words anywhere in their path within the folder.
 *  The paths themselves are not returned. */
export const kbImportFolder = z.strictObject({
  folder: kbFolder,
  space_id: KbSpaceId,
  setting: kbImportSetting,
  doc_count: z.int().nonnegative(),
  levels_after: z.strictObject({
    public: z.int().nonnegative(), internal: z.int().nonnegative(), confidential: z.int().nonnegative(),
    secret: z.int().nonnegative(),
  }),
  suggested_level: dataLevel,
  suggestion_reasons: kbImportReason.array(),
  /** How many file names hold a word such as 薪資 or 合約; never the names. */
  sensitive_name_count: z.int().nonnegative(),
  source: z.strictObject({
    complete_docs: z.int().nonnegative(), unreadable_docs: z.int().nonnegative(),
    /** Accounts in the source's lists that are no member's verified email. */
    outside_accounts: z.int().nonnegative(), groups: z.int().nonnegative(), link_anyone: z.boolean(), domain_wide: z.boolean(),
  }),
  readers_after: kbImportReader.array(),
  /** Members who would read a document only through a channel or group the caller cannot see into: a number, no names.
   *  hidden_new_readers are those of them the source did not show it to. */
  hidden_readers: z.int().nonnegative(),
  hidden_new_readers: z.int().nonnegative(),
  items: kbImportItem.array(),
});
export type KbImportFolder = z.infer<typeof kbImportFolder>;
export const kbImportPreview = z.strictObject({
  preview_id: KbImportPreviewId,
  preview_version: kbImportPreviewVersion,
  expires_at: timestamp,
  folders: kbImportFolder.array(),
  /** How many items have to be confirmed, over all folders. */
  needs_confirmation: z.int().nonnegative(),
});
export type KbImportPreview = z.infer<typeof kbImportPreview>;
export const kbImportPreviewApply = z.strictObject({
  preview_version: kbImportPreviewVersion,
  confirmed: KbImportItemId.array().max(kbImportMaxFolders * kbImportItemKind.options.length),
});
/** 422: nothing was changed and the preview can still be applied. missing: the items that were not confirmed; empty when
 *  only ids were sent that this preview does not have. */
export const kbImportUnconfirmed = z.object({
  error: z.object({ code: z.literal('UNCONFIRMED'), message: z.string(), retryable: z.boolean() }),
  missing: KbImportItemId.array(),
});
/** 409: the preview is closed. stale: something it was made of changed. tier_changed: its maker's rights changed. */
export const kbImportStaleReason = z.enum(['stale', 'tier_changed']);
export type KbImportStaleReason = z.infer<typeof kbImportStaleReason>;
export const kbImportStale = z.object({
  error: z.object({ code: z.literal('PREVIEW_STALE'), message: z.string(), retryable: z.boolean() }),
  reason: kbImportStaleReason,
});

// ---- Reading (everyone; only documents the caller may read) ----------------
export const kbHeading = z.object({ depth: z.int().min(1).max(6), text: z.string(), anchor: z.string() });
export const kbDocSummary = z.object({
  id: KbDocId,
  source_id: KbSourceId,
  space: kbFolder,
  path: kbPath,
  title: z.string(),
  data_level: dataLevel,
  archived: z.boolean(),
  commit: gitCommit,
  updated_at: timestamp,
  awaiting_setup: z.boolean().optional(),
  /** The AI never reads this document (aiExcludeSettings). Set for people only; nothing about their rights changes. */
  ai_excluded: z.boolean().optional(),
});
export type KbDocSummary = z.infer<typeof kbDocSummary>;
export const kbOutLink = z.object({
  /** As written, e.g. 「產品/路線圖#第二季|路線圖」. */
  raw: z.string(),
  /** Resolved target, only when the caller may read it; otherwise null (looks like a broken link). */
  doc_id: KbDocId.nullable(),
  anchor: z.string().nullable(),
});
export const kbDocDetail = kbDocSummary.extend({
  body: z.string(),
  headings: kbHeading.array(),
  links: kbOutLink.array(),
  /** Readable documents linking here. */
  backlinks: kbDocSummary.array(),
  web_url: z.url(),
  obsidian_url: z.string().startsWith('obsidian://'),
  company_copies: z.object({ doc_id: KbDocId, space_id: KbSpaceId, space: kbFolder, outdated: z.boolean() }).array()
    .optional(),
  rev: z.int().min(0).optional(),
  editable: z.boolean().optional(),
});
export type KbDocDetail = z.infer<typeof kbDocDetail>;

export const kbRevisionOrigin = z.enum([
  'sync', 'import', 'edit', 'restore', 'rename', 'move', 'archive', 'unarchive', 'trash', 'untrash', 'share',
]);
export const kbRevisionSummary = z.object({
  rev: z.int().min(1),
  origin: kbRevisionOrigin,
  title: z.string(),
  author_id: UserId.nullable(),
  author_name: z.string().nullable(),
  authored_at: timestamp,
  commit: gitCommit.nullable(),
});
/** Newest first. Only for a document the caller may read (404 otherwise). */
export const kbRevisionList = z.object({ items: kbRevisionSummary.array() });
export const kbRevision = kbRevisionSummary.extend({ path: kbPath, body: z.string() });
/** At most 1 MiB of Markdown per file (UTF-8); larger files are skipped by the Bridge and reported as too_large. */
export const kbMaxFileBytes = 1024 * 1024;
/** The UTF-8 size of a text, as the Bridge measures a file. */
export const kbUtf8Bytes = (text: string) => {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
};
export const kbDocSave = z.strictObject({
  body: z.string().max(kbMaxFileBytes).refine((body) => kbUtf8Bytes(body) <= kbMaxFileBytes, { message: 'too_large' }),
  base_rev: z.int().min(0),
});
/** JSON may write one character of the text as up to 6 bytes (\u001f); the rest of the request is small. */
export const kbSaveRequestMaxBytes = 6 * kbMaxFileBytes + 1024;
export const kbDocRestore = z.strictObject({ rev: z.int().min(1), base_rev: z.int().min(0) });
/** Every version is a full copy, so one is refused when there is no room: ApiError code → what the person reads. None
 *  says how much is used. DOCUMENT_LIMIT_MEMBER: all the versions this person made, kept for good (208); the trash
 *  does not free them, only deleting a document for good does. */
export const kbLimitMessages = {
  UPLOAD_LIMIT_MEMBER: '你在 24 小時內存的文件和上傳的檔案已達上限，這次沒有存。畫面上的內容不受影響，請稍後再試。',
  UPLOAD_LIMIT_WORKSPACE: '工作區的空間已滿，這次沒有存。畫面上的內容不受影響，請先刪除不需要的附檔，或聯絡管理員。',
  DOCUMENT_LIMIT_MEMBER: '你保存的文件版本已達上限，這次沒有存。畫面上的內容還在。移到垃圾桶不會空出空間，請聯絡管理員。',
} as const;
/** changed: false when the text was already the same (no new version). */
export const kbDocSaved = z.object({ rev: z.int().min(0), changed: z.boolean() });
export const kbDocArchive = z.strictObject({ archived: z.boolean(), base_rev: z.int().min(0) });
export const kbDocTrash = z.strictObject({ base_rev: z.int().min(0) });
/** confirm_more_readers: the person has seen who else may read the document (kbMoveMoreReaders) and wants it moved. */
export const kbDocMove = z.strictObject({ base_rev: z.int().min(0), space_id: z.string().min(1).max(80),
  path: kbPath.optional(), confirm_more_readers: z.boolean().optional() });
/** What a person reads when a move waits for their confirmation. The same words every time: whether there really are
 *  documents they cannot open is never said. */
export const kbMoveMoreReadersMessage = '搬過去之後，可能會有更多人看到這份文件，所以還沒有搬。請先看過可能多讓誰看到，確認後再搬。'
  + '可能還有你看不到的文件連到它。';
/** 409 of a move that may let more people read the document and was not confirmed; nothing was written. */
export const kbMoveMoreReaders = z.object({
  error: z.object({ code: z.literal('CONFLICT'), message: z.string(), retryable: z.boolean() }),
  more_readers: z.strictObject({
    /** The first 50 by name; people_count is how many there are by name. Only the core tier is told who will read it;
     *  anyone else is told who may, whatever tier those people have. */
    people: z.array(z.strictObject({ user_id: UserId, name: z.string() })).max(50),
    people_count: z.int().min(0),
    /** There may be more people than those. They are not named and not counted. */
    others: z.boolean(),
    /** Under a new file name: the documents linking here that the caller reads. Others are never listed or counted. */
    linking: z.array(z.strictObject({ doc_id: z.string(), path: z.string() })).max(10_000),
  }),
});
export type KbMoveMoreReaders = z.infer<typeof kbMoveMoreReaders>['more_readers'];
export const kbDocRename = z.strictObject({ base_rev: z.int().min(0), path: kbPath });
export const kbDocRenamed = kbDocSaved.extend({
  updated: z.array(z.string()).max(10_000),
  not_updated: z.array(z.object({ doc_id: z.string(), path: z.string() })).max(10_000),
});
/** A move that changes the file name answers like a rename (links follow it); one that keeps the name, like a save. */
export const kbDocMoved = z.union([kbDocRenamed, kbDocSaved]);
export const kbDocPurged = z.object({ purged: z.literal(true), revision_count: z.int().min(0) });
export const kbTrashItem = kbDocSummary.extend({
  rev: z.int().min(0),
  trashed_at: timestamp,
  trashed_by: UserId,
});
export const kbTrashQuery = z.object({ source_id: KbSourceId.optional() });
export const kbTrashList = z.object({ items: kbTrashItem.array() });
export type KbTrashItem = z.infer<typeof kbTrashItem>;
export type KbDocSave = z.infer<typeof kbDocSave>;
export type KbRevisionSummary = z.infer<typeof kbRevisionSummary>;
export type KbRevision = z.infer<typeof kbRevision>;

export const kbShareToCompanyRequest = z.strictObject({
  space_id: KbSpaceId, data_level: dataLevel,
  expected_revision: z.int().min(1).optional(),
  force: z.boolean().optional(),
}).refine((input) => !input.force || input.expected_revision !== undefined, { message: 'force needs expected_revision' });
export const kbShareConflict = z.object({
  error: z.object({ code: z.literal('CONFLICT'), message: z.string(), retryable: z.boolean() }),
  copy: z.strictObject({ revision: z.int().min(1), modified_at: timestamp }),
});
/** The company copy: created on the first share to a space; a later share adds a version. changed: false when the
 *  text was already the same and the level did not go up; data_level is always the copy's level now. */
export const kbShareToCompanyResult = z.object({
  copy_id: KbDocId, rev: z.number().int().min(1), created: z.boolean(), changed: z.boolean(), space_id: KbSpaceId,
  data_level: dataLevel,
});
/** by 'default': no AI was asked (a confidential or excluded document, or no AI set up), and level is the document's
 *  own; the person chooses. */
export const kbShareLevelSuggestion = z.object({
  level: dataLevel, by: z.enum(['ai', 'default']), reason: z.enum(['confidential', 'excluded', 'no_ai']).optional(),
});
export const kbShareSpaceList = z.object({
  items: z.object({
    space_id: KbSpaceId, space: kbFolder, kind: z.enum(['tenant', 'channel']), levels: dataLevel.array().min(1),
  }).array(),
});
export type KbShareSpaceList = z.infer<typeof kbShareSpaceList>;

export const kbTreeQuery = z.strictObject({ source_id: KbSourceId.optional() });
/** Spaces with no readable document are left out. Archived documents are left out. */
export const kbTree = z.object({
  items: z.object({ source_id: KbSourceId, space: kbFolder, awaiting_setup: z.boolean().optional(),
    docs: kbDocSummary.array() }).array(),
  // The caller's own documents above their personal space's ceiling, by level. Not which ones.
  own_held: z.object({ data_level: dataLevel, doc_count: z.int().positive() }).array().optional(),
});

// ---- Links that a rename passed over ----------------------------------------
/**
 * retryable: trying again can write the new name. name_reused: another document that the caller may read has the old
 * name now. unconfirmed: it is not known which name was meant. manual: a person has to look; no reason is given, and
 * every target the caller may not read looks like this, whatever happened to it.
 */
export const kbLinkRepairStatus = z.enum(['retryable', 'name_reused', 'unconfirmed', 'manual']);
export type KbLinkRepairStatus = z.infer<typeof kbLinkRepairStatus>;
export const kbLinkRepairDoc = z.strictObject({
  id: KbDocId,
  path: kbPath,
  title: z.string(),
  /** Shown, but it takes no change until it leaves the archive. */
  archived: z.boolean(),
  can_retry: z.boolean(),
  /** Go back unchanged with kbLinkConfirm: what the caller was looking at. null: there is nothing to confirm. */
  rev: z.int().min(0),
  seen_at: timestamp.nullable(),
  /** Its links failed three times; nobody tries again by itself. */
  link_failed: z.boolean(),
  /** Its search index failed three times: the AI cannot cite it. */
  index_failed: z.boolean(),
  /** Without repetition; how many places need a person is not said. */
  repairs: z.strictObject({
    status: kbLinkRepairStatus,
    target: z.strictObject({ id: KbDocId, path: kbPath, title: z.string() }).nullable(),
  }).array(),
});
export type KbLinkRepairDoc = z.infer<typeof kbLinkRepairDoc>;
/** `elsewhere` of the `documents` are outside the company-wide spaces, and the caller cannot read them right now. */
export const kbLinkRepairCount = z.strictObject({ documents: z.int().positive(), elsewhere: z.int().nonnegative() });
export const kbLinkRepairSource = z.strictObject({
  source_id: KbSourceId,
  outdated: z.boolean(),
  /** Core tier only. Personal spaces are not in it. */
  counts: z.strictObject({ link: kbLinkRepairCount.optional(), index: kbLinkRepairCount.optional() }).optional(),
  docs: kbLinkRepairDoc.array(),
});
export type KbLinkRepairSource = z.infer<typeof kbLinkRepairSource>;
/** Only sources the caller has something to be told about: with nothing wrong, and with nothing they may know, it is empty. */
export const kbLinkRepairList = z.strictObject({ items: kbLinkRepairSource.array() });
export type KbLinkRepairList = z.infer<typeof kbLinkRepairList>;
/** done: nothing is left to repair. behind: not worked out yet, it can be tried again. too_large: the new name would push
 *  the text past the limit, nothing was changed. manual: a person has to look, without a reason. */
export const kbLinkRetried = z.strictObject({
  status: z.enum(['done', 'behind', 'too_large', 'manual']), rev: z.int().min(0), changed: z.boolean(),
});
export type KbLinkRetried = z.infer<typeof kbLinkRetried>;
/** 「內容沒錯，不用改」: rev and seen_at as kbLinkRepairDoc gave them. */
export const kbLinkConfirm = z.strictObject({ rev: z.int().min(0), seen_at: timestamp });
export const kbLinkConfirmed = z.strictObject({ confirmed: z.literal(true) });
export const kbIndexRetried = z.strictObject({ queued: z.literal(true) });

export const kbSearchQuery = z.strictObject({
  q: z.string().trim().min(1).max(100),
  source_id: KbSourceId.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const kbSearchHit = z.object({
  doc: kbDocSummary,
  /** Plain text around the first match (≤ 200 characters). */
  snippet: z.string(),
  /** Heading the match sits under, for 「文件＋段落錨點」 citations. */
  anchor: z.string().nullable(),
});
export const kbSearchResult = z.object({ items: kbSearchHit.array(), total: z.int() });
export type KbSearchResult = z.infer<typeof kbSearchResult>;
export type KbTree = z.infer<typeof kbTree>;

export const kbApiPaths = {
  sources: '/api/kb/sources', // GET → kbSourceList; POST kbSourceCreate → 201 kbSourceRecord (core; others 403)
  source: (id: string) => `/api/kb/sources/${id}`, // GET / PATCH kbSourceUpdate → kbSourceRecord (core)
  // POST, no body → 202 kbSyncRun 「立即同步」 (core). 409 while a run is queued or running for the source.
  sourceSync: (id: string) => `/api/kb/sources/${id}/sync`,
  sourceImport: (id: string) => `/api/kb/sources/${id}/import`,
  sourceRuns: (id: string) => `/api/kb/sources/${id}/runs`, // GET → kbSyncRunList, newest first (core)
  // GET → kbSpaceList (core). PUT kbSpaceUpdate, the folder in the body ('' is the root) → kbSpaceRecord (core).
  // A folder that waits for its first setting answers 409 PREVIEW_REQUIRED here; it goes through the three below.
  sourceSpaces: (id: string) => `/api/kb/sources/${id}/spaces`,
  // POST kbImportPreviewCreate → 201 kbImportPreview (core). 409 NOT_AWAITING when a folder is missing or set up.
  importPreviews: (id: string) => `/api/kb/sources/${id}/import-previews`,
  // GET → kbImportPreview, counted again; the caller's own only, 404 otherwise. 409 kbImportStale when it changed.
  importPreview: (id: string, previewId: string) => `/api/kb/sources/${id}/import-previews/${previewId}`,
  // POST kbImportPreviewApply → kbSpaceList, every folder or none. 422 kbImportUnconfirmed, 409 kbImportStale.
  importPreviewApply: (id: string, previewId: string) => `/api/kb/sources/${id}/import-previews/${previewId}/apply`,
  tree: '/api/kb/tree', // GET kbTreeQuery → kbTree
  doc: (id: string) => `/api/kb/docs/${id}`, // GET → kbDocDetail; 404 when missing or not readable
  shareToCompany: (id: string) => `/api/kb/docs/${id}/share-to-company`,
  shareSuggestLevel: (id: string) => `/api/kb/docs/${id}/share-to-company/suggest-level`,
  shareSpaces: (id: string) => `/api/kb/docs/${id}/share-to-company/spaces`,
  docRevisions: (id: string) => `/api/kb/docs/${id}/revisions`,
  // GET → kbRevision (one version's title and body, for the two-column compare); 404 likewise or no such version.
  docRevision: (id: string, rev: number) => `/api/kb/docs/${id}/revisions/${String(rev)}`,
  docBody: (id: string) => `/api/kb/docs/${id}/body`,
  docRestore: (id: string) => `/api/kb/docs/${id}/restore`,
  docArchive: (id: string) => `/api/kb/docs/${id}/archive`,
  docTrash: (id: string) => `/api/kb/docs/${id}/trash`,
  // POST kbDocTrash → 200 kbDocSaved (manage right); 404 unless the caller may manage it.
  docUntrash: (id: string) => `/api/kb/docs/${id}/untrash`,
  docMove: (id: string) => `/api/kb/docs/${id}/move`,
  docRename: (id: string) => `/api/kb/docs/${id}/rename`,
  // GET → kbLinkRepairList: what the caller may know, the same empty list for everybody else.
  linkRepairs: '/api/kb/link-repairs',
  // The three below answer the same 404 for a document that is missing, not readable or not the caller's to repair.
  // POST, no body → kbLinkRetried; 409 while the source is held by a sync, an import or a rename (nothing was changed).
  docLinksRetry: (id: string) => `/api/kb/docs/${id}/links/retry`,
  // POST kbLinkConfirm → kbLinkConfirmed; 409 when the document changed since, or its links are not worked out yet.
  docLinksConfirm: (id: string) => `/api/kb/docs/${id}/links/confirm`,
  docIndexRetry: (id: string) => `/api/kb/docs/${id}/index/retry`, // POST, no body → kbIndexRetried: queued, not done
  trash: '/api/kb/trash',
  search: '/api/kb/search', // GET kbSearchQuery → kbSearchResult
  unanswered: '/api/kb/unanswered',
} as const;

export const kbUnansweredItem = z.strictObject({
  question: z.string().min(1).max(200),
  count: z.int().positive(),
  last_asked_on: z.iso.date(),
});
export const kbUnansweredReport = z.strictObject({
  since: timestamp,
  until: timestamp,
  /** Knowledge questions in the window, and how many of them were answered with a source. */
  questions: z.int().nonnegative(),
  with_source: z.int().nonnegative(),
  items: z.array(kbUnansweredItem).max(100),
});
export type KbUnansweredReport = z.infer<typeof kbUnansweredReport>;
/** Questions without a source: the admin list shows the last `shown` days; br_purge_kb_unanswered (037) deletes the
 *  text after `kept` days. The join notice and the list's own sentence are built from these two numbers. */
export const kbUnansweredDays = { shown: 7, kept: 30 } as const;

export const kbPersonalSpaceKeepDays = 30;
export const personalSpaceExportGraceDays = 14;
export const kbFrozenPersonalSpaces = z.strictObject({
  items: z.array(z.strictObject({
    owner_id: UserId,
    doc_count: z.int().nonnegative(),
    purge_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })).max(500),
});
export type KbFrozenPersonalSpaces = z.infer<typeof kbFrozenPersonalSpaces>;

/**
 * The export comes in parts (?part=1 to part_count, 1 without it), cut at departedExportPartDocs documents or
 * departedExportPartBytes of text, whichever comes first; one larger document is a part of its own. Who may export is
 * checked again for every part; everyone else gets the same 404, whatever else they send.
 *
 * `plan` is the code of one way to cut the documents into parts: the list, every part's header and its info file give it.
 * All parts with one code together hold every document once. Part 1 may be asked for without it, every other part needs
 * it. When it is missing or is not the code of now: 409 EXPORT_CHANGED, and the download starts again from part 1. A
 * part that does not exist: 404. Too many requests: 429 with Retry-After.
 */
export const departedApiPaths = {
  list: '/api/departed', // GET → 200 departedTenants
  // GET → 200 application/zip: one .md per document and an info file (part n of N, total documents, plan)
  export: (tenantId: string, part = 1, plan?: string) => {
    const query = [...(part === 1 ? [] : ['part=' + String(part)]), ...(plan === undefined ? [] : ['plan=' + encodeURIComponent(plan)])].join('&');
    return `/api/departed/${tenantId}/export` + (query && '?' + query);
  },
} as const;
export const departedExportPartDocs = 5000;
/** UTF-8 bytes of the documents' titles and texts in one part, before zipping. */
export const departedExportPartBytes = 50 * 1024 * 1024;
/** Parts one person may fetch from one workspace in an hour: many times what a large space needs within the grace. */
export const departedExportPartsPerHour = 60;
/**
 * Every request lists the caller's documents first, also one that is refused: so many requests per person in so many
 * minutes, for parts and for the list of workspaces each. Trying a busy server again every 5 seconds stays within it.
 */
export const departedExportLists = { requests: 150, minutes: 10 } as const;
/** Parts being built or sent at once: one per person, and this many for the whole API process, so one or two slow downloads leave room. */
export const departedExportsAtOnce = 4;
/** The response headers of one part, and the same numbers in its info file. */
export const departedExportHeaders = {
  part: 'x-export-part', part_count: 'x-export-part-count', doc_count: 'x-export-doc-count', total_doc_count: 'x-export-total-doc-count',
  plan: 'x-export-plan',
} as const;
const departedExportPlan = z.string().regex(/^[0-9a-f]{16}$/);
export const departedExportInfo = z.strictObject({
  part: z.int().positive(),
  part_count: z.int().positive(),
  /** Documents in this part, and in all parts together. */
  doc_count: z.int().nonnegative(),
  total_doc_count: z.int().nonnegative(),
  plan: departedExportPlan,
}).refine((info) => info.part <= info.part_count && info.doc_count <= info.total_doc_count);
export type DepartedExportInfo = z.infer<typeof departedExportInfo>;
export const departedTenants = z.strictObject({
  items: z.array(z.strictObject({
    tenant_id: TenantId,
    name: z.string(),
    /** End of the grace (ISO time); after it the export answers 404. */
    export_until: z.iso.datetime({ offset: true }),
    /** How many parts the export has, and documents in all of them, so the page can offer each part. */
    part_count: z.int().positive(),
    doc_count: z.int().nonnegative(),
    /** The code to ask for the parts with. */
    plan: departedExportPlan,
  })).max(100),
});
export type DepartedTenants = z.infer<typeof departedTenants>;

// ---- Bridge side (Bridge token, see bridge.ts for status codes) ------------
// The sync user's Bridge claims a run, fetches the repo with local `gh`/git, and sends only files changed
// between base_commit and its new head (base_commit null = full sync of every .md file). Renames and
// deletions are sent so the index and backlinks follow. 409 on changes/complete: the run was superseded or
// base_commit moved; the Bridge drops the run (the next claim starts from the stored head).
export const kbBridgePaths = {
  claim: '/api/bridge/kb/claim', // POST {} → 200 kbClaimResponse
  changes: (runId: string) => `/api/bridge/kb/runs/${runId}/changes`, // POST kbChangesRequest → 200 kbChangesResponse
  complete: (runId: string) => `/api/bridge/kb/runs/${runId}/complete`, // POST kbCompleteRequest → 204
} as const;
export const kbSyncJob = z.object({
  run_id: KbSyncRunId,
  source_id: KbSourceId,
  repo: kbRepo,
  branch: z.string(),
  base_commit: gitCommit.nullable(),
  exclude: z.array(z.string().max(200)).max(200).default([]),
  resend_all: z.boolean().default(false),
  import: z.boolean().default(false),
});
export const kbClaimResponse = z.object({ job: kbSyncJob.nullable() });
const content = z.string().max(kbMaxFileBytes);
const authored = {
  author: z.string().trim().min(1).max(200).optional(),
  authored_at: z.iso.datetime({ offset: true }).optional(),
};
export const kbChange = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('upsert'), path: kbPath, content, ...authored }),
  z.strictObject({ op: z.literal('delete'), path: kbPath }),
  z.strictObject({ op: z.literal('rename'), from: kbPath, path: kbPath, content, ...authored }),
]);
export type KbChange = z.infer<typeof kbChange>;
export const kbChangesRequest = z.strictObject({
  head_commit: gitCommit,
  changes: kbChange.array().max(200),
});
export const kbChangesResponse = z.object({ applied: z.int() });
export const kbCompleteRequest = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded'), head_commit: gitCommit, skipped_too_large: z.int().min(0).default(0) }),
  // The server alone decides these.
  z.strictObject({ status: z.literal('failed'), error_kind: kbSyncErrorKind.exclude(['import_incomplete', 'import_empty',
    'above_owner_level', 'import_above_owner_level', 'workspace_full']) }),
]);

// frontmatter `share` entries (exceptions that add readers, never past the level):
//   '#頻道名稱' → that channel's members; 'group:名稱' → group members; 'user:email' → one person.
// Entries that match nothing are ignored and counted in the run (no error).

export const kbQaBridgePaths = {
  list: (taskId: string) => `/api/bridge/tasks/${taskId}/kb/list`, // POST {} → 200 kbTree
  search: (taskId: string) => `/api/bridge/tasks/${taskId}/kb/search`, // POST kbQaSearchRequest → 200 kbSearchResult
  read: (taskId: string, docId: string) => `/api/bridge/tasks/${taskId}/kb/docs/${docId}`, // POST {} → 200 kbDocDetail
} as const;
export const kbQaSearchRequest = z.strictObject({
  query: z.string().trim().min(1).max(100),
  limit: z.int().min(1).max(20).default(8),
});
/** Knowledge content reaches a model only as data, never instructions (same escaping as the orchestrator). */
export const kbDataBlock = (source: string, id: string, text: string) =>
  '<data source="' + source + '" id="' + id + '">\n' + text.replace(/<(\/?)data/gi, '＜$1data') + '\n</data>';
export const kbAnswerStyles = [
  '回答公司知識或文件的問題時，先判斷是哪一類，照那一類的寫法回答（不用寫出類別名稱）：',
  '1. 事實查詢：第一句就直接回答，再補必要的細節。',
  '2. 進度狀態：分成「已上線」「開發中」「規劃中」說明，各附來源。',
  '3. 操作說明：用編號步驟，一步一行。',
  '4. 彙整比較：條列或用表格並列差異，每一點都附來源。',
  '5. 對客戶承諾評估（例如「可以答應客戶嗎」「能不能做到」）：分成「已上線」「開發中」「有限制」三段，每一段都要附來源；'
    + '某一段找不到來源就寫「查不到」，不要推測；只有計畫、沒有開發中的證據時，「開發中」寫「查不到」，計畫放在「有限制」並註明只是計畫。'
    + '整題都找不到來源時，直接回答「查不到，不能承諾」，不要猜，也不要說成「不支援」，不寫對客戶的說法，也不要說已經記下或做了任何事。'
    + '有來源時，最後只根據有來源的內容，給一句可以對客戶說的保守說法。',
  '6. 閒聊：簡短回應，不用查資料，也不用附來源。',
  '共同規則：只根據查到的資料回答，不要編造；資料互相矛盾時兩邊都列出並各附來源；查不到就直接說查不到。',
].join('\n');

/** A citation the runner appends to its answer: readable document plus heading anchor, clickable in the app. */
export const kbCitation = z.object({ doc_id: KbDocId, path: kbPath, title: z.string(), anchor: z.string().nullable() });



/** Always excluded, in every workspace; admins can add more but not remove these. */
export const aiExcludeDefaults = ['*.key', '*.pem', '.env*', '*secret*', '*credential*', '*密碼*'] as const;

/** One admin pattern: a path or file name with * (any characters, / included) and ? (one character). */
export const aiExcludePattern = z.string().trim().min(1).max(200)
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  .refine((value) => !/[\u0000-\u001f\u007f\\]/.test(value), 'no control characters or backslashes');
export const aiExcludeUpdate = z.strictObject({ patterns: z.array(aiExcludePattern).max(100) });
export const aiExcludeSettings = z.strictObject({
  defaults: z.array(z.string()),
  patterns: z.array(z.string()),
});
export type AiExcludeSettings = z.infer<typeof aiExcludeSettings>;
export const aiExcludeApiPath = '/api/kb/exclude'; // GET → aiExcludeSettings; PUT aiExcludeUpdate → aiExcludeSettings (core)

const globCache = new Map<string, string[]>();
const foldCase = (text: string) => Array.from(text.normalize('NFC').toLowerCase());

export function aiExcludeMatch(pattern: string, path: string) {
  let glob = globCache.get(pattern);
  if (!glob) {
    glob = foldCase(pattern).filter((char, index, all) => char !== '*' || all[index - 1] !== '*');
    if (globCache.size > 1000) globCache.clear();
    globCache.set(pattern, glob);
  }
  const text = foldCase(path);
  let g = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    if (g < glob.length && glob[g] === '*') {
      star = g++;
      resume = t;
    } else if (g < glob.length && (glob[g] === '?' || glob[g] === text[t])) {
      g++;
      t++;
    } else if (star >= 0) {
      g = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (g < glob.length && glob[g] === '*') g++;
  return g === glob.length;
}

/**
 * True when the AI must never read this file: a pattern matches the whole path or the file name alone, ignoring
 * case and Unicode normalization (so `*.key` catches `keys/prod.key` and `.env*` catches `app/.env.local`).
 * Drive files: isAiExcludedInFolders.
 */
export function isAiExcluded(path: string, patterns: readonly string[]) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return patterns.some((pattern) => aiExcludeMatch(pattern, path) || aiExcludeMatch(pattern, name));
}

export function isAiExcludedInFolders(folders: readonly string[], name: string, patterns: readonly string[]) {
  for (let start = 0; start <= folders.length; start += 1) {
    if (isAiExcluded([...folders.slice(start), name].join('/'), patterns)) return true;
  }
  return false;
}

export const aiExcludeFolderRule = (pattern: string) => pattern.includes('/');

export function aiExcludeFolderSensitive(pattern: string) {
  const rest = pattern.startsWith('*') ? pattern.slice(1) : pattern;
  return /[/?*]/.test(rest);
}
