import { expect, test } from '@playwright/test';
import { agentDetail } from '@brain-ripple/contracts/agents';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { category, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  return page;
}

const picture = (code: string) => `.agent-avatar[data-avatar="${code}"]`;
const stored = async (page: Page, agentId: string) =>
  agentDetail.parse(await (await page.request.get('/api/agents/' + agentId)).json()).avatar;

// Presses 建立 and gives the new Agent's id. Agent writes are limited per person and the suite shares Bob: on
// 「操作太頻繁」wait and press again (at most 70 s).
async function press(bob: Page, form: Locator) {
  const create = form.getByRole('button', { name: '建立', exact: true });
  await create.click();
  const created = () => bob.url().includes('#/agent/');
  for (let waited = 0; waited < 70_000 && !created(); waited += 2000) {
    if (waited === 0 && await bob.getByRole('alert').count() > 0) test.info().setTimeout(test.info().timeout + 75_000);
    await bob.waitForTimeout(2000);
    if (!created() && await create.isEnabled()) await create.click();
  }
  await expect(bob).toHaveURL(/#\/agent\/agt_/);
  return new URL(bob.url()).hash.split('/').at(-1) ?? '';
}

test('建立時用鍵盤選形象：Agent 清單、私訊入口和私訊標題顯示同一個，之後可以更換', async ({ browser }) => {
  const bob = await signIn(browser, 'bob');
  await bob.goto('/#/new-agent/personal');
  const form = bob.getByRole('form', { name: '建立我的 Agent' });
  const name = '形象測試 ' + crypto.randomUUID().slice(0, 6);
  await form.getByLabel('名稱').fill(name);
  await form.getByLabel('職責與規則').fill('你是測試用的 Agent。');
  await form.getByLabel('能力卡：一句話說明').fill('測試形象');

  const picker = form.getByRole('group', { name: '形象' });
  await expect(picker.getByRole('radio')).toHaveCount(11);
  await expect(picker.getByRole('radio', { name: '形象 1', exact: true })).toHaveCount(0);
  await expect(picker.getByText('自動分配', { exact: true })).toBeVisible();
  const rows = () => picker.locator('.avatar-option').evaluateAll(tiles => {
    const tops = tiles.map(tile => Math.round(tile.getBoundingClientRect().top));
    return [...new Set(tops)].map(top => tops.filter(other => other === top).length);
  });
  await expect.poll(rows).toEqual([6, 5]);
  await bob.setViewportSize({ width: 390, height: 844 });
  await expect.poll(rows).toEqual([4, 4, 3]);
  await bob.setViewportSize({ width: 1280, height: 720 });
  await expect(picker.getByRole('radio', { checked: true })).toHaveCount(0);
  await picker.getByRole('radio', { name: '形象 3', exact: true }).check();
  await bob.keyboard.press('ArrowRight');
  await expect(picker.getByRole('radio', { name: '形象 4', exact: true })).toBeChecked();
  await expect(picker.locator('.avatar-preview ' + picture('av04'))).toBeVisible();

  const agentId = await press(bob, form);
  expect(await stored(bob, agentId)).toBe('av04');

  // The Agent page, the Agent list and the DM entry: the same picture, next to the name, hidden from screen readers.
  const heading = bob.getByRole('heading', { level: 1, name });
  await expect(heading.locator(picture('av04'))).toHaveAttribute('aria-hidden', 'true');
  await category(bob, 'Agent');
  const listed = sidebar(bob).getByRole('button', { name: new RegExp('^' + name) });
  await expect(listed.locator(picture('av04'))).toBeVisible();
  await expect(listed.locator('.agent-avatar')).not.toHaveClass(/av-moving/);
  await category(bob, '對話');
  const entry = sidebar(bob).getByRole('button', { name: new RegExp('^' + name + '（Agent）') });
  await expect(entry.locator(picture('av04'))).toBeVisible();
  // The picture does not push the entry out of the column: a long name is cut instead.
  const [column, row] = [await sidebar(bob).boundingBox(), await entry.boundingBox()];
  expect((row?.x ?? 0) + (row?.width ?? 0)).toBeLessThanOrEqual((column?.x ?? 0) + (column?.width ?? 0));

  // The DM header shows the same one and is the place that moves; with 「減少動態效果」it stops.
  await bob.goto('/#/agent-dm/' + agentId);
  const title = bob.getByRole('heading', { level: 1, name: '私訊：' + name }).locator('.agent-avatar');
  await expect(title).toHaveAttribute('data-avatar', 'av04');
  await expect(title).toHaveClass(/av-moving/);
  await bob.screenshot({ path: test.info().outputPath('s6p-89-dm-header.png') });
  await bob.emulateMedia({ reducedMotion: 'reduce' });
  await expect(title).not.toHaveClass(/av-moving/);
  await expect(title.locator('img')).toHaveCSS('animation-name', 'none');
  await bob.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(title.locator('img')).toHaveCSS('animation-name', 'av-breathe, av-hop');
  await bob.setViewportSize({ width: 1000, height: 800 });
  await expect(title).toBeVisible();
  await expect(title.locator('img')).toHaveJSProperty('naturalWidth', 192);
  // The second column is still open from clicking 「對話」 above (moving the pointer away does not close it) and at this
  // width it lies over the header; once it is closed with 收起, nothing lies over the picture (a trial click only checks
  // that it would get the click).
  await bob.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: '收起' }).click();
  await title.click({ trial: true });
  await bob.screenshot({ path: test.info().outputPath('s6p-209-dm-header-narrow.png') });
  await bob.setViewportSize({ width: 1280, height: 720 });

  // 更換形象: 儲存 stays off until the pick changes; after saving, the page and the list show the new one at once.
  await bob.goto('/#/agent/' + agentId);
  const settings = bob.getByRole('region', { name: '形象' });
  await settings.getByRole('button', { name: '更換形象' }).click();
  const edit = bob.getByRole('form', { name: '形象' });
  await expect(edit.getByRole('radio', { name: '形象 4', exact: true })).toBeChecked();
  await expect(edit.getByRole('button', { name: '儲存' })).toBeDisabled();
  await edit.getByRole('radio', { name: '形象 8', exact: true }).check();
  await bob.screenshot({ path: test.info().outputPath('s6p-89-picker.png') });
  await edit.getByRole('button', { name: '儲存' }).click();
  await expect(edit).toHaveCount(0);
  await expect(heading.locator(picture('av08'))).toBeVisible();
  await category(bob, 'Agent');
  await expect(sidebar(bob).getByRole('button', { name: new RegExp('^' + name) }).locator(picture('av08'))).toBeVisible();
  await bob.screenshot({ path: test.info().outputPath('s6p-89-agent-list.png') });
  expect(await stored(bob, agentId)).toBe('av08');
  await bob.reload();
  await expect(heading.locator(picture('av08'))).toBeVisible();
});

