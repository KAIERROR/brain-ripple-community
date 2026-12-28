import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { channelCreate, channelRecord, dmOpen, dmRecord, memberList } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { shownAtBothWidths } from './composer-pictures.ts';
import { category, messageAdd, rail } from './nav.ts';
import { showsRefusal, uploadRefusals } from './upload-refusals.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}

const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const pending = (page: Page) => page.getByRole('list', { name: '要送出的附檔' });
// A message row (its files are list items of their own inside it).
const message = (page: Page, text: string) => messages(page).locator('li.message').filter({ hasText: text });
const live = { timeout: 5000 };
// FAKE files: a 1×1 PNG, an SVG and a Markdown note.
const fixture = (name: string) => decodeURIComponent(new URL('./fixtures/s5t-files/' + name, import.meta.url).pathname);

test('頻道附檔：上傳、被拒說原因、只送附檔、對方即時看到預覽並下載，回覆也能附檔', async ({ browser }, testInfo) => {
  const suffix = Math.random().toString(36).slice(2, 8);
  const channelName = '附檔 ' + suffix;
  const [alice, bob] = await Promise.all(['alice', 'bob'].map(who => signIn(browser, who)));
  if (!alice || !bob) throw new Error('sign-in failed');
  for (const page of [alice, bob]) await category(page, '訊息');

  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(channelName);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + channelName }).click();
  await expect(bob.getByRole('heading', { name: '# ' + channelName })).toBeVisible();

  // Alice picks a picture and an SVG: the picture uploads, the SVG is refused with the reason and can be removed.
  // Once there is a file to send, the composer says who will see it.
  const audience = alice.getByRole('note').filter({ hasText: '看得到這些檔案' });
  await expect(audience).toHaveCount(0);
  await alice.getByLabel('附加檔案').setInputFiles([fixture('截圖.png'), fixture('logo.svg')]);
  const picked = pending(alice);
  await expect(picked.locator('li.ready')).toContainText('截圖.png');
  await expect(picked.locator('li.rejected')).toContainText('只能附文字、Markdown、PDF 或圖片。');
  await picked.getByRole('button', { name: '移除 logo.svg' }).click();
  await expect(picked.getByRole('listitem')).toHaveCount(1);
  await expect(audience).toHaveText('送出後，看得到這個公開頻道的人都看得到這些檔案，包括還沒加入的同事。');
  await shownAtBothWidths(alice, audience, testInfo, 'channel-file-audience');

  // Files only: no text needed.
  await alice.getByRole('button', { name: '送出' }).click();
  await expect(pending(alice).locator('li.ready')).toHaveCount(0);
  await expect(audience).toHaveCount(0);
  const sent = message(bob, '截圖.png');
  await expect(sent).toBeVisible(live);
  await expect(sent.getByRole('img', { name: '截圖.png' })).toBeVisible();
  await expect.poll(() => sent.getByRole('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);

  // Bob downloads it: the bytes, as an attachment that never renders as a page.
  const href = await sent.getByRole('link', { name: /截圖/ }).getAttribute('href');
  if (!href) throw new Error('no download link');
  const download = await bob.request.get(href);
  expect(download.status()).toBe(200);
  expect((await download.text()).slice(1, 4)).toBe('PNG');
  expect(download.headers()['x-content-type-options']).toBe('nosniff');
  expect(download.headers()['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'; sandbox");
  expect(download.headers()['content-disposition']).toMatch(/^attachment;/);

  // Bob replies with text and a Markdown file; Alice sees both live.
  await bob.getByLabel('附加檔案').setInputFiles(fixture('回覆.md'));
  await expect(pending(bob).locator('li.ready')).toBeVisible();
  const box = bob.getByRole('textbox', { name: '訊息' });
  await box.pressSequentially('看過了 ' + suffix);
  await box.press('Enter');
  const reply = message(alice, '看過了 ' + suffix);
  await expect(reply).toBeVisible(live);
  await expect(reply.getByRole('link', { name: /回覆\.md/ })).toBeVisible();
  await expect(reply.getByRole('img')).toHaveCount(0);
});

test('an upload over a limit says which limit in a channel, keeps the text and attaches nothing', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  await category(page, '訊息');
  const channelName = '附檔上限 ' + Math.random().toString(36).slice(2, 8);
  await (await messageAdd(page)).getByRole('button', { name: '建立頻道' }).click();
  await page.getByLabel('名稱').fill(channelName);
  await page.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(page.getByRole('heading', { name: '# ' + channelName })).toBeVisible();

  // The server's refusal, with other words than the screen's own.
  let code: string | undefined;
  const refused: string[] = [];
  await page.route(url => /^\/api\/channels\/[^/]+\/files$/.test(url.pathname), route => {
    if (!code) return route.fallback();
    refused.push(code);
    return route.fulfill({ status: 422, json: { error: { code, message: 'not shown as received', retryable: false } } });
  });
  const box = page.getByRole('textbox', { name: '訊息' });
  const draft = '會議重點寫到一半';
  await box.fill(draft);
  const picked = pending(page);
  const file = picked.locator('li.rejected');
  for (const refusal of uploadRefusals) {
    code = refusal.code;
    await page.getByLabel('附加檔案').setInputFiles(fixture('回覆.md'));
    await showsRefusal(page, 'channel-upload-' + refusal.name, { file, reason: file.locator('small'), shown: refusal.shown, box, draft });
    await expect(file).toContainText('回覆.md');
    await expect(picked.getByRole('listitem')).toHaveCount(1);
    await expect(picked).not.toContainText('not shown as received');
    if (refusal !== uploadRefusals.at(-1)) await picked.getByRole('button', { name: '移除 回覆.md' }).click();
  }
  expect(refused).toEqual(uploadRefusals.map(refusal => refusal.code));

  // The text still goes out, without the refused file.
  const sending = page.waitForRequest(request => request.method() === 'POST'
    && /^\/api\/channels\/[^/]+\/messages$/.test(new URL(request.url()).pathname));
  await page.getByRole('button', { name: '送出' }).click();
  expect(((await sending).postDataJSON() as { file_ids?: string[] }).file_ids ?? []).toEqual([]);
  await expect(message(page, draft)).toBeVisible(live);
  await expect(message(page, draft).getByRole('link', { name: /回覆\.md/ })).toHaveCount(0);
});

test('附檔送出前說誰看得到：私人頻道是頻道裡的人，群組私訊是群組裡的人；拿掉檔案就不說', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const headers = { origin: new URL(alice.url()).origin };
  const { items } = memberList.parse(await (await alice.request.get('/api/members', { headers })).json());
  const others = ['Bob', 'Carol'].map(name => items.find(member => member.name === name)?.id ?? '');
  const room = await alice.request.post('/api/channels', { headers, data: channelCreate.parse({
    name: '私人附檔 ' + Math.random().toString(36).slice(2, 8), visibility: 'private', member_ids: [] }) });
  expect(room.ok(), 'POST /api/channels ' + String(room.status())).toBe(true);
  const opened = await alice.request.post('/api/dms', { headers, data: dmOpen.parse({ user_ids: others }) });
  expect(opened.ok(), 'POST /api/dms ' + String(opened.status())).toBe(true);
  const group = dmRecord.parse(await opened.json());
  expect(group.kind).toBe('group');

  const audience = alice.getByRole('note').filter({ hasText: '看得到這些檔案' });
  for (const [hash, sentence, picture] of [
    ['#/channel/' + channelRecord.parse(await room.json()).id, '送出後，頻道裡的人都看得到這些檔案。', 'private-channel-file-audience'],
    ['#/dm/' + group.id, '送出後，群組裡的人都看得到這些檔案。', 'group-file-audience'],
  ] as const) {
    await alice.goto('/' + hash);
    await alice.reload();
    await alice.getByLabel('附加檔案').setInputFiles(fixture('回覆.md'));
    await expect(pending(alice).locator('li.ready')).toBeVisible();
    await expect(audience).toHaveText(sentence);
    await shownAtBothWidths(alice, audience, test.info(), picture);
    await pending(alice).getByRole('button', { name: '移除 回覆.md' }).click();
    await expect(audience).toHaveCount(0);
  }
});

