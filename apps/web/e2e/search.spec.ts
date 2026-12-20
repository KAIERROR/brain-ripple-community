import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord, messageCreate, messageRecord } from '@brain-ripple/contracts/chat';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { category } from './nav.ts';
import { readSynced } from './synced-read.ts';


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
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible({ timeout: 30_000 });
  return page;
}

/** Posts through the API, waiting out the per-person post limit (20 per 10 s) when it answers 429. */
async function post(page: Page, channelId: string, body: string) {
  for (;;) {
    const response = await page.request.post(`/api/channels/${channelId}/messages`, { data: messageCreate.parse({ topic: '搜尋驗收', body }) });
    if (response.status() !== 429) {
      expect(response.status()).toBe(201);
      return messageRecord.parse(await response.json());
    }
    await page.waitForTimeout(1000);
  }
}

test('搜尋：側欄搜尋、關鍵字標出、點結果跳回較早的原訊息；不在頻道的人搜不到', async ({ browser }) => {
  test.setTimeout(120_000);
  const word = '季度預算' + crypto.randomUUID().slice(0, 6);
  const [alice, erin, frank, carol] = await Promise.all(['alice', 'erin', 'frank', 'carol'].map(who => signIn(browser, who)));
  if (!alice || !erin || !frank || !carol) throw new Error('sign-in failed');

  const memberIds = await Promise.all([erin, frank].map(async page => meView.parse(await readSynced(page, '/api/me')).user_id));
  const data = channelCreate.parse({
    name: '搜尋 ' + crypto.randomUUID().slice(0, 8), visibility: 'private', member_ids: memberIds,
  });
  // Creating is limited to 10 a minute per person (chat.ts defaultRateLimits) and the full suite shares Alice: on a
  // 429 this waits for that window, at most 70 s, and the wait is added to the test's time limit.
  let created = await alice.request.post('/api/channels', { data });
  for (let waited = 0; created.status() === 429 && waited < 70_000; waited += 2000) {
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await alice.waitForTimeout(2000);
    created = await alice.request.post('/api/channels', { data });
  }
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  const target = await post(erin, channel.id, `請大家看 ${word} 的初稿，週五前回覆。`);
  // 52 newer messages in the same topic: the target is not on the first page (50) the conversation opens with.
  await Promise.all([erin, frank].map(async (page, half) => {
    for (let index = 0; index < 26; index += 1) await post(page, channel.id, `進度 ${String(half * 26 + index)}`);
  }));

  // Frank searches from the box of 訊息 (the home page has no column).
  await category(frank, '訊息');
  const box = frank.getByRole('navigation', { name: '工作區' }).getByRole('searchbox', { name: '搜尋訊息' });
  await box.fill(word);
  await box.press('Enter');
  await expect(frank.getByRole('heading', { name: '搜尋訊息' })).toBeVisible();
  const results = frank.getByRole('list', { name: '搜尋結果' });
  await expect(results.getByRole('listitem')).toHaveCount(1);
  await expect(frank.getByRole('status').filter({ hasText: '共 1 則符合。' })).toBeVisible();
  await expect(results.locator('mark')).toHaveText(word);
  await expect(results.getByRole('button')).toContainText('# ' + channel.name + ' · 搜尋驗收');

  // Click: the channel opens on that topic, scrolled to the original message, which is marked.
  await results.getByRole('button').click();
  await expect(frank.getByRole('heading', { name: '# ' + channel.name })).toBeVisible();
  expect(frank.url()).toContain(encodeURIComponent(target.id));
  const original = frank.getByRole('list', { name: '訊息' }).locator(`li[data-id="${target.id}"]`);
  await expect(original).toHaveClass(/focused/);
  await expect(original).toContainText(word);
  await expect(original).toBeInViewport();

  // Back to the results: the search is restored from the URL.
  await frank.goBack();
  await expect(frank.getByRole('list', { name: '搜尋結果' }).getByRole('listitem')).toHaveCount(1);

  // Carol is not in the private channel: nothing, and no count.
  await carol.goto('/#/search/' + encodeURIComponent('q=' + encodeURIComponent(word)));
  await expect(carol.getByText('找不到符合的訊息。')).toBeVisible();
  await expect(carol.getByRole('status').filter({ hasText: '共 0 則符合。' })).toBeVisible();
});