// Found by the full suite on a busy machine: the list read that starts with the page answered after 建立 and put the
// older list back, so the new Agent's page said 「找不到這個 Agent」and the list did not have it.
test('建立時 Agent 清單還在讀：晚到的舊清單不會把剛建立的 Agent 蓋掉', async ({ browser }) => {
  const bob = await signIn(browser, 'bob');
  await bob.goto('/#/new-agent/personal');
  // The server answers the list at once (without the Agent made below); the page gets that answer only on release.
  let release: () => void = () => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  let answered = 0;
  await bob.route(url => url.pathname === '/api/agents', async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    const response = await route.fetch();
    answered += 1;
    await held;
    await route.fulfill({ response });
  });
  await bob.reload();
  await expect.poll(() => answered).toBeGreaterThan(0);

  const form = bob.getByRole('form', { name: '建立我的 Agent' });
  const name = '晚到清單 ' + crypto.randomUUID().slice(0, 6);
  await form.getByLabel('名稱').fill(name);
  await form.getByLabel('職責與規則').fill('你是測試用的 Agent。');
  await form.getByLabel('能力卡：一句話說明').fill('測試形象');
  await form.getByRole('radio', { name: '形象 2', exact: true }).check();
  await press(bob, form);
  const heading = bob.getByRole('heading', { level: 1, name });
  await expect(heading.locator(picture('av02'))).toBeVisible();

  const late = bob.waitForResponse(response => new URL(response.url()).pathname === '/api/agents'
    && response.request().method() === 'GET');
  release();
  await (await late).finished();
  // Two frames: the late list is on screen.
  await bob.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
  await expect(heading.locator(picture('av02'))).toBeVisible();
  await category(bob, 'Agent');
  await expect(sidebar(bob).getByRole('button', { name: new RegExp('^' + name) }).locator(picture('av02'))).toBeVisible();
});

