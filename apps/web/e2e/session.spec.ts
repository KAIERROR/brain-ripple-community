import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmPastAgentList } from '@brain-ripple/contracts/dm';

import { answered, category, messageAdd, moreList, named, rail, sidebar, signInHere } from './nav.ts';

const signInButton = (page: Page) => page.getByRole('button', { name: '用 Google 帳號登入' });

/** The plain sign-in page: nothing meant for an account that is signed in but has not joined a workspace. */
async function expectPlainSignIn(page: Page) {
  await expect(signInButton(page)).toBeVisible();
  await expect(page.getByText('這個帳號還沒加入')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登出' })).toHaveCount(0);
}

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInButton(page).click();
  await expect(rail(page)).toBeVisible();
  return page;
}

const who = 'frank';

/** A draft in a new channel (drafts live in memory only, so the composer shows what the store holds). */
async function typeDraft(page: Page, text: string) {
  const channel = '登出驗收 ' + crypto.randomUUID().slice(0, 8);
  await category(page, '訊息');
  await (await messageAdd(page)).getByRole('button', { name: '建立頻道' }).click();
  await page.getByLabel('名稱').fill(channel);
  await page.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(page.getByRole('heading', { name: '# ' + channel })).toBeVisible();
  const box = page.getByRole('textbox', { name: '訊息' });
  await box.fill(text);
  await expect(box).toContainText(text);
  return box;
}

test('工作階段失效後只按「排程」：1 秒內回到登入頁，草稿清掉', async ({ browser }) => {
  const page = await signIn(browser, who);
  const draft = '失效前沒送出的草稿 ' + crypto.randomUUID().slice(0, 8);
  await typeDraft(page, draft);
  await page.evaluate(() => { localStorage.setItem('br-nav-pins', '["files"]'); });

  // 「更多」 is opened while the session still works: opening it asks the server for nothing.
  await category(page, '更多');
  const schedules = moreList(page).getByRole('button', { name: named('排程') });
  await expect(schedules).toBeVisible();

  // The session ends on the server (as if it expired). The answer also clears the cookie, as a sign-out does; that
  // the server refuses an old cookie is covered by the API's own tests.
  const ended = await page.request.post('/api/auth/sign-out', { headers: { origin: new URL(page.url()).origin }, data: {} });
  expect(ended.status()).toBe(200);

  // Whichever comes first; the other one settles quietly (no force, no longer wait).
  await Promise.race([
    schedules.click().catch(() => undefined),
    signInButton(page).waitFor().catch(() => undefined),
  ]);
  // The page learns it either from a request answered 401 or from the live connection, which closes without any HTTP
  // answer: wait for what the person sees, not for one of the two.
  await expect(page.getByRole('alert')).toHaveText('登入已失效，請重新登入。');
  await expect(signInButton(page)).toBeVisible({ timeout: 1000 });
  // No work is drawn.
  await expect(page.getByRole('button', { name: '新增工作項' })).toHaveCount(0);
  await expect(rail(page)).toHaveCount(0);
  await expectPlainSignIn(page);
  await expect(page.getByText(draft)).toHaveCount(0);
  expect(await page.evaluate(() => [localStorage.getItem('br-nav-pins'), localStorage.getItem('br-nav-clicks')])).toEqual([null, null]);
  await page.context().close();
});

test('a member who signs out sees the plain sign-in page', async ({ browser }, testInfo) => {
  const page = await signIn(browser, who);
  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  const [left] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/sign-out'),
    rail(page).getByRole('button', { name: '登出' }).click(),
  ]);
  expect(left.status()).toBe(200);
  await expect(rail(page)).toHaveCount(0);
  await expectPlainSignIn(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('signed-out.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expectPlainSignIn(page);
  await page.screenshot({ path: testInfo.outputPath('signed-out-phone.png') });
  // The page looks the same when it is opened again.
  await page.reload();
  await expectPlainSignIn(page);
  await page.context().close();
});

