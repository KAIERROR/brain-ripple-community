import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';
import { channelCreate, messageCreate } from '@brain-ripple/contracts/chat';
import { rail } from './nav.ts';
import { clockPasses } from './waits.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

/** Signs in as a fixture person and creates a private channel of their own; returns the page and the channel id. */
async function ownChannel(browser: Browser, who: 'alice' | 'lena', name: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByRole('textbox', { name: '訊息' }).or(rail(page)).first()).toBeVisible();
  const created = await page.request.post('/api/channels', { data: channelCreate.parse({ name, visibility: 'private', member_ids: [] }) });
  expect(created.status(), await created.text()).toBe(201);
  return { page, id: (await created.json() as { id: string }).id };
}

test('正式速率上限只留給 Lena：她 10 秒內第 21 則被擋 429；Alice 用放寬的上限連發 25 則都成功', async ({ browser }) => {
  const tag = crypto.randomUUID().slice(0, 6);

  const lena = await ownChannel(browser, 'lena', '正式上限 ' + tag);
  const lenaPost = (n: number) =>
    lena.page.request.post(`/api/channels/${lena.id}/messages`, { data: messageCreate.parse({ topic: '上限', body: `Lena 第 ${String(n)} 則 ${tag}` }) });
  let first = await lenaPost(1);
  if (first.status() === 429) {
    await expect.poll(async () => (first = await lenaPost(1)).status(), { timeout: 15_000, intervals: [500] }).toBe(201);
    // The service counts posts over 10 s: 2 s more, so the posts of an earlier try that are still counted go out of it.
    await clockPasses(lena.page, 2_000);
  }
  expect(first.status(), await first.text()).toBe(201);
  // The other 20 at once, so they land inside one 10-second window even on a loaded machine.
  const lenaPosts = await Promise.all(Array.from({ length: 20 }, (_, n) => lenaPost(n + 2)));
  // 20 per 10 s per person (chat.ts defaultRateLimits().post): with the first, 20 are stored and one is refused.
  expect(lenaPosts.map(response => response.status()).sort()).toEqual([...Array<number>(19).fill(201), 429]);
  const refused = lenaPosts.find(response => response.status() === 429);
  expect((await refused?.json() as { error: { code: string } }).error.code).toBe('RATE_LIMITED');

  const alice = await ownChannel(browser, 'alice', '放寬上限 ' + tag);
  const alicePosts = (await Promise.all(Array.from({ length: 25 }, (_, n) =>
    alice.page.request.post(`/api/channels/${alice.id}/messages`, { data: messageCreate.parse({ topic: '上限', body: `Alice 第 ${String(n + 1)} 則 ${tag}` }) }))))
    .map(response => response.status());
  expect(alicePosts).toEqual(Array<number>(25).fill(201));
});
