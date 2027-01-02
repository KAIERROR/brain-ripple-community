import { createHash } from 'node:crypto';

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { except } from 'hono/combine';
import { sql } from 'kysely';

import {
  KbDocId, kbChangesRequest, kbChangesResponse, kbClaimResponse, kbCompleteRequest, kbDocArchive, kbDocDetail, kbDocRestore,
  kbDocSave, kbDocMove, kbDocMoved, kbDocPurged, kbDocRename, kbDocRenamed, kbDocSaved, kbDocTrash, kbQaSearchRequest, kbRevision,
  kbRevisionList, kbMoveMoreReaders, kbMoveMoreReadersMessage,
  kbSearchQuery, kbSearchResult, kbSpaceList, kbSpaceRecord, kbSpaceUpdate, kbSourceCreate, kbSourceList,
  kbIndexRetried, kbLinkConfirm, kbLinkConfirmed, kbLinkRepairList, kbLinkRetried,
  kbShareConflict, kbShareLevelSuggestion, kbShareSpaceList, kbShareToCompanyRequest, kbShareToCompanyResult,
  kbSourceRecord, kbSourceUpdate, kbSyncRunList, kbTrashList, kbTrashQuery, kbTree, kbTreeQuery, kbUnansweredReport,
} from '@brain-ripple/contracts/kb';
import { AuthzUnavailable } from './authz.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { withSession } from './db.ts';
import { uploadLimitOf } from './attachment-limits.ts';
import { ApiError, errorBody, readBody } from './http.ts';
import type { Audit } from './audit-port.ts';
import { auditRefusal } from './audit-refusal.ts';
import type { WithDenialAudit } from './access-denial-audit.ts';
import { coreMemberIds, lockMembership, notifyPeople } from './members.ts';
import { requireProject, spaceSettingOf } from './kb.ts';
import type { FolderSetting, KbService, KbSpaceSetting, SavedSpace, SaveRefusal } from './kb.ts';
import { confirmLinkRepairs, retryLinkRepairs } from './kb-link-repairs.ts';
import { linkRepairsFor, mayRead, retryIndex } from './kb-link-repairs-view.ts';
import type { AuthzSync } from './authz-sync.ts';
import type { Orchestrator } from './orchestration.ts';
import { ceilingOf, maxData, readTaskRow } from './orchestration.ts';
import type { TaskRow } from './orchestration.ts';
import { mayHoldWebSearch } from './external-services.ts';
import { idParam, parseBody, TableRefused, tableSummaryOf } from './tables.ts';
import { narrowTable } from './tables-agent.ts';
import type { LockTask, TableTools } from './tables-agent.ts';
import { inAudience } from './kb-answer.ts';
import type { ChangeDraftTools } from './change-drafts.ts';
import { recordPassagesDelivered } from './kb-delivery-audit.ts';
import type { DeliveredDoc } from './kb-delivery-audit.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import { raiseTaskLevel } from './task-levels.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import type { LevelRaiseCause } from './task-levels.ts';
import type { RateLimiter } from './rate-limit.ts';
import { customExcludes, excludePatterns, filterSyncChanges } from './ai-exclude.ts';
import type { KbAudience } from './kb-answer.ts';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';
import {
  tableCreate, tableList, tableQaInsert, tableQaPage, tableQaQuery, tableRowList, tableRowUpdate,
} from '@brain-ripple/contracts/tables';
import { DataRowId, DataTableId } from '@brain-ripple/contracts';
import {
  changeDraftChannelQuery, changeDraftChannelResult, changeDraftCreate, changeDraftCreateResult, changeDraftPeopleQuery,
  changeDraftPeopleResult,
} from '@brain-ripple/contracts/change-drafts';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import { DriveFileId, driveReadResult, driveSearchRequest, driveSearchResult } from '@brain-ripple/contracts/drive';
import { aiExcludeDefaults, aiExcludeSettings, aiExcludeUpdate, kbFrozenPersonalSpaces, kbLimitMessages } from '@brain-ripple/contracts/kb';
import type { DriveService } from './drive.ts';
import { driveExcludedBy, driveUnavailableResult } from './drive.ts';

const isFinal = (status: string) => (finalTaskStatuses as readonly string[]).includes(status);
// A new name for a document, by a rename or a move: one a [[link]] cannot hold, or one that would push its own text past
// the limit through its links to itself.
const badNameMessage = '名稱不能有 [ ] | # 這幾個符號，不然其他文件連不到它。';
const tooLargeMessage = '改成這個名稱後，文件裡連到自己的連結會讓內容超過 1 MiB 的上限，請換短一點的名稱。';
const linksPendingMessage = '連結還在整理，請稍後再試。';
import type { openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;
interface Session { Variables: { session: Session2 } }
type Session2 = DbSession;

export interface KbRouteOptions {
  db: Db; audit: Audit; kb: KbService; sync: AuthzSync; readLimiter: RateLimiter; withDenialAudit: WithDenialAudit;
  /** Every request that stores a version of a document takes a slot here, one count per person for all of them. */
  documentLimiter: RateLimiter;
  /** A level suggestion can reach the person's AI model: one count per person, taken before anything is read. */
  suggestLimiter: RateLimiter;
  orchestrator: Orchestrator;
}

async function notifyFolderSetup(tx: DbTransaction, orchestrator: Orchestrator, session: DbSession, folder: string,
  setting: KbSpaceSetting) {
  const name = folder === '' ? '最上層（不在資料夾裡的文件）' : folder;
  const opened = { tenant: '全公司', channel: '一個頻道', personal: '個人空間', unit: '一個專案' }[setting.kind];
  const others = (await coreMemberIds(tx)).filter((id) => id !== session.userId && id !== setting.owner_id);
  await notifyPeople(tx, orchestrator, session, others, `知識庫的新資料夾「${name}」設定好了，開放給${opened}。`);
  if (setting.owner_id !== null && setting.owner_id !== session.userId) {
    await notifyPeople(tx, orchestrator, session, [setting.owner_id], `知識庫的資料夾「${name}」設成你的個人空間了，只有你和你分享的人讀得到。`);
  }
}

const levelWords: Readonly<Record<DataLevel, string>> = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' };

/** A higher lowest level for a frozen folder is told to the other core members, and to its owner when they are a member
 *  again: the folder's name and the new level, nothing about what it holds. */
async function notifyFrozenFloor(tx: DbTransaction, orchestrator: Orchestrator, session: DbSession, folder: string,
  setting: KbSpaceSetting, ownerBack: boolean) {
  const name = folder === '' ? '最上層（不在資料夾裡的文件）' : folder;
  const owner = ownerBack && setting.owner_id !== null ? [setting.owner_id] : [];
  const others = [...await coreMemberIds(tx), ...owner].filter((id) => id !== session.userId);
  await notifyPeople(tx, orchestrator, session, others,
    `知識庫的資料夾「${name}」凍結中，工作區管理員把它的最低等級調高為${levelWords[setting.classification ?? 'public']}。`);
}

/** The audit row of a saved setting, and the notices when it was the folder's first one or a higher lowest level of a
 *  frozen one, in the transaction that saved it. */
export async function recordFolderSetting(tx: DbTransaction, { audit, orchestrator }: Pick<KbRouteOptions, 'audit' | 'orchestrator'>,
  session: DbSession, { folder, setting }: FolderSetting, saved: SavedSpace, previewId?: string) {
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'kb.space_updated', objectId: saved.spaceId,
    metadata: { kind: setting.kind, classification: setting.classification,
      ...(setting.max_level === undefined ? {} : { max_level: saved.maxLevel }),
      ...(saved.firstSetup && { first_setup: true, looks_personal: saved.looksPersonal }),
      ...(saved.aboveOwner && { above_owner_level: true }),
      // owner_left: the folder was frozen (its owner left, or is a member again and it is not unfrozen yet).
      ...(saved.ownerLeft && { owner_left: true }),
      ...(previewId !== undefined && { preview_id: previewId }) },
  });
  if (saved.firstSetup) await notifyFolderSetup(tx, orchestrator, session, folder, setting);
  if (saved.raisedFrozenFloor) await notifyFrozenFloor(tx, orchestrator, session, folder, setting, saved.raisedFrozenFloor.ownerBack);
}