test('登出失敗（500）：清掉草稿但不顯示「已登出」，警告並可再試一次；再試成功才刪掉工作階段', async ({ browser, playwright }) => {
  const page = await signIn(browser, who);
  const box = await typeDraft(page, '登出前沒送出的草稿');
  const session = await page.context().cookies();
  await page.evaluate(() => { localStorage.setItem('br-nav-pins', '["files"]'); });

  await page.route('**/api/auth/sign-out', route => route.fulfill({ status: 500, body: '' }), { times: 1 });
  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();

  const warning = page.getByRole('alert').filter({ hasText: '登出沒有完成' });
  await expect(warning).toHaveText('登出沒有完成，你可能仍是登入狀態；只關閉瀏覽器視窗不會登出。請再按一次登出；如果一直失敗，請在瀏覽器清除這個網站的 Cookie，並聯絡管理員。使用共用電腦時，請開無痕視窗。再試一次');
  await expect(page.getByText('登入已失效')).toHaveCount(0);
  await expect(signInButton(page)).toHaveCount(0);
  await expect(rail(page)).toBeVisible();
  // The composer is a rich-text box: empty again, so 送出 is off.
  await expect(box).not.toContainText('登出前沒送出的草稿');
  await expect(page.getByRole('button', { name: '送出' })).toBeDisabled();
  // Still signed in on the server, which is why the warning says so.
  const still = await page.request.get('/api/auth/get-session');
  expect(((await still.json()) as { user?: { id: string } } | null)?.user?.id).toBeTruthy();

  const [retried] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/sign-out'),
    warning.getByRole('button', { name: '再試一次' }).click(),
  ]);
  // The server answers 200 only after deleting the session row and writing auth.logout in the same transaction
  // (apps/api/src/auth.ts); the old cookie no longer opens a session.
  expect(retried.status()).toBe(200);
  await expect(signInButton(page)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('br-nav-pins'))).toBeNull();
  const old = await playwright.request.newContext({ baseURL: new URL(page.url()).origin, storageState: { cookies: session, origins: [] } });
  expect(await (await old.get('/api/auth/get-session')).json()).toBeNull();
  await old.dispose();
  await page.context().close();
});

/** POSTs as this page's person, waiting out the per-person limits (429) like agents.spec.ts; the wait is added to the test's limit. */
async function postWaiting(page: Page, path: string, data: unknown) {
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post(path, { data });
    if (response.status() !== 429 || waited >= 70_000) return response;
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

test('換人登入：甲登出、乙在同一個視窗登入後，看不到甲的「已無法使用」，直接開甲的舊私訊網址也讀不到', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const page = await signIn(browser, who);
  const frankId = meView.parse(await (await page.request.get(agentApiPaths.me)).json()).user_id;
  const label = crypto.randomUUID().slice(0, 8);
  // Only Alice and Frank can use this Agent: it works in their private channel alone, so no other test sees it.
  const room = await postWaiting(alice, '/api/channels', channelCreate.parse({
    name: '換人登入 ' + label, visibility: 'private', member_ids: [frankId] }));
  expect(room.status()).toBe(201);
  const channelId = channelRecord.parse(await room.json()).id;
  const made = await postWaiting(alice, '/api/agents', agentCreate.parse({
    name: '換人登入-' + label, kind: 'team', runtime: 'cloud', home_channel_id: channelId, channel_scope_id: channelId,
    system_prompt: '回覆問題', model: { engine: 'claude', model: '' }, capability: { summary: '回覆問題' }, scope: {},
    position: 'inner', grants: [{ level: 'ask', subject: 'user', user_id: frankId }] }));
  expect(made.status()).toBe(201);
  const agentId = agentDetail.parse(await made.json()).id;
  const secret = '只有甲看得到的舊私訊 ' + label;
  expect((await page.request.post(agentApiPaths.agentDm(agentId), { data: { body: secret } })).status()).toBe(201);
  expect((await alice.request.patch('/api/agents/' + agentId, { data: {
    excluded: [{ subject: 'user', user_id: frankId }] } })).status()).toBe(200);

  // Frank still has the way back to it (so the checks on the next person below look for something that was there).
  const address = '/#/agent-dm/' + agentId;
  await page.goto(address);
  await page.reload();
  await expect(page.locator('.past-agent-dm')).toContainText(secret);
  await category(page, 'Agent');
  await expect(sidebar(page).locator('details.past-agents')).toBeVisible();

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  await expect(page.getByText(secret)).toHaveCount(0);

  // Erin signs in in the same window.
  await page.goto('/?as=erin');
  const listed = answered(page, dmApiPaths.pastAgents);
  await signInHere(page);
  expect(dmPastAgentList.parse(await (await listed).json()).items.map(item => item.agent_id)).not.toContain(agentId);
  await category(page, 'Agent');
  await expect(sidebar(page).locator('details.past-agents')).toHaveCount(0);
  await page.goto(address);
  await expect(page.getByText('找不到這個 Agent，或你沒有權限。')).toBeVisible();
  await expect(page.getByText(secret)).toHaveCount(0);
  expect((await page.request.get(agentApiPaths.agentDm(agentId))).status()).toBe(404);
  await Promise.all([page.context().close(), alice.context().close()]);
});

