// The server cannot tell a message to be the one it has under that number (409 SENT_DIFFERENTLY). In each of the four places
// a message is written, on a wide and on a phone-sized page: the page says so, the words stay in the box, and the next
// press sends them under another number. Both answers are fake, so nothing is stored.
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { dmApiPaths } from '@brain-ripple/contracts/dm';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, openAgent, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';
import { closeContexts, dmWith, go, newRoom, opened, post, signIn, tagged, topicHash } from './s6p-95-shared.ts';

test.afterEach(closeContexts);

const sentence = '這則訊息之前可能已經送到，系統無法確認是不是同一則，這次沒有再送。請先看對話裡有沒有；確定要再送一次，再按送出。';
const sizes = [['wide', { width: 1280, height: 800 }], ['narrow', { width: 390, height: 844 }]] as const;

async function saysSo(page: Page, path: string, boxName: string, name: string) {
  const keys: unknown[] = [];
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'POST') { await route.fallback(); return; }
    keys.push((route.request().postDataJSON() as { client_key?: unknown }).client_key);
    // The first press of each size is refused that way, the second one only fails.
    await route.fulfill(keys.length % 2 === 1
      ? { status: 409, json: { error: { code: 'SENT_DIFFERENTLY', message: sentence, retryable: false } } }
      : { status: 500, json: { error: { code: 'INTERNAL', message: 'fake', retryable: false } } });
  });
  const box = page.getByRole('textbox', { name: boxName, exact: true });
  const send = page.locator('form').filter({ has: box }).getByRole('button', { name: '送出', exact: true });
  const said = page.getByRole('alert').filter({ hasText: sentence });
  for (const [size, viewport] of sizes) {
    await page.setViewportSize(viewport);
    // At phone width an open second column lies over the page.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    const before = keys.length;
    const words = '假資料：明天十點開會，' + size;
    await box.fill(words);
    await send.click();
    await expect(said).toBeVisible();
    await expect(box).toHaveText(words);
    await expect(box).toBeInViewport({ ratio: 1 });
    await said.scrollIntoViewIfNeeded();
    await picture(page, `${name}-${size}`, [said]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await send.click();
    await expect.poll(() => keys.length).toBe(before + 2);
    await expect(said).toHaveCount(0);
    await expect(box).toHaveText(words);
    expect(keys.slice(before)).toEqual([expect.any(String), expect.any(String)]);
    expect(keys[before + 1]).not.toBe(keys[before]);
  }
}

test('a channel says that a message may have arrived before, and keeps the words', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await newRoom(alice, bob);
  await post(alice, channel.id, '會議', '假資料：第一則');
  await go(alice, topicHash(channel.id, '會議'));
  await opened(alice);
  await saysSo(alice, `/api/channels/${channel.id}/messages`, '訊息', 'sent-differently-channel');
});

test('a direct message says that it may have arrived before, and keeps the words', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const dm = await dmWith(alice, bob);
  await go(alice, '#/dm/' + dm);
  await opened(alice);
  await saysSo(alice, `/api/dms/${dm}/messages`, '訊息', 'sent-differently-dm');
});

test('the conversation with an Agent says that a message may have arrived before, and keeps the words', async ({ page }) => {
  await page.goto('/?as=frank');
  await signInHere(page);
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: 'Sent ' + tagged(), kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  await page.reload();
  await openAgent(page, agent.name);
  await saysSo(page, dmApiPaths.messages(agent.id), '給 Agent 的訊息', 'sent-differently-agent');
});

test('the conversation with my 幕僚 says that a message may have arrived before, and keeps the words', async ({ page }) => {
  await page.goto('/?as=frank');
  await signInHere(page);
  await category(page, 'Agent');
  await sidebar(page).getByRole('button', { name: /^我的幕僚/ }).click();
  await saysSo(page, agentApiPaths.staffRequests, '給幕僚的訊息', 'sent-differently-staff');
});