export function folderSettingRefused(refusal: SaveRefusal) {
  if (refusal === 'already_set_up') return new ApiError('CONFLICT', '這個資料夾剛剛已經有人設定好了，請重新整理再看。');
  if (refusal === 'preview_required') return new ApiError('PREVIEW_REQUIRED');
  // Not which level, which document or how many.
  if (refusal === 'above_owner_level') return new ApiError('ABOVE_OWNER_LEVEL');
  return new ApiError('CONFLICT', '空間裡已有文件（含封存和垃圾桶裡的）或空間的最低等級高於這個上限，請選更高的上限。');
}

export const spaceRecordOf = (sourceId: string, { folder, setting }: FolderSetting, maxLevel: DataLevel | null,
  heldCount: number) =>
  kbSpaceRecord.parse({
    source_id: sourceId, folder, kind: setting.kind, channel_id: setting.channel_id,
    owner_id: setting.owner_id, unit_id: setting.unit_id ?? null, classification: setting.classification, max_level: maxLevel,
    held_count: heldCount,
  });

export function kbRoutes({
  db, audit, kb, sync, readLimiter, withDenialAudit, documentLimiter, suggestLimiter, orchestrator,
}: KbRouteOptions) {
  const routes = new Hono<Session>();

  /**
   * Around every write that stores a version, which is a full copy of the document: the person's rate limit first,
   * then the answer in words for documents when the database finds no room (migration 184). No usage is in it.
   */
  const storing = async <T>(session: Session2, operation: () => Promise<T>): Promise<T> => {
    if (!documentLimiter.take(session.tenantId + ':' + session.userId)) {
      throw new ApiError('RATE_LIMITED', '文件改得太頻繁，這次沒有存，請稍後再試。');
    }
    try {
      return await operation();
    } catch (problem) {
      const limit = uploadLimitOf(problem);
      if (limit) throw new ApiError(limit, kbLimitMessages[limit]);
      throw problem;
    }
  };

  const requireCore = (session: Session2) =>
    withSession(db, session, (tx) => sync.require(tx, session, 'manage_knowledge'));

  routes.get('/kb/sources', async (c) => {
    const session = c.get('session');
    await requireCore(session);
    return c.json(kbSourceList.parse({ items: await kb.listSources(session) }));
  });

  routes.post('/kb/sources', async (c) => {
    const session = c.get('session');
    await requireCore(session);
    const input = kbSourceCreate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const source = await kb.createSource(session, input.data, (tx, saved) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'kb.source_created',
      objectId: saved.id, metadata: { repo: saved.repo, sync_user_id: saved.sync_user_id },
    }));
    return c.json(kbSourceRecord.parse(source), 201);
  });

  routes.get('/kb/sources/:id', async (c) => {
    const session = c.get('session');
    await requireCore(session);
    const source = (await kb.listSources(session)).find((item) => item.id === c.req.param('id'));
    if (!source) throw new ApiError('NOT_FOUND');
    return c.json(kbSourceRecord.parse(source));
  });

  routes.patch('/kb/sources/:id', async (c) => {
    const session = c.get('session');
    await requireCore(session);
    const input = kbSourceUpdate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const updated = await kb.updateSource(session, c.req.param('id'), input.data, (tx, sourceId) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'kb.source_updated',
      objectId: sourceId, metadata: { fields: Object.keys(input.data).sort() },
    }));
    if (!updated) throw new ApiError('NOT_FOUND');
    const after = (await kb.listSources(session)).find((source) => source.id === updated);
    if (!after) throw new ApiError('NOT_FOUND');
    return c.json(kbSourceRecord.parse(after));
  });

  const requestSync = async (session: DbSession, sourceId: string, trigger: 'manual' | 'import') => {
    await requireCore(session);
    const outcome = await kb.triggerSync(session, sourceId, trigger, (tx, status) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId,
      action: trigger === 'import' ? 'kb.import_requested' : 'kb.sync_triggered',
      objectId: sourceId, metadata: { outcome: status },
    }));
    if (!outcome) throw new ApiError('NOT_FOUND');
    if (outcome === 'busy' || outcome === 'imported') throw new ApiError('CONFLICT');
    return (await kb.runs(session, sourceId))[0];
  };

  routes.post('/kb/sources/:id/sync', async (c) =>
    c.json(await requestSync(c.get('session'), c.req.param('id'), 'manual'), 202));

  routes.post('/kb/sources/:id/import', async (c) =>
    c.json(await requestSync(c.get('session'), c.req.param('id'), 'import'), 202));

  routes.get('/kb/sources/:id/runs', async (c) => {
    const session = c.get('session');
    await requireCore(session);
    if (!await kb.hasSource(session, c.req.param('id'))) throw new ApiError('NOT_FOUND');
    return c.json(kbSyncRunList.parse({ items: await kb.runs(session, c.req.param('id')) }));
  });

  routes.get('/kb/sources/:id/spaces', async (c) => {
    const session = c.get('session');
    await requireCore(session);
    if (!await kb.hasSource(session, c.req.param('id'))) throw new ApiError('NOT_FOUND');
    return c.json(kbSpaceList.parse({ items: await kb.listSpaces(session, c.req.param('id')) }));
  });

  routes.put('/kb/sources/:id/spaces', async (c) => {
    const session = c.get('session');
    await requireCore(session);
    const input = kbSpaceUpdate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const { folder } = input.data;
    if (input.data.kind === 'unit') {
      const unitId = input.data.unit_id;
      await withSession(db, session, (tx) => requireProject(tx, session, unitId));
    }
    const setting = spaceSettingOf(input.data);
    const current = (await kb.listSpaces(session, c.req.param('id'))).find((space) => space.folder === folder);
    const rank = (level: DataLevel | null) => level === null ? -1 : dataLevelRank[level];
    const ceilingKept = (from: DataLevel | null, to: DataLevel | null | undefined) => to === undefined || to === from
      || (from !== null && to !== null && dataLevelRank[to] < dataLevelRank[from]);
    // A folder nobody has set up yet is closed to everyone, whatever its row says: the first setting always opens it.
    if (current && (current.awaiting_setup || !(current.kind === setting.kind && current.channel_id === setting.channel_id
      && current.owner_id === setting.owner_id && current.unit_id === (setting.unit_id ?? null)
      && rank(setting.classification ?? null) >= rank(current.classification)
      && ceilingKept(current.max_level, setting.max_level)))) {
      await withSession(db, session, (tx) => refuseWhileComputerUse(tx, session));
    }
    const applied = await kb.updateSpace(session, c.req.param('id'), folder, setting, {
      expectAwaiting: input.data.expect_awaiting,
      confirmAboveOwner: input.data.kind === 'personal' && input.data.confirm_above_owner,
      record: (tx, saved) => recordFolderSetting(tx, { audit, orchestrator }, session, { folder, setting }, saved),
    });
    if (!applied) throw new ApiError('NOT_FOUND');
    if (typeof applied === 'string') throw folderSettingRefused(applied);
    return c.json(spaceRecordOf(c.req.param('id'), { folder, setting }, applied.max_level, applied.held_count));
  });

  routes.get('/kb/tree', async (c) => {
    const session = c.get('session');
    const query = kbTreeQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    return c.json(kbTree.parse(await kb.tree(session, 'person', query.data.source_id)));
  });

  routes.get('/kb/docs/:id', async (c) => {
    const session = c.get('session');
    if (!readLimiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = KbDocId.safeParse(c.req.param('id'));
    if (!id.success) throw new ApiError('NOT_FOUND');
    const detail = await withDenialAudit(session, { kind: 'kb_doc', id: id.data }, async () => {
      const document = await kb.detail(session, 'person', id.data, (tx, doc) => audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'kb.doc_opened', objectId: doc.id,
        metadata: { data_level: doc.data_level, via: 'web' },
      }));
      if (!document) throw new ApiError('NOT_FOUND');
      return document;
    });
    return c.json(kbDocDetail.parse(detail));
  });

  routes.post('/kb/docs/:id/share-to-company', async (c) => {
    const session = c.get('session');
    const input = kbShareToCompanyRequest.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const docId = c.req.param('id');
    const outcome = await storing(session, () => kb.shareToCompany(session, docId, input.data, (tx, copy) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'kb.doc_shared_to_company', objectId: copy.copy_id,
      metadata: { origin_doc_id: docId, space_id: copy.space_id, data_level: copy.data_level, rev: copy.rev,
        created: copy.created },
    })));
    if (outcome.status === 'not_found') throw new ApiError('NOT_FOUND');
    if (outcome.status === 'forbidden') throw new ApiError('FORBIDDEN');
    if (outcome.status === 'conflict') {
      return c.json(kbShareConflict.parse({ ...errorBody('CONFLICT', '公司那份在你上次分享後有人改過。'),
        copy: { revision: outcome.revision, modified_at: outcome.modified_at.toISOString() } }), 409);
    }
    return c.json(kbShareToCompanyResult.parse(outcome), outcome.created ? 201 : 200);
  });

  routes.get('/kb/docs/:id/share-to-company/spaces', async (c) => {
    const list = await kb.shareSpaces(c.get('session'), c.req.param('id'));
    if (!list) throw new ApiError('NOT_FOUND');
    return c.json(kbShareSpaceList.parse(list));
  });

  routes.post('/kb/docs/:id/share-to-company/suggest-level', async (c) => {
    const session = c.get('session');
    if (!suggestLimiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    await readBody(c.req.raw);
    const suggestion = await kb.suggestShareLevel(session, c.req.param('id'));
    if (!suggestion) throw new ApiError('NOT_FOUND');
    return c.json(kbShareLevelSuggestion.parse(suggestion));
  });

  routes.get('/kb/docs/:id/revisions', async (c) => {
    const items = await kb.revisions(c.get('session'), c.req.param('id'));
    if (!items) throw new ApiError('NOT_FOUND');
    return c.json(kbRevisionList.parse({ items }));
  });
  routes.get('/kb/docs/:id/revisions/:rev', async (c) => {
    const rev = Number(c.req.param('rev'));
    if (!Number.isSafeInteger(rev) || rev < 1 || String(rev) !== c.req.param('rev')) throw new ApiError('NOT_FOUND');
    const session = c.get('session');
    if (!readLimiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = KbDocId.safeParse(c.req.param('id'));
    if (!id.success) throw new ApiError('NOT_FOUND');
    const revision = await withDenialAudit(session, { kind: 'kb_doc', id: id.data }, async () => {
      const version = await kb.revision(session, id.data, rev, (tx, opened) => audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'kb.doc_opened', objectId: id.data,
        metadata: { data_level: opened.data_level, via: 'web', rev },
      }));
      if (!version) throw new ApiError('NOT_FOUND');
      return version;
    });
    return c.json(kbRevision.parse(revision));
  });

  const save = async (session: DbSession, docId: string, input: Parameters<KbService['saveDoc']>[2]) => {
    const result = await storing(session, () => kb.saveDoc(session, docId, input, (tx, { rev, origin }) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId,
      action: origin === 'restore' ? 'kb.doc_restored' : 'kb.doc_edited', objectId: docId,
      metadata: { rev, ...('restore' in input && { from_rev: input.restore }) },
    })));
    if (result.status === 'not_found') throw new ApiError('NOT_FOUND');
    if (result.status === 'forbidden') throw new ApiError('FORBIDDEN');
    if (result.status === 'conflict') throw new ApiError('CONFLICT', '這份文件已有人存了新版本，請重新載入再改。');
    return kbDocSaved.parse({ rev: result.rev, changed: result.changed });
  };
  routes.put('/kb/docs/:id/body', async (c) => {
    const input = kbDocSave.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await save(c.get('session'), c.req.param('id'), { body: input.data.body, base_rev: input.data.base_rev }));
  });
  routes.post('/kb/docs/:id/restore', async (c) => {
    const input = kbDocRestore.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await save(c.get('session'), c.req.param('id'), { restore: input.data.rev, base_rev: input.data.base_rev }));
  });

  const organize = async (session: DbSession, docId: string,
    input: Parameters<KbService['organizeDoc']>[2]) => {
    const { action } = input;
    const result = await storing(session, () => kb.organizeDoc(session, docId, input, (tx, { rev }) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId,
      action: action === 'archive' || action === 'unarchive' ? 'kb.doc_archived'
        : action === 'trash' ? 'kb.doc_trashed' : 'kb.doc_untrashed',
      objectId: docId,
      metadata: { rev, ...(action === 'archive' || action === 'unarchive' ? { archived: action === 'archive' } : {}) },
    })));
    if (result.status === 'not_found') throw new ApiError('NOT_FOUND');
    if (result.status === 'forbidden') throw new ApiError('FORBIDDEN');
    if (result.status === 'conflict') throw new ApiError('CONFLICT', '這份文件已有人存了新版本，請重新載入再改。');
    return kbDocSaved.parse({ rev: result.rev, changed: result.changed });
  };
  routes.post('/kb/docs/:id/archive', async (c) => {
    const input = kbDocArchive.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await organize(c.get('session'), c.req.param('id'),
      { action: input.data.archived ? 'archive' : 'unarchive', base_rev: input.data.base_rev }));
  });
  routes.post('/kb/docs/:id/trash', async (c) => {
    const input = kbDocTrash.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await organize(c.get('session'), c.req.param('id'), { action: 'trash', base_rev: input.data.base_rev }));
  });
  routes.post('/kb/docs/:id/untrash', async (c) => {
    const input = kbDocTrash.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await organize(c.get('session'), c.req.param('id'), { action: 'untrash', base_rev: input.data.base_rev }));
  });
  routes.post('/kb/docs/:id/move', async (c) => {
    const input = kbDocMove.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const docId = c.req.param('id');
    const result = await storing(session, () => kb.moveDoc(session, docId, input.data, (tx, change) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'kb.doc_moved', objectId: docId,
      metadata: { rev: change.rev, from_space_id: change.from_space_id, to_space_id: input.data.space_id,
        from_level: change.from_level, to_level: change.to_level, operation_id: change.operation_id,
        readers_grew: change.readers_grew,
        // Under a new file name, like a rename: how many documents had their links rewritten (hidden ones are not counted).
        ...(change.updated ? { updated_doc_count: change.updated.length } : {}) },
    })));
    if (result.status === 'not_found') throw new ApiError('NOT_FOUND');
    if (result.status === 'forbidden') throw new ApiError('FORBIDDEN');
    if (result.status === 'bad_request') throw new ApiError('BAD_REQUEST', '只能在同一個來源裡移動，路徑的第一層要是目標空間的資料夾。');
    if (result.status === 'bad_name') throw new ApiError('BAD_REQUEST', badNameMessage);
    if (result.status === 'too_large') throw new ApiError('PAYLOAD_TOO_LARGE', tooLargeMessage);
    if (result.status === 'more_readers') {
      return c.json(kbMoveMoreReaders.parse({ ...errorBody('CONFLICT', kbMoveMoreReadersMessage), more_readers: result.readers }), 409);
    }
    if (result.status === 'conflict') {
      throw new ApiError('CONFLICT', result.reason === 'stale' ? '這份文件已有人存了新版本，請重新載入再改。'
        : result.reason === 'links_pending' ? linksPendingMessage
          : result.reason === 'level_above_space' ? '這份文件的資料等級高於目標空間的上限，不能搬進去。'
            : '這個位置已經有同名的文件，請換一個名稱。');
    }
    // Committed and audited, but OpenFGA has not confirmed it: unreadable until then.
    if (result.status === 'unconfirmed') throw new ApiError('UNAVAILABLE');
    // A new file name answers like a rename; the same name answers as before.
    return c.json(kbDocMoved.parse(result.not_updated && result.updated
      ? { rev: result.rev, changed: result.changed, updated: result.updated, not_updated: result.not_updated }
      : { rev: result.rev, changed: result.changed }));
  });
  routes.post('/kb/docs/:id/rename', async (c) => {
    const input = kbDocRename.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const docId = c.req.param('id');
    const hash = (path: string) => createHash('sha256').update(session.tenantId + '\0' + path).digest('hex');
    const result = await storing(session, () => kb.renameDoc(session, docId, input.data, (tx, change) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'kb.doc_renamed', objectId: docId,
      metadata: { rev: change.rev, from_path_hash: hash(change.from_path), to_path_hash: hash(input.data.path),
        operation_id: change.operation_id, updated_doc_count: change.updated.length },
    })));
    if (result.status === 'not_found') throw new ApiError('NOT_FOUND');
    if (result.status === 'forbidden') throw new ApiError('FORBIDDEN');
    if (result.status === 'bad_request') throw new ApiError('BAD_REQUEST', '改名只能在同一個空間裡，換空間請用移動。');
    if (result.status === 'bad_name') throw new ApiError('BAD_REQUEST', badNameMessage);
    if (result.status === 'too_large') throw new ApiError('PAYLOAD_TOO_LARGE', tooLargeMessage);
    if (result.status === 'conflict') {
      throw new ApiError('CONFLICT', result.reason === 'stale' ? '這份文件已有人存了新版本，請重新載入再改。'
        : result.reason === 'links_pending' ? linksPendingMessage : '這個位置已經有同名的文件，請換一個名稱。');
    }
    return c.json(kbDocRenamed.parse({ rev: result.rev, changed: result.changed, updated: result.updated,
      not_updated: result.not_updated }));
  });
  // ---- Links that a rename passed over (193) ----
  routes.get('/kb/link-repairs', async (c) =>
    c.json(kbLinkRepairList.parse({ items: await linkRepairsFor(kb, c.get('session')) })));
  /** The one answer for a document that is not there, not readable or not this person's to repair. Trying the links again
   *  asks the permission service itself. */
  const repairable = async (session: DbSession, docId: string) => {
    const id = KbDocId.safeParse(docId);
    if (!id.success || !await mayRead(kb, session, id.data)) throw new ApiError('NOT_FOUND');
    return id.data;
  };
  routes.post('/kb/docs/:id/links/retry', async (c) => {
    await readBody(c.req.raw);
    const session = c.get('session');
    const result = await storing(session, () => retryLinkRepairs(kb, audit, session, c.req.param('id')));
    if (result.status === 'not_found') throw new ApiError('NOT_FOUND');
    if (result.status === 'busy') throw new ApiError('CONFLICT', '連結還在整理，請稍後再試。');
    return c.json(kbLinkRetried.parse({ status: result.status, rev: result.rev, changed: result.changed }));
  });
  routes.post('/kb/docs/:id/links/confirm', async (c) => {
    const input = kbLinkConfirm.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const docId = await repairable(session, c.req.param('id'));
    const { status } = await confirmLinkRepairs(db, audit, session, docId,
      { rev: input.data.rev, seenAt: new Date(input.data.seen_at) });
    if (status === 'not_found') throw new ApiError('NOT_FOUND');
    if (status === 'changed') throw new ApiError('CONFLICT', '內容已變更，請重新看過再確認。');
    if (status === 'behind') throw new ApiError('CONFLICT', '連結還在整理，請稍後再試。');
    return c.json(kbLinkConfirmed.parse({ confirmed: true }));
  });
  routes.post('/kb/docs/:id/index/retry', async (c) => {
    await readBody(c.req.raw);
    const session = c.get('session');
    const docId = await repairable(session, c.req.param('id'));
    if (!await retryIndex(kb, session, docId)) throw new ApiError('NOT_FOUND');
    return c.json(kbIndexRetried.parse({ queued: true }));
  });
  routes.delete('/kb/docs/:id', async (c) => {
    const session = c.get('session');
    const docId = c.req.param('id');
    const result = await kb.purgeDoc(session, docId, (tx, record) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'kb.doc_purged', objectId: docId,
      metadata: { doc_id: docId, space_id: record.space_id, revision_count: record.revision_count },
    }));
    if (result.status === 'not_found') throw new ApiError('NOT_FOUND');
    if (result.status === 'forbidden') throw new ApiError('FORBIDDEN');
    if (result.status === 'not_trashed') throw new ApiError('CONFLICT', '只能永久刪除垃圾桶裡的文件，請先丟進垃圾桶。');
    return c.json(kbDocPurged.parse({ purged: true, revision_count: result.revision_count }));
  });
  routes.get('/kb/trash', async (c) => {
    const query = kbTrashQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    return c.json(kbTrashList.parse(await kb.trash(c.get('session'), query.data.source_id)));
  });

  routes.get('/kb/unanswered', async (c) => {
    const session = c.get('session');
    const report = await withSession(db, session, async (tx) => {
      await sync.require(tx, session, 'manage_knowledge');
      // The function sets the window, kbUnansweredDays.shown days. The questions below are listed from the same start.
      const { since, until, ...totals } = (await sql<{ since: Date; until: Date; questions: number; with_source: number }>`select
          since, until, questions, with_source from br_audit_question_totals()`.execute(tx)).rows[0];
      const items = (await sql<{ question: string; count: number; last_asked_on: string }>`select
          min(question) as question, count(*)::int as count,
          to_char(max(asked_at) at time zone 'Asia/Taipei', 'YYYY-MM-DD') as last_asked_on
        from kb_unanswered_questions where tenant_id = ${session.tenantId} and asked_at >= ${since}
        group by question_sha256 order by count(*) desc, max(asked_at) desc limit 100`.execute(tx)).rows;
      return { since: since.toISOString(), until: until.toISOString(), ...totals, items };
    }).catch((error: unknown) => {
      if (error instanceof AuthzUnavailable) throw error;
      return auditRefusal(error);
    });
    return c.json(kbUnansweredReport.parse(report));
  });

  routes.get('/kb/frozen-personal-spaces', async (c) => {
    const session = c.get('session');
    const rows = await withSession(db, session, async (tx) => {
      await sync.require(tx, session, 'manage_knowledge');
      return (await sql<{ owner_id: string; doc_count: string; purge_on: string }>`select owner_id, doc_count::text,
          to_char(purge_at at time zone 'Asia/Taipei', 'YYYY-MM-DD') as purge_on
        from br_kb_frozen_personal_spaces()`.execute(tx)).rows;
    });
    return c.json(kbFrozenPersonalSpaces.parse({
      items: rows.map((row) => ({ owner_id: row.owner_id, doc_count: Number(row.doc_count), purge_on: row.purge_on })),
    }));
  });

  routes.get('/kb/exclude', async (c) => {
    const session = c.get('session');
    const patterns = await withSession(db, session, async (tx) => {
      await sync.require(tx, session, 'manage_knowledge');
      return customExcludes(tx, session.tenantId);
    });
    return c.json(aiExcludeSettings.parse({ defaults: [...aiExcludeDefaults], patterns }));
  });

  routes.put('/kb/exclude', async (c) => {
    const session = c.get('session');
    const input = aiExcludeUpdate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const next = [...new Set(input.data.patterns)];
    await withSession(db, session, async (tx) => {
      await sync.require(tx, session, 'manage_knowledge');
      const before = await customExcludes(tx, session.tenantId);
      if (before.some((pattern) => !next.includes(pattern))) await refuseWhileComputerUse(tx, session);
      await sql`insert into tenant_settings (tenant_id, ai_exclude) values (${session.tenantId}, ${next}::text[])
        on conflict (tenant_id) do update set ai_exclude = excluded.ai_exclude, updated_at = now()`.execute(tx);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'kb.exclude_changed',
        metadata: {
          pattern_count: next.length,
          added_count: next.filter((pattern) => !before.includes(pattern)).length,
          removed_count: before.filter((pattern) => !next.includes(pattern)).length,
          patterns_sha256: createHash('sha256').update(JSON.stringify(next)).digest('hex'),
        },
      });
    });
    return c.json(aiExcludeSettings.parse({ defaults: [...aiExcludeDefaults], patterns: next }));
  });

  routes.get('/kb/search', async (c) => {
    const session = c.get('session');
    const query = kbSearchQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const result = await kb.search(session, 'person', query.data.q, query.data.source_id, query.data.limit);
    return c.json(kbSearchResult.parse(result));
  });

  return routes;
}

