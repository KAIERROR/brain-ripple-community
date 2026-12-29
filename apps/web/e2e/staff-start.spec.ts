import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgePaths } from '@brain-ripple/contracts/bridge';
import { memberList } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmSend } from '@brain-ripple/contracts/dm';
import { memberApiPaths } from '@brain-ripple/contracts/members';

import { category, onAMac, sidebar, signInHere } from './nav.ts';

const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png') });
const cards = (page: Page) => page.getByRole('list', { name: '上手步驟' });
const composer = (page: Page) => page.getByRole('textbox', { name: '給幕僚的訊息' });
const notYet = '先接上 AI，我的幕僚才能回答';

// The list of members may still be on its way when a test ends; that is not a failure.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

/** FAKE: which Bridges Alice has, that nobody else is in the workspace, and no invitations. The rest is the server's. */
async function newcomer(page: Page, link = '') {
  const facts = { bridges: [] as object[], broken: false };
  const only = (path: string) => (url: URL) => url.pathname === path;
  await page.route(only(bridgePaths.pair), route => facts.broken ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { items: facts.bridges } }));
  await page.route(only(memberApiPaths.invitations), route => route.fulfill({ json: { items: [] } }));
  await page.route(only('/api/members'), async route => {
    const response = await route.fetch();
    const me = meView.parse(await (await page.request.get('/api/me')).json());
    const { items } = memberList.parse(await response.json());
    await route.fulfill({ response, json: { items: items.filter(item => item.id === me.user_id) } });
  });
  await page.goto('/?as=alice' + link);
  await signInHere(page);
  return facts;
}
async function openStaff(page: Page) {
  await category(page, 'Agent');
  await sidebar(page).getByRole('button', { name: /^我的幕僚/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的幕僚', exact: true })).toBeVisible();
  const close = sidebar(page).getByRole('button', { name: '收起' });
  if (await close.isVisible()) await close.click();
}
const laptop = (extra: object) => ({ id: 'brg_fake_laptop', owner_id: 'usr_fake', device_name: '我的筆電（假資料）', online: true, accounts: [],
  last_seen_at: null, created_at: '2026-12-17T00:00:00Z', revoked_at: null, ...extra });
// Made up, and put together here so that no scanner takes it for a real one.
const key = 'sk-' + 'ant-api03-' + 'a1B2'.repeat(8);
/** Pastes text into the box, or drops it on the middle of the box. */
const give = (box: Locator, how: 'paste' | 'drop', text: string) => box.evaluate((element, given) => {
  const data = new DataTransfer();
  data.setData('text/plain', given.text);
  const { left, top, width, height } = element.getBoundingClientRect();
  const event = { bubbles: true, cancelable: true };
  element.dispatchEvent(given.how === 'paste' ? new ClipboardEvent('paste', { ...event, clipboardData: data })
    : new DragEvent('drop', { ...event, dataTransfer: data, clientX: left + width / 2, clientY: top + height / 2 }));
}, { how, text });
async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const small = await page.locator('.start-cards button:visible').evaluateAll(found => found.filter(element => {
    const box = element.getBoundingClientRect();
    return box.height < 40 || box.height > 56 || box.left < 0 || box.right > window.innerWidth;
  }).map(element => element.textContent));
  expect(small).toEqual([]);
  const { violations } = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  expect(violations.flatMap(violation => violation.nodes.map(node => node.target.join(' ')))).toEqual([]);
}

test.describe('a browser that was never here', () => {
  // Every other test starts as a browser that was here before (playwright.config.ts).
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the app opens on the staff conversation once, and a link opens what it points to', async ({ page }) => {
    await newcomer(page, '#/schedules');
    await expect(page.getByRole('heading', { level: 1, name: '排程', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/#\/schedules$/);

    // Opening a link did not use it up.
    await page.goto('/?as=alice');
    await expect(page.getByRole('heading', { level: 1, name: '我的幕僚', exact: true })).toBeVisible();
    await expect(cards(page).locator('[aria-current="step"]')).toContainText('第 1 步，共 2 步');
    await expect(page).toHaveURL(/#\/staff$/);
    await shot(page, '8-first-time');

    await page.goto('/?as=alice');
    await expect(page.getByRole('link', { name: '全部工作項和決策' })).toBeVisible();
    await expect(page).not.toHaveURL(/#\/staff$/);
  });

  test('someone with an AI connected opens on the home page, and is not asked again', async ({ page }) => {
    const facts = await newcomer(page, '#/schedules');
    facts.bridges = [laptop({ accounts: [{ engine: 'claude', account: 'personal', models: [] }] })];
    await page.goto('/?as=alice');
    await expect(page.getByRole('link', { name: '全部工作項和決策' })).toBeVisible();
    // That computer is gone: this browser was here before, so it still opens on the home page.
    facts.bridges = [];
    await page.goto('/?as=alice');
    await expect(page.getByRole('link', { name: '全部工作項和決策' })).toBeVisible();
  });
});

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`the first steps: connect an AI, skip the rest, and they stay skipped (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await onAMac(page);
    const facts = await newcomer(page);
    await openStaff(page);
    await page.locator('.staff-messages').evaluate(list => { list.scrollTop = 0; });
    const now = cards(page).locator('[aria-current="step"]');
    await expect(now).toContainText('第 1 步，共 2 步');
    await expect(now).toContainText('費用算在你的帳上');
    await expect(page.locator(`[data-placeholder="${notYet}"]`)).toBeVisible();
    await fits(page);
    await shot(page, `1-start-${size}`);

    // Choosing a subscription opens what already exists, with the reason it does not answer yet.
    await now.getByRole('button', { name: '用 Claude／Codex 訂閱' }).click();
    await expect(now.getByRole('heading', { name: '連接我的 AI' })).toBeVisible();
    await expect(now).toContainText('還沒有連接電腦。');
    await expect(now.locator('input, textarea')).toHaveCount(0);
    facts.bridges = [laptop({ online: false })];
    await now.getByRole('button', { name: '重新檢查連線' }).click();
    await expect(now).toContainText('它現在離線');
    facts.broken = true;
    await now.getByRole('button', { name: '重新檢查連線' }).click();
    await expect(now).toContainText('讀不到連線狀態。');
    await now.getByRole('button', { name: '重新檢查連線' }).scrollIntoViewIfNeeded();
    await fits(page);
    await shot(page, `2-connect-${size}`);

    // Connected elsewhere: coming back to the window is enough.
    facts.broken = false;
    facts.bridges = [laptop({ accounts: [{ engine: 'claude', account: 'personal', models: [] }] })];
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await expect(now).toContainText('要找同事一起用嗎？');
    await expect(cards(page)).toContainText('已完成');
    await expect(page.locator(`[data-placeholder="${notYet}"]`)).toHaveCount(0);
    await shot(page, `3-invite-${size}`);
    await now.getByRole('button', { name: '跳過', exact: true }).click();
    await expect(cards(page)).toHaveCount(0);
    await expect(page.locator('.start-cards')).toContainText('好了。要做什麼直接跟我說。');
    await shot(page, `4-done-${size}`);

    // The cards are drawn only once the connection, the members and the invitations are read: before that none show
    // either way. Counting them is worth something only after those three reads are back and the page has drawn.
    const read = (path: string) => page.waitForResponse(response => new URL(response.url()).pathname === path);
    const back = Promise.all([read(bridgePaths.pair), read('/api/members'), read(memberApiPaths.invitations)]);
    await page.reload();
    await openStaff(page);
    await back;
    await page.evaluate(() => new Promise(done => { requestAnimationFrame(() => { requestAnimationFrame(done); }); }));
    await expect(composer(page)).toBeVisible();
    await expect(page.locator('.start-cards')).toHaveCount(0);
  });

  test(`a key pasted or typed into the box stays out of the conversation (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await newcomer(page);
    await openStaff(page);
    const requests: string[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname === agentApiPaths.staffRequests) requests.push(request.url()); });
    await composer(page).click();
    await give(composer(page), 'paste', '我的金鑰是 ' + key);
    await expect(page.getByRole('alert')).toContainText('像是金鑰或密碼，沒有貼上');
    await expect(composer(page)).toHaveText('');
    await fits(page);
    await shot(page, `5-key-refused-${size}`);
    await give(composer(page), 'paste', '幫我整理三點');
    await expect(composer(page)).toHaveText('幫我整理三點');
    await expect(page.getByRole('alert')).toHaveCount(0);

    await composer(page).fill('用 ' + key + ' 連線');
    await composer(page).press('Enter');
    await expect(page.getByRole('alert')).toContainText('沒有送出');
    await expect(composer(page)).toContainText(key);
    expect(requests).toEqual([]);
  });
}

