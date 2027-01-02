import { crc32, deflateSync } from 'node:zlib';
import {
  channelCreate, channelFilePaths, channelRecord, dmFileUpload, dmMessageCreate, dmMessageRecord, dmOpen, dmPersonPaths, dmRecord, memberList,
  messageCreate, messageRecord,
} from '@brain-ripple/contracts/chat';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { signInHere } from './nav.ts';
import { picture } from './picture.ts';

/** FAKE picture: 1600×900, one colour. */
function photo() {
  const part = (kind: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(1600, 0);
  head.writeUInt32BE(900, 4);
  head.set([8, 2], 8);
  const row = Buffer.concat([Buffer.alloc(1), Buffer.alloc(1600 * 3, Buffer.from([0x5b, 0x8d, 0xb8]))]);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), part('IHDR', head),
    part('IDAT', deflateSync(Buffer.concat(Array.from({ length: 900 }, () => row)))), part('IEND', Buffer.alloc(0))]);
}

const longName = '第三季門市改裝與開幕活動的分工說明以及每一週要交的東西（假資料）最後一版.md';
const markdownChange = [
  '```diff',
  '--- a/src/total.ts',
  '+++ b/src/total.ts',
  '@@ -14,1 +14,1 @@',
  '-const total = subtotal;',
  '+const total = subtotal + tax + shipping + serviceFee + packagingFee - discount - credit;',
  '```',
].join('\n');
const files = {
  [longName]: { mimeType: 'text/markdown', buffer: Buffer.from('# 分工說明（假資料）\n\n**重點**：先看這一段。\n\n| 誰 | 做什麼 |\n| --- | --- |\n| 甲 | 場地 |\n| 乙 | 文宣 |\n\n'
    + Array.from({ length: 60 }, (_, at) => `- 第 ${String(at + 1)} 件事`).join('\n') + '\n\n' + markdownChange) },
  '筆記.txt': { mimeType: 'text/plain', buffer: Buffer.from('第一行（假資料）\n<b>不是粗體</b>\n') },
  '現場.png': { mimeType: 'image/png', buffer: photo() },
  '報價.pdf': { mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% FAKE\n%%EOF\n') },
};

/** Posts as the person signed in, and gives what the server made. */
async function post(page: Page, path: string, options: Parameters<Page['request']['post']>[1]) {
  // Waits out the per-person limits, which other tests of Alice's count toward.
  let response = await page.request.post(path, options);
  for (let waited = 0; response.status() === 429 && waited < 70_000; waited += 2000) {
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
    response = await page.request.post(path, options);
  }
  expect(response.ok(), path + ' ' + String(response.status())).toBe(true);
  return await response.json() as unknown;
}

/** Uploads a file to a conversation, and gives its id. */
async function uploaded(page: Page, path: string, file: { name: string; mimeType: string; buffer: Buffer }) {
  const upload = dmFileUpload.parse(await post(page, path, { multipart: { file } }));
  if (upload.status !== 'ready') throw new Error(file.name + ' was refused');
  return upload.id;
}

/** A channel of Alice's own: a message with the four files, between two long ones. */
async function channelWithFiles(page: Page, visibility: 'public' | 'private' = 'private') {
  const label = crypto.randomUUID().slice(0, 8);
  await page.goto('/?as=alice');
  await signInHere(page);
  const channel = channelRecord.parse(await post(page, '/api/channels', { data: channelCreate.parse({ name: '看附檔 ' + label, visibility }) })).id;
  const ids: string[] = [];
  for (const [name, file] of Object.entries(files)) ids.push(await uploaded(page, channelFilePaths.files(channel), { name, ...file }));
  const say = async (data: Parameters<typeof messageCreate.parse>[0]) =>
    messageRecord.parse(await post(page, '/api/channels/' + channel + '/messages', { data: messageCreate.parse(data) })).id;
  const long = (where: string) => say({ topic: '附檔', body: Array.from({ length: 60 }, (_, at) => where + '的第 ' + String(at + 1) + ' 行').join('\n') });
  await long('前面');
  const id = await say({ topic: '附檔', body: '四個檔案（假資料）', file_ids: ids });
  await long('後面');
  await page.goto('/#/channel/' + channel + '/' + encodeURIComponent('附檔'));
  // Until its first page is there the list may still be put at its end.
  await expect(page.getByRole('list', { name: '訊息' })).toHaveAttribute('aria-busy', 'false');
  const line = page.locator(`li.message[data-id="${id}"]`);
  await expect(line.getByRole('link', { name: '📎 筆記.txt' })).toBeVisible();
  return line;
}

test('頻道的附檔：Markdown、純文字、圖片直接在畫面上看；上一頁、Esc、關閉都回到原來的位置；PDF 照舊下載', async ({ page }) => {
  const line = await channelWithFiles(page);
  const list = page.getByRole('list', { name: '訊息' });
  const dialog = page.getByRole('dialog');
  const body = dialog.getByRole('region', { name: '檔案內容' });
  const address = page.url();
  /** Opens a file, looks at it, closes it: the page and its place are as they were. */
  const inPlace = async (name: string, look: () => Promise<void>, close: () => Promise<unknown>) => {
    const link = line.getByRole('link', { name });
    await link.scrollIntoViewIfNeeded();
    const before = await list.evaluate(element => element.scrollTop);
    expect(before).toBeGreaterThan(0);
    await link.click();
    await look();
    await close();
    await expect(dialog).toHaveCount(0);
    expect(page.url()).toBe(address);
    expect(await list.evaluate(element => element.scrollTop)).toBe(before);
  };

  // Markdown, laid out. The end of a name that is too long can still be read.
  const laidOut = dialog.getByRole('heading', { name: '分工說明（假資料）' });
  const change = body.getByRole('region', { name: '改動對照，可左右捲動' });
  await inPlace('📎 ' + longName, async () => {
    await expect(laidOut).toBeVisible();
    await expect(dialog.getByRole('heading', { name: longName })).toHaveText(/最後一版\.md · \d+ K?B$/);
    await dialog.getByRole('button', { name: '原文' }).click();
    await expect(body).toContainText('**重點**：先看這一段。');
    await expect(body).toContainText(markdownChange);
    await expect(change).toHaveCount(0);
  }, () => page.goBack());

  // Plain text, as written.
  await inPlace('📎 筆記.txt', async () => {
    await expect(body).toContainText('<b>不是粗體</b>');
    await picture(page, 'file-view-text-wide', [dialog]);
  }, () => page.keyboard.press('Escape'));

  // A picture: all of it, then at its own size.
  const shown = body.getByRole('img', { name: '現場.png' });
  await inPlace('現場.png', async () => {
    await expect.poll(() => shown.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1600);
    await expect(shown).toBeInViewport({ ratio: 1 });
    await picture(page, 'file-view-picture-wide', [dialog, shown]);
    await shown.click();
    await expect.poll(async () => (await shown.boundingBox())?.width).toBe(1600);
    await shown.click();
    await expect(shown).toBeInViewport({ ratio: 1 });
  }, () => dialog.getByRole('button', { name: '關閉' }).click());

  // At both widths.
  await line.getByRole('link', { name: '📎 ' + longName }).click();
  await expect(laidOut).toBeVisible();
  const wide = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const [name, size, width] of [['wide', wide, 640], ['phone', { width: 390, height: 844 }, 390]] as const) {
    await page.setViewportSize(size);
    await expect.poll(async () => {
      const box = await dialog.boundingBox();
      return box && [box.width, box.x + box.width, box.height];
    }).toEqual([width, size.width, size.height]);
    for (const part of [dialog.getByText('.md ·'), dialog.getByRole('link', { name: '下載' }), dialog.getByRole('button', { name: '關閉' }),
      dialog.getByRole('button', { name: '原文' })]) await expect(part).toBeInViewport({ ratio: 1 });
    await picture(page, 'file-view-markdown-' + name, [dialog]);

    const title = body.getByText('src/total.ts', { exact: true });
    const removed = change.locator('.diff-row.diff-del');
    const added = change.locator('.diff-row.diff-add');
    await expect(removed).toContainText('const total = subtotal;');
    await expect(added).toContainText('packagingFee - discount - credit;');
    await expect(removed.locator('.diff-number.old')).toHaveText('14');
    await expect(removed.locator('.diff-number.old')).toBeVisible({ visible: name === 'wide' });
    await expect(added.locator('.diff-number:not(.old)')).toHaveText('14');
    await expect(added.locator('.diff-number:not(.old)')).toBeVisible();
    await expect.poll(() => body.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
    if (name === 'phone') expect(await change.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);
    await change.evaluate(element => { element.scrollIntoView({ block: 'center', inline: 'nearest' }); });
    await picture(page, name === 'wide' ? 'file-view-diff-wide' : 'file-view-diff-narrow', [dialog, title, change]);
    await body.evaluate(element => { element.scrollTop = 0; });
  }
  await dialog.getByRole('button', { name: '關閉' }).click();
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize(wide);
  await line.getByRole('link', { name: '現場.png' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(shown).toBeInViewport({ ratio: 1 });
  await picture(page, 'file-view-picture-phone', [dialog, shown]);
  const saved = page.waitForEvent('download');
  await dialog.getByRole('link', { name: '下載' }).click();
  expect((await saved).suggestedFilename()).toBe('現場.png');
  await dialog.getByRole('button', { name: '關閉' }).click();
  await expect(dialog).toHaveCount(0);
  const row = line.locator('.dm-files li').filter({ hasText: '筆記.txt' });
  for (const [name, size] of [['phone', { width: 390, height: 844 }], ['wide', wide]] as const) {
    await page.setViewportSize(size);
    await row.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await picture(page, 'file-view-message-' + name, [row]);
  }

  // A PDF downloads when it is pressed, as before.
  const pdf = page.waitForEvent('download');
  await line.getByRole('link', { name: '📎 報價.pdf' }).click();
  expect((await pdf).suggestedFilename()).toBe('報價.pdf');
  await expect(dialog).toHaveCount(0);
});

test('檔案被移除或沒有權限時說明白；選取訊息的時候打開檔案，在裡面點一下不會改到選取', async ({ page }) => {
  // Messages are picked to become a work item in public channels only.
  const line = await channelWithFiles(page, 'public');
  const dialog = page.getByRole('dialog');
  const note = line.getByRole('link', { name: '📎 筆記.txt' });
  await line.hover();
  await line.getByRole('button', { name: /^更多：/ }).click();
  await page.getByRole('menuitem', { name: '升級成工作項／決策' }).click();
  const picked = line.getByRole('checkbox', { name: /^選取：/ });
  await expect(picked).toBeChecked();
  await note.click();
  await dialog.getByText('第一行（假資料）').click();
  await dialog.getByRole('button', { name: '關閉' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(picked).toBeChecked();

  await page.route(url => /\/files\/att_[^/]+$/.test(url.pathname), route =>
    route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'not shown as received', retryable: false } } }));
  await note.click();
  await expect(dialog.getByRole('alert')).toHaveText('找不到這個檔案，或你沒有權限。');
  await expect(dialog.getByRole('link')).toHaveCount(0);
  await dialog.getByRole('button', { name: '關閉' }).click();
  await expect(dialog).toHaveCount(0);
});

test('兩個人的私訊：附檔一樣直接在畫面上看，關掉就回到私訊', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  // No other test uses the direct message with Lena, so nothing else moves this one.
  const lena = memberList.parse(await (await page.request.get('/api/members')).json()).items.find(member => member.name === 'Lena');
  if (!lena) throw new Error('Lena is not in the workspace');
  const dm = dmRecord.parse(await post(page, '/api/dms', { data: dmOpen.parse({ user_id: lena.id }) })).id;
  const file = await uploaded(page, dmPersonPaths.files(dm), { name: longName, ...files[longName] });
  const { id } = dmMessageRecord.parse(await post(page, dmPersonPaths.messages(dm), {
    data: dmMessageCreate.parse({ body: '請先看（假資料）', file_ids: [file] }) }));
  await page.goto('/#/dm/' + dm);

  const row = page.locator(`li.message[data-id="${id}"] .dm-files li`);
  const dialog = page.getByRole('dialog');
  const wide = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const [name, size] of [['wide', wide], ['phone', { width: 390, height: 844 }]] as const) {
    await page.setViewportSize(size);
    await expect(row.getByRole('link')).toHaveText(['📎 ' + longName, '下載']);
    await row.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await picture(page, 'file-view-dm-message-' + name, [row]);
    await row.getByRole('link', { name: '📎 ' + longName }).click();
    await expect(dialog.getByRole('heading', { name: '分工說明（假資料）' })).toBeVisible();
    await picture(page, 'file-view-dm-' + name, [dialog]);
    await dialog.getByRole('button', { name: '關閉' }).click();
    await expect(dialog).toHaveCount(0);
  }
});