const kbBridgeLimit = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json(errorBody('PAYLOAD_TOO_LARGE'), 413) });
/** The one Bridge route with its own 8 MiB limit: the Bridge sends up to 7 MiB per batch (apps/bridge kb-sync.ts).
 *  The limits that cover a whole group run for it too, so they must skip it. */
export const kbChangesRoute = '/api/bridge/kb/runs/:id/changes';
export const kbBridgePaths = ['/api/bridge/kb/*', '/api/bridge/tasks/:taskId/kb/*', '/api/bridge/tasks/:taskId/drive/*',
  '/api/bridge/tasks/:taskId/memories/*', '/api/bridge/tasks/:taskId/tables/*', '/api/bridge/tasks/:taskId/change-drafts/*'];

export function kbBridgeRoutes({ db, kb, tokenLookup }: {
  db: Db;
  kb: KbService;
  tokenLookup: (token: string) => Promise<{ tenantId: string; userId: string; bridgeId: string } | null>;
}) {
  const routes = new Hono<{ Variables: { bridge: { session: DbSession; bridgeId: string } } }>();
  routes.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(header)?.[1];
    if (!token) throw new ApiError('UNAUTHORIZED');
    const who = await tokenLookup(token);
    if (!who) throw new ApiError('UNAUTHORIZED');
    c.set('bridge', { session: { tenantId: who.tenantId, userId: who.userId }, bridgeId: who.bridgeId });
    await next();
  });
  routes.use('*', except(kbChangesRoute, kbBridgeLimit));

  routes.post('/claim', async (c) => {
    const { session, bridgeId } = c.get('bridge');
    const exclude = await withSession(db, session, (tx) => excludePatterns(tx, session.tenantId));
    const job = await kb.claim(session, bridgeId, exclude);
    return c.json(kbClaimResponse.parse({ job }));
  });

  routes.use('/runs/:id/changes', bodyLimit({ maxSize: 8 * 1024 * 1024, onError: (c) => c.json(errorBody('PAYLOAD_TOO_LARGE'), 413) }));
  routes.post('/runs/:id/changes', async (c) => {
    const { session, bridgeId } = c.get('bridge');
    const input = kbChangesRequest.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const patterns = await withSession(db, session, (tx) => excludePatterns(tx, session.tenantId));
    const applied = await kb.applyChanges(session, bridgeId, c.req.param('id'),
      input.data.head_commit, filterSyncChanges(input.data.changes, patterns), patterns);
    if (applied === null) throw new ApiError('CONFLICT');
    return c.json(kbChangesResponse.parse({
      applied,
    }));
  });

  routes.post('/runs/:id/complete', async (c) => {
    const { session, bridgeId } = c.get('bridge');
    const input = kbCompleteRequest.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const done = input.data.status === 'succeeded'
      ? await kb.complete(session, bridgeId, c.req.param('id'), 'succeeded', input.data.head_commit, null,
        input.data.skipped_too_large)
      : await kb.complete(session, bridgeId, c.req.param('id'), 'failed', null, input.data.error_kind);
    if (!done) throw new ApiError('CONFLICT');
    return c.body(null, 204);
  });

  return routes;
}