test('a key pasted, dropped or typed for an Agent stays out of the conversation', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: '不收金鑰 ' + crypto.randomUUID().slice(0, 6), kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  // Every message the page sends to this Agent is written down here and goes no further.
  const sent: string[] = [];
  await page.route(url => url.pathname === dmApiPaths.messages(agent.id), route => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent.push(dmSend.parse(route.request().postDataJSON()).body);
    return route.fulfill({ status: 503, json: {} });
  });
  await page.reload();
  await page.evaluate(hash => { window.location.hash = hash; }, '#/agent-dm/' + agent.id);
  const box = page.getByRole('textbox', { name: '給 Agent 的訊息' });
  const refused = page.getByRole('alert').filter({ hasText: '像是金鑰或密碼，沒有貼上' });

  await box.click();
  for (const how of ['paste', 'drop'] as const) {
    await give(box, how, '我的金鑰是 ' + key);
    await expect(refused, how).toBeVisible();
    await expect(box).toHaveText('');
    await shot(page, '7-agent-key-refused-' + how);
    // Ordinary text goes in the same way.
    await give(box, how, '幫我整理三點');
    await expect(box).toHaveText('幫我整理三點');
    await expect(refused).toHaveCount(0);
    await box.fill('');
  }

  await box.fill('用 ' + key + ' 連線');
  await box.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: '有像金鑰或密碼的字，沒有送出' })).toBeVisible();
  await expect(box).toContainText(key);
  expect(sent).toEqual([]);
  await box.fill('幫我整理三點');
  await box.press('Enter');
  await expect.poll(() => sent).toEqual(['幫我整理三點']);
});

test('a section says in one line what it is for, once, and the line can be closed', async ({ page }) => {
  await newcomer(page);
  // 工作 is no longer in 「更多」 unless pinned: its pages open from the link at the end of the home page.
  await category(page, '首頁');
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  const hint = page.getByText('在這裡看工作的進度，和做過的決定。', { exact: true });
  await expect(hint).toBeVisible();
  await shot(page, '6-page-hint');
  await page.getByRole('button', { name: '關掉說明' }).click();
  await expect(hint).toHaveCount(0);
  await category(page, 'Agent');
  await category(page, '首頁');
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  await expect(hint).toHaveCount(0);
});
