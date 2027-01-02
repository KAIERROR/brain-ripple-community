import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { dmApiPaths } from '@brain-ripple/contracts/dm';

import { openAgent, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

// What a message is sent with stays with it: while it waits in the list, when it comes back, and when it is sent again.
// Made-up data. A limit is read back from the page the way a person sees it: the levels button of the message box.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const slow = { timeout: 15_000 };

const box = (page: Page) => page.getByRole('textbox', { name: '給 Agent 的訊息' });
const mine = (page: Page) => page.getByRole('list', { name: 'Agent 私訊' }).locator('.staff-user');
const turn = (page: Page) => page.getByRole('list', { name: 'Agent 私訊' }).locator('.turn').last();
const queued = (page: Page) => page.getByRole('list', { name: '排入的指示' });
const approve = (page: Page) => page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' }).getByRole('button', { name: '核准這一次' });
const automatic = (page: Page) => page.getByRole('button', { name: '自動判斷權限' });
const answerOnly = (page: Page) => page.getByRole('button', { name: /動作最高到 A0 只回答$/ });

/** The page with made-up data, in the conversation with 研究助理. */
async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await openAgent(page, '研究助理');
  await expect(page.getByRole('heading', { name: '私訊：研究助理' })).toBeVisible();
}

/** The real page, in the conversation with a new Agent that no computer runs: its work waits until it is stopped. */
async function openReal(page: Page) {
  await page.goto('/?as=frank');
  await signInHere(page);
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: 'Queue ' + crypto.randomUUID().slice(0, 6), kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  await page.reload();
  await openAgent(page, agent.name);
  await expect(page.getByRole('heading', { name: '私訊：' + agent.name })).toBeVisible();
  return agent;
}

async function onlyAnswer(page: Page) {
  await automatic(page).click();
  await page.getByLabel('動作上限').selectOption('A0');
}

async function say(page: Page, text: string) {
  await box(page).fill(text);
  await box(page).press('Enter');
}

test('in the browser: an action limit chosen for a queued message is the limit of the work it starts', async ({ page }) => {
  await openMock(page);
  await say(page, '[A3] 寄驗收摘要給客戶');
  await expect(approve(page)).toBeVisible(slow);
  await onlyAnswer(page);
  await say(page, '[失敗] 只回答，不要動手');
  await expect(queued(page)).toContainText('動作上限 A0 只回答');
  await expect(automatic(page)).toBeVisible();
  await approve(page).click();
  await expect(mine(page).last()).toContainText('只回答，不要動手', slow);
  await expect(queued(page)).toHaveCount(0);
  // The box is on automatic, so the limit shown after copying is the one the work was started with.
  await turn(page).getByRole('button', { name: '複製原指示' }).click(slow);
  await expect(box(page)).toHaveText('[失敗] 只回答，不要動手');
  await expect(answerOnly(page)).toBeVisible();
});

test('in the browser: queued messages with different limits go out one after the other', async ({ page }) => {
  await openMock(page);
  await say(page, '[A3] 第一件');
  await expect(approve(page)).toBeVisible(slow);
  await onlyAnswer(page);
  await say(page, '[A3] 第二件');
  await say(page, '第三件');
  await expect(queued(page).getByRole('listitem')).toHaveCount(2);
  await approve(page).click();
  await expect(mine(page)).toHaveCount(2, slow);
  await expect(mine(page).last()).toContainText('第二件');
  await expect(mine(page).last()).not.toContainText('第三件');
  // The second one waits for its approval, and the third for the second.
  await expect(approve(page)).toBeVisible(slow);
  await expect(mine(page)).toHaveCount(2);
  await expect(queued(page).getByRole('listitem')).toHaveCount(1);
  await expect(queued(page)).toContainText('第三件');
  await approve(page).click();
  await expect(mine(page)).toHaveCount(3, slow);
  await expect(mine(page).last()).toContainText('第三件');
  await expect(queued(page)).toHaveCount(0);
});

