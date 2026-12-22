import { expect } from '@playwright/test';
import type { APIResponse, Page } from '@playwright/test';
import { kbApiPaths, kbImportPreview, kbImportStale } from '@brain-ripple/contracts/kb';

/** Whether an apply was refused only because something the preview was made of changed meanwhile. */
async function wentStale(applied: APIResponse) {
  if (applied.status() !== 409) return false;
  const refusal = kbImportStale.safeParse(await applied.json());
  return refusal.success && refusal.data.reason === 'stale';
}

/** Saves a folder setting over the API the way the page does: a folder that is set up already takes a PUT, the first
 *  setting of one goes through a preview whose every listed item is confirmed. Specs that run beside this one change
 *  members and access, which makes the preview stale: then it is made and confirmed again, for three applies and 15
 *  seconds at most. Every other refusal is the answer. Answers the last status. FAKE data only. */
export async function saveFolder(page: Page, sourceId: string, data: { folder: string } & Record<string, unknown>) {
  const put = await page.request.put(kbApiPaths.sourceSpaces(sourceId), { data });
  if (put.status() !== 409 || (await put.json() as { error?: { code?: string } }).error?.code !== 'PREVIEW_REQUIRED') return put.status();
  // Applying a preview always expects a waiting folder, so there is nothing to say about it.
  const setting = Object.fromEntries(Object.entries(data).filter(([name]) => name !== 'folder' && name !== 'expect_awaiting'));
  const body = { folders: [{ folder: data.folder, setting }] };
  const until = Date.now() + 15_000;
  for (let applies = 1; ; applies += 1) {
    // A preview is refused while a permission change is still on its way.
    let made = await page.request.post(kbApiPaths.importPreviews(sourceId), { data: body });
    await expect.poll(async () => {
      if (made.status() === 503) made = await page.request.post(kbApiPaths.importPreviews(sourceId), { data: body });
      return made.status();
    }, { timeout: Math.max(1, until - Date.now()) }).not.toBe(503); // 0 would be no limit.
    if (made.status() !== 201) return made.status();
    const preview = kbImportPreview.parse(await made.json());
    const applied = await page.request.post(kbApiPaths.importPreviewApply(sourceId, preview.preview_id), { data: {
      preview_version: preview.preview_version, confirmed: preview.folders.flatMap(({ items }) => items.map(item => item.item_id)),
    } });
    if (applies === 3 || Date.now() >= until || !await wentStale(applied)) return applied.status();
  }
}