test('核心圈移除帶附檔的訊息：移除者收不到即時移除通知，畫面也立刻拿掉附檔；雙方下載都是 404', async ({ browser }) => {
  const [alice, bob] = await Promise.all(['alice', 'bob'].map(who => signIn(browser, who)));
  if (!alice || !bob) throw new Error('sign-in failed');
  // Alice's live connection works, except that message.deleted never reaches her: only her own answer can clear
  // the line on her screen. The route applies to connections opened after it, hence the reload.
  await alice.routeWebSocket(/.*/, client => {
    const server = client.connectToServer();
    server.onMessage(frame => {
      if (typeof frame === 'string' && frame.includes('"message.deleted"')) return;
      client.send(frame);
    });
  });
  await alice.reload();
  await expect(rail(alice)).toBeVisible();
  for (const page of [alice, bob]) await category(page, '訊息');
  const channelName = '移除附檔 ' + Math.random().toString(36).slice(2, 8);
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(channelName);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + channelName }).click();
  await expect(bob.getByRole('heading', { name: '# ' + channelName })).toBeVisible();

  await alice.getByLabel('附加檔案').setInputFiles(fixture('回覆.md'));
  await expect(pending(alice).locator('li.ready')).toBeVisible();
  await alice.getByRole('button', { name: '送出' }).click();
  const sent = message(alice, '回覆.md');
  await expect(sent.getByRole('link', { name: /回覆\.md/ })).toBeVisible(live);
  const href = await sent.getByRole('link', { name: /回覆\.md/ }).getAttribute('href');
  if (!href) throw new Error('no download link');
  await expect(message(bob, '回覆.md').getByRole('link', { name: /回覆\.md/ })).toBeVisible(live);

  await sent.getByRole('button', { name: '更多：Alice 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await form.getByRole('radio', { name: '金鑰、密碼或權杖' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();
  await expect(alice.getByRole('status', { name: '移除結果' })).toContainText('訊息已移除');

  for (const page of [alice, bob]) {
    // The topic is renamed to 「已由管理員移除 · …」 too, so only the tombstone itself counts.
    await expect(messages(page).getByText('已由管理員移除', { exact: true })).toHaveCount(1, live);
    await expect(messages(page).getByRole('link', { name: /回覆\.md/ })).toHaveCount(0, live);
    expect((await page.request.get(href)).status()).toBe(404);
  }
});