test('in the browser: when the first queued message cannot be sent, the ones after it stay in the list too', async ({ page }) => {
  await openMock(page);
  await say(page, '[A3] 第一件');
  await expect(approve(page)).toBeVisible(slow);
  await onlyAnswer(page);
  await say(page, '[送出失敗] 第二件');
  await say(page, '第三件');
  await approve(page).click();
  await expect(page.getByRole('alert').filter({ hasText: '排入的指示沒有送出，留在清單裡。' })).toBeVisible(slow);
  await expect(queued(page).getByRole('listitem').filter({ hasText: '不會自動送出' })).toHaveCount(2);
  // Other work that ends does not send them either.
  await say(page, '另一件');
  await expect(mine(page).last()).toContainText('另一件');
  await expect(turn(page)).toHaveAttribute('data-status', 'succeeded', slow);
  await expect(queued(page).getByRole('listitem').filter({ hasText: '不會自動送出' })).toHaveCount(2);
  await expect(mine(page)).toHaveCount(2);
});

test('in the browser: a message that fails while another page is open is back in the box with its limit', async ({ page }) => {
  const agent = await openReal(page);
  const gate: { open?: () => void } = {};
  const opened = new Promise<void>(resolve => { gate.open = resolve; });
  let asked = 0;
  await page.route(url => url.pathname === dmApiPaths.messages(agent.id), async route => {
    if (route.request().method() !== 'POST') { await route.fallback(); return; }
    asked += 1;
    await opened;
    await route.fulfill({ status: 500, json: {} });
  });
  await onlyAnswer(page);
  await say(page, '只問一個問題');
  await expect.poll(() => asked).toBe(1);
  await sidebar(page).getByRole('button', { name: '首頁' }).click();
  await expect(page.getByRole('heading', { name: '私訊：' + agent.name })).toHaveCount(0);
  await openAgent(page, agent.name);
  await expect(box(page)).toHaveText('');
  await expect(automatic(page)).toBeVisible();
  gate.open?.();
  await expect(box(page)).toHaveText('只問一個問題');
  await expect(answerOnly(page)).toBeVisible();
});

test('in the browser: work that is run again has the limit that was chosen for it', async ({ page }) => {
  const agent = await openReal(page);
  const sent: unknown[] = [];
  await page.route(url => url.pathname === dmApiPaths.messages(agent.id), async route => {
    if (route.request().method() === 'POST') sent.push(route.request().postDataJSON());
    await route.fallback();
  });
  await onlyAnswer(page);
  await say(page, '整理名單');
  const stop = page.getByRole('button', { name: '停止', exact: true });
  await stop.click(slow);
  await expect(automatic(page)).toBeVisible();
  await turn(page).getByRole('button', { name: '重新執行' }).click(slow);
  await expect(mine(page)).toHaveCount(2);
  expect(sent).toHaveLength(2);
  for (const request of sent) expect(request).toMatchObject({ body: '整理名單', conversation: 'continue', advanced: { action_level: 'A0' } });
  await stop.click(slow);
});

// Pictures of the list and of the message box, for a review to look at. The words come from the page with made-up data.
const phone = { width: 390, height: 844 };
const composer = (page: Page) => page.getByRole('form', { name: '私訊 Agent' });
const waiting = (page: Page) => queued(page).getByRole('listitem');
const notStarted = '這則原本要接著前面那則「新對話」問，但那則沒有先送出。直接送不會開新對話，請確認後再送出。';

/** The conversation on a phone. The list of Agents lies over it there until it is closed. */
async function openPhone(page: Page) {
  await page.setViewportSize(phone);
  await openMock(page);
  const close = sidebar(page).getByRole('button', { name: '收起' });
  if (await close.isVisible()) await close.click();
}

/** Scrolls to what the picture is about, and takes it when the page is not wider than the window. */
async function pictureOf(page: Page, name: string, shown: readonly [Locator, ...Locator[]]) {
  for (const target of shown) await target.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await picture(page, name, shown);
}

async function picturesOfTheList(page: Page, size: 'wide' | 'narrow') {
  await say(page, '[A3] 第一件');
  await expect(approve(page)).toBeVisible(slow);
  await onlyAnswer(page);
  await page.getByLabel('資料等級').selectOption('public');
  await say(page, '[送出失敗] 第二件');
  await say(page, '第三件');
  await expect(waiting(page)).toHaveCount(2);
  await expect(waiting(page).first()).toContainText('動作上限 A0 只回答 · 資料等級 公開');
  await expect(waiting(page).last()).toContainText('第三件');
  await expect(waiting(page).last()).not.toContainText(/動作上限|資料等級/);
  await pictureOf(page, 'queued-settings-' + size, [queued(page)]);

  await approve(page).click();
  const failed = page.getByRole('alert').filter({ hasText: '排入的指示沒有送出，留在清單裡。' });
  await expect(failed).toBeVisible(slow);
  await expect(waiting(page).filter({ hasText: '不會自動送出' })).toHaveCount(2);
  await pictureOf(page, 'queued-not-sent-' + size, [failed, queued(page)]);
}

