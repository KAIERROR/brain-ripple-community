import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { channelCreate } from '@brain-ripple/contracts/chat';
import { category, messageAdd, rail, sidebar } from './nav.ts';
import { clockPasses } from './waits.ts';

/** chat-refresh.ts catchUpGapMs (the web app's module is not loaded here). */
const catchUpGapMs = 5_000;

test('成員名單讀取遇到 503：其他清單照常顯示，私訊一連串進來只補抓一次，回到視窗時補抓，錯誤訊息消失', async ({ browser }) => {
  const tag = crypto.randomUUID().slice(0, 6);
  const setup = await browser.newContext();
  const own = await setup.newPage();
  await own.goto('/?as=gina');
  await own.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(own)).toBeVisible();
  const room = '清單照常 ' + tag;
  expect((await own.request.post('/api/channels', { data: channelCreate.parse({ name: room, visibility: 'private', member_ids: [] }) })).status()).toBe(201);
  await setup.close();

  const context = await browser.newContext();
  const page = await context.newPage();
  let busy = true;
  let reads = 0;
  await page.route('**/api/members', async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    reads += 1;
    if (busy) await route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: 'x', retryable: true } } });
    else await route.continue();
  });
  const channels = page.waitForResponse(response => new URL(response.url()).pathname === '/api/channels'
    && response.request().method() === 'GET' && response.status() === 200);
  await page.goto('/?as=gina');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();

  const banner = page.locator('.error.banner');
  await expect(banner).toHaveText('服務暫時忙碌，請稍後再試。');
  // The page's own read and the one when the realtime connection is there, each sent once more by itself.
  await expect.poll(() => reads).toBe(4);
  await channels;
  await category(page, '訊息');
  await expect(sidebar(page).getByRole('button', { name: new RegExp('# ' + room) })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('503-sidebar-channels.png') });

  const ginaId = ((await (await page.request.get('/api/me')).json()) as { user_id: string }).user_id;
  const other = await browser.newContext();
  const heidi = await other.newPage();
  await heidi.goto('/?as=heidi');
  await heidi.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(heidi)).toBeVisible();
  const dm = (await (await heidi.request.post('/api/dms', { data: { user_id: ginaId } })).json()) as { id: string };
  const burst = reads;
  const began = Date.now();
  for (let index = 1; index <= 3; index += 1) {
    expect((await heidi.request.post(`/api/dms/${dm.id}/messages`, { data: { body: '連發 ' + tag + ' ' + String(index) } })).status()).toBe(201);
    await expect(sidebar(page).getByLabel(String(index) + ' 則未讀')).toBeVisible();
    // Spread over time, so the reads allowed (one per catchUpGapMs) are counted from the time gone by.
    await clockPasses(page, 800);
  }
  const gaps = Math.floor((Date.now() - began) / catchUpGapMs);
  expect(reads - burst).toBeLessThanOrEqual(2 * (1 + gaps));
  await other.close();

  busy = false;
  const before = reads;
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(banner).toHaveCount(0);
  await context.close();
});

const sidebarLists = ['/api/unread', '/api/channels', '/api/dms', '/api/members'];
async function busyOnce(page: Page, path: string) {
  let reads = 0;
  await page.route('**' + path, async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    reads += 1;
    if (reads === 1) await route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: 'x', retryable: true } } });
    else await route.continue();
  });
  return () => reads;
}

for (const { name, link, who, path, shown } of [
  { name: '人員與權限', link: '人員與權限', who: 'alice', path: '/api/members/details', shown: (page: Page) => page.locator('li[data-member]').first() },
  { name: '邀請', link: '邀請', who: 'gina', path: '/api/invitations', shown: (page: Page) => page.getByRole('form', { name: '邀請成員' }) },
]) {
  test(`${name}的清單第一次回 503（權限同步中）：自動再讀一次，照常顯示，不出錯誤`, async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const read = (wanted: string) => page.waitForResponse(response => new URL(response.url()).pathname === wanted
      && response.request().method() === 'GET' && response.status() === 200);
    let connected = false;
    page.on('websocket', socket => { socket.on('framereceived', frame => { connected ||= String(frame.payload).includes('"type":"hello"'); }); });
    await page.goto('/?as=' + who);
    // The app reads the invitations right after signing in too (the company's cards on the home page): wait for that
    // read as well, so the one counted below is the page's own.
    const listed = Promise.all([...sidebarLists, ...(path === '/api/invitations' ? [path] : [])].map(read));
    await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
    await expect(rail(page)).toBeVisible();
    await listed;
    // The lists are read again when the realtime connection is there: not one of the reads counted below.
    await expect.poll(() => connected).toBe(true);
    await category(page, '設定');
    const reads = await busyOnce(page, path);
    const answered = read(path);
    await sidebar(page).getByRole('button', { name: link, exact: true }).click();
    await answered;
    await expect(shown(page)).toBeVisible();
    await expect(page.locator('.content').getByRole('alert')).toHaveCount(0);
    expect(reads()).toBe(2);
    await context.close();
  });
}

test('開新私訊時，晚到的舊清單不會把剛開的私訊蓋掉', async ({ browser }, testInfo) => {
  const signIn = async (who: string) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto('/?as=' + who);
    await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
    await expect(rail(page)).toBeVisible();
    return { context, page };
  };
  // Bob is a member (listed under 新私訊) once he has signed in.
  await (await signIn('bob')).context.close();
  const { context, page } = await signIn('gina');
  await category(page, '訊息');
  const start = async () => { await (await messageAdd(page)).getByRole('button', { name: '新私訊' }).click(); };
  await expect(sidebar(page).getByRole('button', { name: '新增頻道或私訊' })).toBeVisible();
  // Bob is in the list before any read is held: Gina's first member list can lack him (fresh database, parallel
  // sign-ins), and the read that brings him must not be the held one. Then leave, so 新私訊 reads again below.
  const bob = page.getByRole('button', { name: '傳私訊給 Bob' });
  await start();
  await expect(bob).toBeVisible();
  await (await messageAdd(page)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await expect(bob).toHaveCount(0);

  let release: () => void = () => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/dms', async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    await route.fulfill({ json: { items: [] } });
  });
  await page.route('**/api/members', async route => { await held; await route.continue(); });
  const reading = page.waitForRequest(request => new URL(request.url()).pathname === '/api/members');
  await start();
  await reading;
  await bob.click();
  const title = page.getByRole('heading', { level: 1, name: 'Bob' });
  await expect(title).toBeVisible();

  const late = page.waitForResponse(response => new URL(response.url()).pathname === '/api/members');
  release();
  await (await late).finished();
  // Two frames: the late lists are on screen.
  await page.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
  await expect(title).toBeVisible();
  await page.getByRole('textbox', { name: '訊息', exact: true }).fill('＠');
  await expect(page.getByRole('option')).toHaveText(['Bob']);
  await page.screenshot({ path: testInfo.outputPath('s6p-39j-dm-kept.png') });
  await context.close();
});