test('所有 Agent 都忙碌時，首頁和側欄清單裡的頭像一個都不動', async ({ browser }) => {
  const bob = await signIn(browser, 'bob');
  const name = '忙碌清單 ' + crypto.randomUUID().slice(0, 6);
  for (let waited = 0; ; waited += 2000) {
    const response = await bob.request.post('/api/agents', { data: { name, kind: 'personal', runtime: 'cloud',
      model: { engine: 'claude', model: '' }, system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {} } });
    if (response.status() === 429 && waited < 60_000) { await bob.waitForTimeout(2000); continue; }
    expect(response.status()).toBe(201);
    break;
  }
  await bob.route(url => url.pathname === '/api/agents', async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    const body = await (await route.fetch()).json() as { items: { status: string }[] };
    await route.fulfill({ json: { ...body, items: body.items.map(item => ({ ...item, status: 'busy' })) } });
  });
  await bob.goto('/#/');
  await bob.reload();
  const mine = bob.locator('.agent-avatar');
  await expect(mine.first()).toBeVisible();
  await category(bob, 'Agent');
  await expect(sidebar(bob).getByRole('button', { name: new RegExp('^' + name) })).toBeVisible();
  expect(await mine.count()).toBeGreaterThan(1);
  await expect(bob.locator('.agent-avatar.av-moving')).toHaveCount(0);
  await expect(bob.locator('.agent-avatar.av-busy')).toHaveCount(0);
});

test('伺服器給了不認得的形象代號：顯示預設；進「更換形象」沒換就不能儲存，也不會送出任何寫入', async ({ browser }) => {
  const bob = await signIn(browser, 'bob');
  const name = '未知形象 ' + crypto.randomUUID().slice(0, 6);
  let agentId = '';
  for (let waited = 0; ; waited += 2000) {
    const response = await bob.request.post('/api/agents', { data: { name, kind: 'personal', runtime: 'cloud',
      model: { engine: 'claude', model: '' }, system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {} } });
    if (response.status() === 429 && waited < 60_000) { await bob.waitForTimeout(2000); continue; }
    expect(response.status()).toBe(201);
    agentId = agentDetail.parse(await response.json()).id;
    break;
  }
  const unknown = (agent: object) => ({ ...agent, avatar: 'av13' });
  await bob.route(url => url.pathname === '/api/agents/' + agentId, async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    await route.fulfill({ json: unknown(await (await route.fetch()).json() as object) });
  });
  const writes: string[] = [];
  bob.on('request', request => {
    if (request.method() !== 'GET' && request.url().includes('/api/agents/' + agentId)) writes.push(request.method() + ' ' + request.url());
  });
  // The page read its Agent list before this Agent existed: load again.
  await bob.goto('/#/agent/' + agentId);
  await bob.reload();
  const heading = bob.getByRole('heading', { level: 1, name });
  await expect(heading.locator('.agent-avatar')).toBeVisible();
  await expect(heading.locator('.agent-avatar')).not.toHaveAttribute('data-avatar', 'av13');
  await bob.getByRole('region', { name: '形象' }).getByRole('button', { name: '更換形象' }).click();
  const edit = bob.getByRole('form', { name: '形象' });
  await expect(edit.getByRole('button', { name: '儲存' })).toBeDisabled();
  // Even a submit that bypasses the disabled button (Enter in the form) sends nothing.
  await edit.evaluate(form => { (form as HTMLFormElement).requestSubmit(); });
  await bob.waitForTimeout(1000);
  expect(writes).toEqual([]);
  await expect(edit).toBeVisible();
});