async function picturesOfNotStarted(page: Page, size: 'wide' | 'narrow') {
  await say(page, '[A3] 第一件');
  await expect(approve(page)).toBeVisible(slow);
  await composer(page).getByRole('button', { name: '加入內容' }).click();
  await composer(page).getByRole('button', { name: '＋ 新對話' }).click();
  await say(page, '整理客戶名單');
  await say(page, '再依地區分組');
  await expect(waiting(page)).toHaveCount(2);
  await expect(waiting(page).first()).toContainText('新對話');
  await waiting(page).first().getByRole('button', { name: '移除' }).click();
  await expect(waiting(page)).toHaveCount(1);
  await expect(waiting(page)).toContainText('再依地區分組');
  await expect(waiting(page)).toContainText('不會自動送出');
  await expect(waiting(page)).toContainText(notStarted);
  await pictureOf(page, 'queued-start-removed-' + size, [queued(page)]);

  await waiting(page).getByRole('button', { name: '編輯' }).click();
  await expect(box(page)).toHaveText('再依地區分組');
  await expect(queued(page)).toHaveCount(0);
  const note = composer(page).getByRole('status').filter({ hasText: notStarted });
  await expect(note).toBeVisible();
  await pictureOf(page, 'queued-back-in-box-' + size, [note, box(page)]);
}

/** 重試 pressed twice while the Agent waits for an approval. The page may have shown the first press by then, or not. */
async function retriedTwice(page: Page, size: 'wide' | 'narrow') {
  await say(page, '[失敗] 整理客戶名單');
  const again = page.getByRole('list', { name: 'Agent 私訊' }).getByRole('button', { name: '重試' });
  await expect(again).toBeVisible(slow);
  await say(page, '[A3] 寄驗收摘要給客戶');
  await expect(approve(page)).toBeVisible(slow);
  await again.dblclick();
  await expect(waiting(page)).toHaveCount(1);
  await again.click();
  await expect(waiting(page)).toHaveCount(1);
  await expect(waiting(page)).toContainText('整理客戶名單');
  await expect(mine(page)).toHaveCount(2);
  await pictureOf(page, 'retry-in-list-' + size, [queued(page)]);

  await approve(page).click();
  await expect(mine(page)).toHaveCount(3, slow);
  await expect(mine(page).last()).toContainText('整理客戶名單');
  await expect(queued(page)).toHaveCount(0);
  await expect(turn(page)).toHaveAttribute('data-status', 'failed', slow);
  await expect(mine(page)).toHaveCount(3);
  await pictureOf(page, 'retry-sent-once-' + size, [mine(page).last()]);
}

test('in the browser: on a wide screen a retry pressed more than once waits in the list once and goes out once', async ({ page }) => {
  await openMock(page);
  await retriedTwice(page, 'wide');
});

test('in the browser: on a phone a retry pressed more than once waits in the list once and goes out once', async ({ page }) => {
  await openPhone(page);
  await retriedTwice(page, 'narrow');
});

test('in the browser: on a wide screen the list of queued messages is whole, also after one could not be sent', async ({ page }) => {
  await openMock(page);
  await picturesOfTheList(page, 'wide');
});

test('in the browser: on a phone the list of queued messages is whole, also after one could not be sent', async ({ page }) => {
  await openPhone(page);
  await picturesOfTheList(page, 'narrow');
});

test('in the browser: on a wide screen a message says that its new conversation was not started, in the list and in the box', async ({ page }) => {
  await openMock(page);
  await picturesOfNotStarted(page, 'wide');
});

test('in the browser: on a phone a message says that its new conversation was not started, in the list and in the box', async ({ page }) => {
  await openPhone(page);
  await picturesOfNotStarted(page, 'narrow');
});