test('登入後打開 Agent 的對話，標題列看得到它的職務；登出後整個對話從畫面上消失', async ({ browser }) => {
  const page = await signIn(browser, who);
  const name = '職務驗收 ' + crypto.randomUUID().slice(0, 8);
  const made = await postWaiting(page, '/api/agents', agentCreate.parse({
    name, kind: 'personal', runtime: 'bridge', system_prompt: '回覆問題', model: { engine: 'claude', model: '' },
    capability: { summary: '回覆問題' }, scope: {}, template_id: 'agency-product-sprint-prioritizer' }));
  expect(made.status()).toBe(201);
  await page.goto('/#/agent-dm/' + agentDetail.parse(await made.json()).id);
  await page.reload();

  // The job is the name of the template the Agent was made from.
  const header = page.locator('.chat-header');
  await expect(header.getByRole('heading', { level: 1, name: '私訊：' + name })).toBeVisible();
  await expect(header.locator('.agent-chip')).toHaveText('產品經理');
  const box = page.getByRole('textbox', { name: '給 Agent 的訊息' });
  const draft = '登出前沒送出的私訊 ' + name;
  await box.fill(draft);
  await expect(box).toContainText(draft);

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  await expect(header).toHaveCount(0);
  await expect(box).toHaveCount(0);
  await expect(page.getByText(name)).toHaveCount(0);
  await page.context().close();
});

test('換人登入：核心圈的人登入後有「停止」，登出再由外圈的人在同一個視窗登入，按鈕和停止的問題都不在', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  const stop = page.getByRole('button', { name: '停止 Agent 工作' });
  await expect(stop).toBeVisible();
  await stop.click();
  await page.getByRole('dialog', { name: '要停哪些 Agent 工作？' }).getByRole('button', { name: /^停全公司/ }).click();
  const question = page.getByRole('alertdialog', { name: /^確定停止全公司/ });
  // Only the question: nothing here presses 「確定停全公司」, so no work of the other tests stops.
  await expect(question).toBeVisible();

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  await expect(question).toHaveCount(0);
  await expect(stop).toHaveCount(0);

  await page.goto('/?as=carol');
  await signInHere(page);
  await expect(page.getByRole('button', { name: '設定', exact: true })).toBeVisible();
  await expect(stop).toHaveCount(0);
  await expect(question).toHaveCount(0);
  await page.context().close();
});

test('right after signing in, a new direct message picked just as the lists come in stays open', async ({ page }) => {
  let release = () => { /* set below */ };
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/channels', async route => {
    if (route.request().method() === 'GET') await held;
    await route.continue();
  });
  await page.goto('/?as=erin');
  await signInHere(page);
  const room = 'Just now ' + crypto.randomUUID().slice(0, 8);
  expect((await page.request.post('/api/channels', { data: channelCreate.parse({ name: room, visibility: 'private', member_ids: [] }) })).status()).toBe(201);
  await category(page, '訊息');
  await expect(page).toHaveURL(/#\/search$/);
  const pick = (await messageAdd(page)).getByRole('button', { name: '新私訊' });
  // The click comes with the change that draws the lists, before the page has chosen a conversation to open.
  await pick.evaluate(button => {
    const lists = new MutationObserver(() => {
      if (!document.querySelector('[data-section="channels"] .message-row')) return;
      lists.disconnect();
      (button as HTMLElement).click();
    });
    lists.observe(document.body, { childList: true, subtree: true });
  });
  release();
  await expect(sidebar(page).getByTitle('# ' + room, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '傳私訊給 Grace' })).toBeVisible();
  await expect(page).toHaveURL(/#\/new-dm$/);
  await expect(sidebar(page).locator('.message-row[aria-current="page"]')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('new-direct-message-stays-open.png') });
  await page.unrouteAll({ behavior: 'wait' });
});
