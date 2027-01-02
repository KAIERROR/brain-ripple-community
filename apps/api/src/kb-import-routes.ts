import { Hono } from 'hono';
import type { Context } from 'hono';

import {
  KbImportPreviewId, kbImportPreview, kbImportPreviewApply, kbImportPreviewCreate, kbImportStale, kbImportUnconfirmed, kbSpaceList,
} from '@brain-ripple/contracts/kb';
import type { DbSession } from './db.ts';
import { ApiError, errorBody } from './http.ts';
import { spaceSettingOf } from './kb.ts';
import type { KbImportPreviews, PreviewRefusal } from './kb-import-preview.ts';
import { folderSettingRefused, recordFolderSetting, spaceRecordOf } from './kb-routes.ts';
import type { KbRouteOptions } from './kb-routes.ts';
import type { RateLimiter } from './rate-limit.ts';
import { idParam, parseBody } from './tables.ts';

interface Session { Variables: { session: DbSession } }

/** The first setting of a folder: preview it, look at the preview again, apply it. Signed-in people only. Every answer is
 *  about who reads what, so none is cached. */
export function kbImportRoutes({ previews, limiter, audit, orchestrator }: Pick<KbRouteOptions, 'audit' | 'orchestrator'>
  & { previews: KbImportPreviews; limiter: RateLimiter }) {
  const routes = new Hono<Session>();
  const refuse = (c: Context, refusal: PreviewRefusal) => {
    if (refusal.refused === 'PREVIEW_STALE') {
      return c.json(kbImportStale.parse({ ...errorBody('PREVIEW_STALE'), reason: refusal.reason }), 409);
    }
    if (refusal.refused === 'UNCONFIRMED') {
      return c.json(kbImportUnconfirmed.parse({ ...errorBody('UNCONFIRMED'), missing: refusal.missing }), 422);
    }
    throw new ApiError(refusal.refused);
  };
  // Making, reading and applying a preview share one quota per person, across tabs.
  const counted = (session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) {
      throw new ApiError('RATE_LIMITED', '預覽太頻繁了，請等一分鐘再試。');
    }
  };

  routes.post('/kb/sources/:id/import-previews', async (c) => {
    c.header('cache-control', 'no-store');
    const session = c.get('session');
    const { folders } = await parseBody(c.req.raw, kbImportPreviewCreate);
    counted(session);
    const preview = await previews.create(session, c.req.param('id'), folders);
    return 'refused' in preview ? refuse(c, preview) : c.json(kbImportPreview.parse(preview), 201);
  });

  routes.get('/kb/sources/:id/import-previews/:previewId', async (c) => {
    c.header('cache-control', 'no-store');
    const session = c.get('session');
    counted(session);
    const preview = await previews.read(session, c.req.param('id'), idParam(KbImportPreviewId, c.req.param('previewId')));
    return 'refused' in preview ? refuse(c, preview) : c.json(kbImportPreview.parse(preview));
  });

  routes.post('/kb/sources/:id/import-previews/:previewId/apply', async (c) => {
    c.header('cache-control', 'no-store');
    const session = c.get('session');
    const { preview_version: version, confirmed } = await parseBody(c.req.raw, kbImportPreviewApply);
    const sourceId = c.req.param('id');
    const previewId = idParam(KbImportPreviewId, c.req.param('previewId'));
    counted(session);
    const applied = await previews.apply(session, sourceId, previewId, { version, confirmed },
      (tx, saved, folder) => recordFolderSetting(tx, { audit, orchestrator }, session, folder, saved, previewId));
    if (applied === 'already_set_up') throw new ApiError('NOT_AWAITING');
    if (typeof applied === 'string') throw folderSettingRefused(applied);
    if ('refused' in applied) return refuse(c, applied);
    return c.json(kbSpaceList.parse({ items: applied.folders.map(({ folder, setting }, index) =>
      spaceRecordOf(sourceId, { folder, setting: spaceSettingOf(setting) }, applied.saved[index].maxLevel,
        applied.saved[index].heldCount)) }));
  });

  return routes;
}