export const taskToolCallLimit = 24;

export function kbQaBridgeRoutes({ kb, orchestrator, tokenLookup, drive, driveEnabled = false, audit, tables, changeDrafts }: {
  kb: KbService;
  orchestrator: Orchestrator;
  /** The shared-table tools (undefined: not mounted). */
  tables?: TableTools;
  /** The staff agent's tools that prepare a change (undefined: they answer 404). */
  changeDrafts?: ChangeDraftTools;
  drive?: DriveService;
  /** Drive is searched and read. Default off: the two Drive routes answer that it is not in use. */
  driveEnabled?: boolean;
  audit: Audit;
  tokenLookup: (token: string) => Promise<{ tenantId: string; userId: string; bridgeId: string } | null>;
}) {
  const routes = new Hono<{ Variables: { bridge: { session: DbSession; bridgeId: string } } }>();
  routes.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(header)?.[1];
    if (!token) throw new ApiError('UNAUTHORIZED');
    const who = await tokenLookup(token);
    if (!who) throw new ApiError('UNAUTHORIZED');
    c.set('bridge', { session: { tenantId: who.tenantId, userId: who.userId }, bridgeId: who.bridgeId });
    await next();
  });
  routes.use('*', kbBridgeLimit);

  interface ClaimedTask {
    tenantId: string; originUserId: string; agentId: string; audience: KbAudience | null; dataLevel: DataLevel;
    drive: 'ok' | 'off' | 'channel' | 'tier';
    /** For the table tools: their action check, audit and audience channel. */
    taskId: string; actionCeiling: ActionLevel; channelId: string | null;
  }

  /** The task, locked after its Bridge, as long as it runs and this Bridge holds it. */
  async function heldTask(tx: DbTransaction, { session, bridgeId }: { session: DbSession; bridgeId: string }, taskId: string) {
    const active = (await sql`select 1 from bridges
      where tenant_id = ${session.tenantId} and id = ${bridgeId} and revoked_at is null
      for update`.execute(tx)).rows.at(0);
    if (!active) throw new ApiError('UNAUTHORIZED');
    const row = await readTaskRow(tx, session, taskId, true);
    if (!row) throw new ApiError('NOT_FOUND');
    // A finished task answers 409 to any Bridge: nobody keeps reading after completion.
    if (isFinal(row.status)) throw new ApiError('CONFLICT');
    if (row.claimed_by_bridge !== bridgeId) throw new ApiError('NOT_FOUND');
    if (row.origin === 'staff_plan') throw new ApiError('FORBIDDEN');
    return row;
  }

  /** Shared guard: the task must exist, be claimed by this Bridge and still pass the asker's access checks. */
  async function claimedTask(c: { get: (key: 'bridge') => { session: DbSession; bridgeId: string } },
    taskId: string): Promise<ClaimedTask> {
    const { session, bridgeId } = c.get('bridge');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) throw new ApiError('NOT_FOUND');
    const answer = await orchestrator.run(session, async (tx) => {
      const row = await heldTask(tx, { session, bridgeId }, taskId);
      // AuthzUnavailable propagates → 503 UNAVAILABLE (retryable): the runner keeps the task and retries.
      if (!await orchestrator.taskAccess(tx, session, row)) {
        await orchestrator.failForPermission(tx, session, row);
        return null;
      }
      const used = (await sql<{ calls: number }>`update agent_tasks set tool_calls = tool_calls + 1
        where tenant_id = ${session.tenantId} and id = ${taskId} returning tool_calls as calls`.execute(tx)).rows.at(0)?.calls ?? 0;
      if (used > taskToolCallLimit) throw new ApiError('RATE_LIMITED');
      const drive = !driveEnabled ? 'off' as const : !await orchestrator.driveAllowed(tx, session, row) ? 'channel' as const
        : await orchestrator.mayRead(tx, session, 'confidential') ? 'ok' as const : 'tier' as const;
      const audience = await orchestrator.kbAudience(tx, session, row);
      const searchable = await mayHoldWebSearch(tx, { ...row, ceiling: ceilingOf(row) });
      return {
        tenantId: row.tenant_id, originUserId: row.origin_user_id, agentId: row.agent_id, drive, dataLevel: row.data_level,
        audience: searchable ? { docs: audience?.docs ?? null,
          maxLevel: audience && dataLevelRank[audience.maxLevel] < dataLevelRank.confidential ? audience.maxLevel : 'confidential' as const }
          : audience,
        taskId: row.id, actionCeiling: ceilingOf(row), channelId: orchestrator.resultChannel(row) ?? null,
      };
    });
    if (!answer) throw new ApiError('FORBIDDEN');
    return answer;
  }

  /**
   * Whatever the runner reads raises the task's data level to the most sensitive document in the answer,
   * before the content leaves the service. The channel summary and task views follow that level, so a
   * confidential document read for a core-circle asker is never posted in full to a wider channel.
   * `cause` goes into the audit record, which can never be corrected: each caller names what it read. `docs` are the
   * documents the answer names: one not open to the whole company marks the task (limited_touched), and so does Drive.
   * `narrow`: the answer names a table that not the whole company reads (tables-agent narrowTable), which marks it too.
   * `fromLocal`: the answer has words from the asker's own computer, kept in a table: they mark it as well (local_notes_read).
   */
  async function raiseLevel(c: { get: (key: 'bridge') => { session: DbSession; bridgeId: string } }, taskId: string,
    levels: DataLevel[], cause: LevelRaiseCause, passagesOf: DeliveredDoc[] = [], docs: string[] = [], narrow = false,
    fromLocal = false) {
    if (!levels.length && !docs.length && !narrow && !fromLocal) return;
    const { session, bridgeId } = c.get('bridge');
    await orchestrator.run(session, async (tx) => {
      const row = await readTaskRow(tx, session, taskId, true);
      if (!row?.claimed_by_bridge || row.claimed_by_bridge !== bridgeId) throw new ApiError('NOT_FOUND');
      if (isFinal(row.status)) throw new ApiError('CONFLICT');
      const limited = narrow || cause === 'drive' || await orchestrator.limitedDocs(tx, session, docs);
      // A list names documents without raising the level: only the mark.
      if (levels.length) await raiseLocked(tx, session, row, levels.reduce(maxData), cause, limited, fromLocal);
      else await raiseTaskLevel(tx, session, row, { limited, localNotes: fromLocal });
      // Search results only; a whole document and Drive content have their own records.
      await recordPassagesDelivered(audit, tx, row, 'search', passagesOf);
    });
  }

  /** The raise itself, for a caller that holds the task's row lock. */
  async function raiseLocked(tx: DbTransaction, session: DbSession, row: TaskRow, level: DataLevel, cause: LevelRaiseCause,
    limited = false, localNotes = false) {
    const before = row.data_level;
    await raiseTaskLevel(tx, session, row, { level, kb: true, kbRead: cause === 'kb', drive: cause === 'drive', limited, localNotes,
      readAudit: { audit, actorId: row.origin_user_id, cause } });
    if (row.data_level !== before) await orchestrator.notice(tx, session, 'task.updated', row.id, row.origin_user_id);
  }

  routes.post('/tasks/:taskId/kb/list', async (c) => {
    const taskId = c.req.param('taskId');
    const task = await claimedTask(c, taskId);
    await readBody(c.req.raw);
    const all = kbTree.parse(await kb.tree({ tenantId: task.tenantId, userId: task.originUserId }, 'ai'));
    const tree = { items: all.items.map((space) => ({ ...space, docs: space.docs.filter((doc) => inAudience(task.audience, doc)
      && dataLevelRank[doc.data_level] <= dataLevelRank[task.dataLevel]) }))
      .filter((space) => space.docs.length > 0) };
    // Titles are content too: naming a document marks the task. A list does not raise its level.
    await raiseLevel(c, taskId, [], 'kb', [], tree.items.flatMap((space) => space.docs.map((doc) => doc.id)));
    return c.json(tree);
  });

  routes.post('/tasks/:taskId/kb/search', async (c) => {
    const task = await claimedTask(c, c.req.param('taskId'));
    const input = kbQaSearchRequest.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const found = kbSearchResult.parse(await kb.search({ tenantId: task.tenantId, userId: task.originUserId }, 'ai',
      input.data.query, undefined, input.data.limit));
    const items = found.items.filter((hit) => inAudience(task.audience, hit.doc));
    const result = task.audience ? { items, total: items.length } : found;
    await raiseLevel(c, c.req.param('taskId'), result.items.map(hit => hit.doc.data_level), 'kb', result.items.map(hit => hit.doc),
      result.items.map((hit) => hit.doc.id));
    return c.json(result);
  });

  routes.post('/tasks/:taskId/kb/docs/:docId', async (c) => {
    const taskId = c.req.param('taskId');
    const task = await claimedTask(c, taskId);
    await readBody(c.req.raw);
    const doc = await kb.detail({ tenantId: task.tenantId, userId: task.originUserId }, 'ai', c.req.param('docId'), async (tx, opened) => {
      if (!inAudience(task.audience, opened)) throw new ApiError('NOT_FOUND');
      await audit.record(tx, {
        tenantId: task.tenantId, actorId: task.originUserId, action: 'kb.doc_opened', objectId: opened.id,
        metadata: { data_level: opened.data_level, via: 'agent', task_id: taskId, agent_id: task.agentId },
      });
    });
    if (!doc) throw new ApiError('NOT_FOUND');
    const parsed = kbDocDetail.omit({ company_copies: true }).parse(doc);
    const audience = task.audience;
    const detail = audience ? {
      ...parsed,
      backlinks: parsed.backlinks.filter((link) => inAudience(audience, link)),
      links: parsed.links.map((link, index) => {
        const level = doc.links[index]?.data_level ?? null;
        return link.doc_id && !(level && inAudience(audience, { id: link.doc_id, data_level: level }))
          ? { ...link, doc_id: null, anchor: null } : link;
      }),
    } : parsed;
    const read = [detail, ...detail.backlinks];
    await raiseLevel(c, taskId, read.map((item) => item.data_level), 'kb', [], read.map((item) => item.id));
    return c.json(detail);
  });

  routes.post('/tasks/:taskId/drive/search', async (c) => {
    const taskId = c.req.param('taskId');
    const task = await claimedTask(c, taskId);
    const input = driveSearchRequest.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    if (task.drive !== 'ok') return c.json(driveSearchResult.parse(driveUnavailableResult(task.drive)));
    const { session } = c.get('bridge');
    const patterns = await orchestrator.run(session, (tx) => excludePatterns(tx, task.tenantId));
    const result = drive ? await drive.search(task.originUserId, input.data.query, input.data.limit,
      driveExcludedBy(patterns)) : driveUnavailableResult('not_linked');
    if (result.status === 'ok' && result.items.length) await raiseLevel(c, taskId, ['confidential'], 'drive');
    return c.json(driveSearchResult.parse(result));
  });

  routes.post('/tasks/:taskId/drive/files/:fileId', async (c) => {
    const taskId = c.req.param('taskId');
    const task = await claimedTask(c, taskId);
    await readBody(c.req.raw);
    const fileId = DriveFileId.safeParse(c.req.param('fileId'));
    if (task.drive !== 'ok') return c.json(driveReadResult.parse(driveUnavailableResult(task.drive)));
    if (!fileId.success) return c.json(driveReadResult.parse(driveUnavailableResult('not_found')));
    const { session } = c.get('bridge');
    const patterns = await orchestrator.run(session, (tx) => excludePatterns(tx, task.tenantId));
    const result = drive ? await drive.read(task.originUserId, fileId.data, driveExcludedBy(patterns))
      : driveUnavailableResult('not_linked');
    if (result.status === 'ok') {
      await raiseLevel(c, taskId, ['confidential'], 'drive');
      await orchestrator.run(session, (tx) => audit.record(tx, {
        tenantId: task.tenantId, actorId: task.originUserId, action: 'drive.file_read', objectId: taskId,
        metadata: { drive_file_id: fileId.data },
      }));
    }
    return c.json(driveReadResult.parse(result));
  });

  // Shared tables (tables-agent.ts). A query and a change raise the task before what is stored leaves; writes are A2 and
  // never level down. A write locks the task first and the table after it, in its own transaction.
  if (tables) {
    const lockTask = (c: { get: (key: 'bridge') => { session: DbSession; bridgeId: string } }, taskId: string): LockTask =>
      async (tx) => {
        const { session, bridgeId } = c.get('bridge');
        const row = await heldTask(tx, { session, bridgeId }, taskId);
        // What a run learned by looking colleagues up goes into no table, like the memory of its Agent.
        if (row.people_touched) throw new TableRefused('people_looked_up');
        return { dataLevel: row.data_level, actionCeiling: ceilingOf(row), limited: row.limited_touched ?? false,
          localNotes: row.local_notes_read ?? false,
          local: row.local_touched ?? false,
          raise: (level, narrow, fromLocal) => raiseLocked(tx, session, row, level, 'table', narrow, fromLocal) };
      };
    const tableId = (c: { req: { param: (name: 'tableId') => string | undefined } }) => idParam(DataTableId, c.req.param('tableId'));
    routes.post('/tasks/:taskId/tables/list', async (c) => {
      const taskId = c.req.param('taskId');
      const task = await claimedTask(c, taskId);
      tables.takeRead(task);
      await readBody(c.req.raw);
      const listed = await tables.list(task);
      // Names are content too: naming a narrow table marks the task, and so does a name from the asker's computer. A list does
      // not raise its level.
      await raiseLevel(c, taskId, [], 'table', [], [], listed.some(narrowTable), listed.some((table) => table.name_from_local));
      return c.json(tableList.parse({ items: listed.map(tableSummaryOf) }));
    });
    routes.post('/tasks/:taskId/tables/create', async (c) => {
      const task = await claimedTask(c, c.req.param('taskId'));
      tables.takeWrite(task);
      return c.json(await tables.create(task, await parseBody(c.req.raw, tableCreate), lockTask(c, task.taskId)), 201);
    });
    routes.post('/tasks/:taskId/tables/:tableId/query', async (c) => {
      const taskId = c.req.param('taskId');
      const task = await claimedTask(c, taskId);
      tables.takeRead(task);
      const { page, level, narrow, local } = await tables.query(task, tableId(c), await parseBody(c.req.raw, tableQaQuery));
      await raiseLevel(c, taskId, [level], 'table', [], [], narrow, local);
      return c.json(tableQaPage.parse(page));
    });
    routes.post('/tasks/:taskId/tables/:tableId/rows', async (c) => {
      const task = await claimedTask(c, c.req.param('taskId'));
      tables.takeWrite(task);
      const items = await tables.insert(task, tableId(c), await parseBody(c.req.raw, tableQaInsert),
        lockTask(c, task.taskId));
      return c.json(tableRowList.parse({ items }), 201);
    });
    routes.post('/tasks/:taskId/tables/:tableId/rows/:rowId', async (c) => {
      const task = await claimedTask(c, c.req.param('taskId'));
      tables.takeWrite(task);
      const rowId = idParam(DataRowId, c.req.param('rowId'));
      return c.json(await tables.update(task, tableId(c), rowId, await parseBody(c.req.raw, tableRowUpdate),
        lockTask(c, task.taskId)));
    });
  }

  // Changes a person's own staff agent prepares (change-drafts.ts). Each call asks where the task came from, under the task's
  // lock. A refusal is an answer, so that its record is kept.
  if (changeDrafts) {
    const slots = slidingWindowLimiter(30, 60_000);
    const takeSlot = (task: ClaimedTask) => {
      if (!slots.take(task.tenantId + ':' + task.originUserId)) throw new ApiError('RATE_LIMITED');
    };
    routes.post('/tasks/:taskId/change-drafts/people', async (c) => {
      const task = await claimedTask(c, c.req.param('taskId'));
      takeSlot(task);
      const { query } = await parseBody(c.req.raw, changeDraftPeopleQuery);
      const { session, bridgeId } = c.get('bridge');
      return c.json(changeDraftPeopleResult.parse(await orchestrator.run(session, async (tx) =>
        changeDrafts.people(tx, session, await heldTask(tx, { session, bridgeId }, task.taskId), query))));
    });
    routes.post('/tasks/:taskId/change-drafts/channels', async (c) => {
      const task = await claimedTask(c, c.req.param('taskId'));
      takeSlot(task);
      const { query } = await parseBody(c.req.raw, changeDraftChannelQuery);
      const { session, bridgeId } = c.get('bridge');
      return c.json(changeDraftChannelResult.parse(await orchestrator.run(session, async (tx) =>
        changeDrafts.channels(tx, session, await heldTask(tx, { session, bridgeId }, task.taskId), query))));
    });
    routes.post('/tasks/:taskId/change-drafts/create', async (c) => {
      const task = await claimedTask(c, c.req.param('taskId'));
      takeSlot(task);
      const input = await parseBody(c.req.raw, changeDraftCreate);
      const { session, bridgeId } = c.get('bridge');
      return c.json(changeDraftCreateResult.parse(await retryDeadlockOnce(() => orchestrator.run(session, async (tx) => {
        // Before the task's row, as every tier change does.
        await lockMembership(tx, session.tenantId);
        return changeDrafts.create(tx, session, await heldTask(tx, { session, bridgeId }, task.taskId), input);
      }))));
    });
  } else {
    // Not left to the sign-in after these routes: its 401 tells a Bridge that it was revoked, and the whole Bridge stops.
    routes.post('/tasks/:taskId/change-drafts/*', () => { throw new ApiError('NOT_FOUND'); });
  }

  return routes;
}

export type { AuthzUnavailable };
