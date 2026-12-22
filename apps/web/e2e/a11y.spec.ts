import AxeBuilder from '@axe-core/playwright';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import { answered, category, fromMore, messageAdd, moreList, openWork, rail, sidebar, signInHere } from './nav.ts';
import { questionSettled } from './waits.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  return page;
}

async function contrast(page: Page) {
  const result = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  return result.violations.flatMap(violation => violation.nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`));
}

test('深色介面的文字對比達 WCAG AA：登入', async ({ page }) => {
  const session = answered(page, '/api/auth/get-session');
  await page.goto('/');
  await session;
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  expect(await contrast(page)).toEqual([]);
});

// One scan per test: signing in and every scan in one test did not fit its 30 s on a loaded runner.
for (const label of ['首頁', '訊息', 'Agent', '工作', '排程', '知識庫', '資料表', '設定', '更多']) {
  test(`深色介面的文字對比達 WCAG AA：${label}`, async ({ browser }) => {
    const page = await signIn(browser, 'alice');
    if (label === '更多') {
      await category(page, '更多');
      await expect(moreList(page)).toBeVisible();
    } else if (label !== '首頁') {
      await (label === '工作' ? openWork(page) : (['排程', '知識庫', '資料表'].includes(label) ? fromMore : category)(page, label));
      await expect(sidebar(page).getByRole('heading', { name: label, exact: true })).toBeVisible();
    }
    expect(await contrast(page)).toEqual([]);
  });
}

test('兩排側欄：預設順序、更多裡釘選與排序、點擊次數只存在本機且可以清除', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  const pinned = rail(page).locator('.rail-pins > button .rail-label');
  await expect(pinned).toHaveText(['首頁', 'Agent', '訊息', '更多']);

  // Pin 知識庫, pin 排程 (to the end), move it up. The fixed three are not in the list, so they cannot be unpinned or moved.
  await category(page, '更多');
  const more = moreList(page);
  await expect(more.getByRole('button', { name: /^(釘選到左側|已釘選)：/ })).toHaveCount(3);
  const saved = async (name: string) => {
    const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/api/me/sidebar'));
    await more.getByRole('button', { name }).click();
    expect((await response).ok()).toBe(true);
  };
  await saved('釘選到左側：知識庫');
  await expect(pinned).toHaveText(['首頁', 'Agent', '訊息', '知識庫', '更多']);
  await saved('釘選到左側：排程');
  await expect(pinned).toHaveText(['首頁', 'Agent', '訊息', '知識庫', '排程', '更多']);
  await saved('上移：排程');
  await expect(pinned).toHaveText(['首頁', 'Agent', '訊息', '排程', '知識庫', '更多']);
  await page.reload();
  await expect(pinned).toHaveText(['首頁', 'Agent', '訊息', '排程', '知識庫', '更多']);
  // Back to the default: this person's list is on the server and the other tests here use it.
  await category(page, '更多');
  await saved('已釘選：排程');
  await saved('已釘選：知識庫');
  await expect(pinned).toHaveText(['首頁', 'Agent', '訊息', '更多']);

  // Each rail click counts once, locally; a category reopens on the page last seen in it.
  await fromMore(page, '排程');
  await fromMore(page, '排程');
  await category(page, '訊息');
  await (await messageAdd(page)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await category(page, '首頁');
  await category(page, '訊息');
  await expect(page).toHaveURL(/#\/browse$/);
  const stored = await page.evaluate(() => localStorage.getItem('br-nav-clicks'));
  expect(JSON.parse(stored ?? '{}')).toEqual({ schedules: 2, chat: 2, home: 1 });

  await category(page, '設定');
  await sidebar(page).getByRole('button', { name: '側欄點擊次數' }).click();
  const table = page.getByRole('region', { name: '側欄點擊次數' }).getByRole('table');
  await expect(table.getByRole('row', { name: '排程 2' })).toBeVisible();
  await page.getByRole('button', { name: '清除點擊次數' }).click();
  await page.getByRole('alertdialog', { name: '確認清除點擊次數' }).getByRole('button', { name: '清除' }).click();
  await expect(table.getByRole('row', { name: '排程 0' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('br-nav-clicks'))).toBeNull();
});

test('中等寬度：「更多」的清單留一張圖', async ({ browser }) => {
  const page = await signIn(browser, 'alice', { width: 900, height: 800 });
  await category(page, '更多');
  await expect(moreList(page)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('more-900.png') });
});

test('訊息清單：頻道在上、私訊在下，未讀看得到；各寬度留一張圖', async ({ browser }) => {
  const heidi = await signIn(browser, 'heidi');
  const ivan = await signIn(browser, 'ivan');
  const post = async (page: Page, path: string, data: object) => {
    const response = await page.request.post(path, { headers: { origin: new URL(page.url()).origin }, data });
    expect(response.ok(), path + ' ' + String(response.status())).toBe(true);
    return await response.json() as { id: string };
  };
  const unique = crypto.randomUUID().slice(0, 4);
  const people = await (await ivan.request.get('/api/members')).json() as { items: { id: string; name: string }[] };
  const idOf = (name: string) => people.items.find(person => person.name === name)?.id;
  const talk = await post(heidi, '/api/channels', { name: '產品討論-' + unique, visibility: 'public', member_ids: [idOf('Ivan')] });
  const review = await post(heidi, '/api/channels', { name: '設計審查-' + unique, visibility: 'public', member_ids: [] });
  await post(ivan, `/api/channels/${talk.id}/messages`, { topic: '假資料', body: '假資料三' });
  const dm = await post(ivan, '/api/dms', { user_id: idOf('Heidi') });
  for (const body of ['假資料一', '假資料二']) await post(ivan, `/api/dms/${dm.id}/messages`, { body });
  for (const width of [1280, 900, 390]) {
    await heidi.setViewportSize({ width, height: 800 });
    await heidi.goto('/');
    // 「訊息」 opens the conversation seen last; it is not the one whose unread count is looked at here.
    await heidi.evaluate(id => { localStorage.setItem('br-chat-last', JSON.stringify({ view: 'channel', id })); }, review.id);
    await heidi.reload();
    await category(heidi, '訊息');
    await expect(heidi.getByRole('heading', { level: 1, name: '# 設計審查-' + unique })).toBeVisible();
    const list = sidebar(heidi);
    const channel = list.getByTitle('# 產品討論-' + unique, { exact: true });
    const person = list.getByTitle('Ivan', { exact: true });
    await expect(channel.getByLabel('1 則未讀', { exact: true })).toBeVisible();
    await expect(channel.locator('time')).toHaveCount(0);
    await expect(person.getByLabel(/則未讀$/)).toBeVisible();
    await expect(person.locator('time')).toBeVisible();
    const [above, below] = [await channel.boundingBox(), await person.boundingBox()];
    expect(above && below && above.y < below.y, `${String(width)} wide: channels above direct messages`).toBe(true);
    await heidi.screenshot({ path: test.info().outputPath(`messages-${String(width)}.png`) });
  }
});

test('窄螢幕：底部列只放首頁、Agent、訊息和「更多」，「停止」常駐在頁首', async ({ browser }) => {
  const page = await signIn(browser, 'alice', { width: 390, height: 844 });
  const visible = rail(page).locator('.rail-pins > button:visible .rail-label');
  await expect(visible).toHaveText(['首頁', 'Agent', '訊息', '更多']);
  await expect(page.getByRole('button', { name: '停止 Agent 工作' })).toBeVisible();
  await category(page, '訊息');
  await (await messageAdd(page)).getByRole('button', { name: '新私訊' }).click();
  // Picking a page closes the column.
  await expect(sidebar(page).getByRole('button', { name: '新增頻道或私訊' })).toBeHidden();
});

test('寬窄螢幕：停止的選單和確認框不被蓋住，取消和停我的都按得到', async ({ browser }) => {
  for (const width of [1280, 740, 390, 320]) {
    const page = await signIn(browser, 'alice', { width, height: 800 });
    // Only where the buttons are matters here. A real 「停我的」 would stop alice's work and pause her schedules in the
    // tests that run next to this one, such as a draft another test keeps on the home page.
    let sent = 0;
    await page.route('**/api/stop', async route => {
      sent += 1;
      await route.fulfill({ json: { stopped_task_ids: [], deadline_at: new Date().toISOString(), complete: true } });
    });
    const stop = page.getByRole('button', { name: '停止 Agent 工作' });
    await stop.click();
    const menu = page.getByRole('dialog', { name: '要停哪些 Agent 工作？' });
    // Not 停我的: Return or Space on it stops without Touch ID.
    await expect(menu.getByRole('button', { name: '取消' })).toBeFocused();
    await page.screenshot({ path: test.info().outputPath(`stop-menu-${String(width)}.png`) });
    // Plain clicks, so Playwright fails if anything covers the button.
    await menu.getByRole('button', { name: /^停全公司/ }).click();
    const confirm = page.getByRole('alertdialog', { name: /^確定停止全公司/ });
    await expect(confirm.getByRole('button', { name: '確定停全公司' })).toBeInViewport({ ratio: 1 });
    await expect(confirm.getByRole('button', { name: '取消' })).toBeFocused();
    await page.screenshot({ path: test.info().outputPath(`stop-everyone-${String(width)}.png`) });
    await confirm.getByRole('button', { name: '取消' }).click();
    await expect(confirm).toHaveCount(0);
    await stop.click();
    await menu.getByRole('button', { name: /^停我的/ }).click();
    await expect(page.getByRole('status').filter({ hasText: /^已停止 \d+ 件$/ })).toBeVisible();
    expect(sent, `${String(width)} wide: the stop was answered here, not by the server`).toBe(1);
    await page.screenshot({ path: test.info().outputPath(`stop-result-${String(width)}.png`) });
    await page.context().close();
  }
});

test('快速點兩下停全公司不送出停止：問句留著，等一下再按才算', async ({ browser }) => {
  for (const width of [1280, 740, 390, 320]) {
    const alice = await signIn(browser, 'alice', { width, height: 800 });
    // Only the presses matter here, so no work is stopped for the tests that run next to this one.
    let sent = 0;
    await alice.route('**/api/stop', async route => {
      sent += 1;
      await route.fulfill({ json: { stopped_task_ids: [], deadline_at: new Date().toISOString(), complete: true } });
    });
    // The number never arrives, so the question keeps its size while the test presses.
    await alice.route(`**${agentApiPaths.stopCount}`, () => undefined);
    await alice.evaluate(() => {
      document.addEventListener('click', event => {
        const name = event.target instanceof Element ? event.target.closest('button')?.textContent : '';
        document.body.dataset['pressed'] = `${document.body.dataset['pressed'] ?? ''}|${name ?? ''}`;
      }, true);
    });
    const menu = alice.getByRole('dialog', { name: '要停哪些 Agent 工作？' });
    const question = alice.getByRole('alertdialog', { name: /^確定停止全公司/ });
    const stop = alice.getByRole('button', { name: '停止 Agent 工作' });
    const everyone = menu.getByRole('button', { name: /^停全公司/ });
    const confirm = question.getByRole('button', { name: '確定停全公司' });

    // A place that belongs to both buttons, one after the other.
    await stop.click();
    const first = await everyone.boundingBox();
    await everyone.click();
    const second = await confirm.boundingBox();
    if (!first || !second) throw new Error('a button is not on the screen');
    await question.getByRole('button', { name: '取消' }).click();
    const [top, bottom] = [Math.max(first.y, second.y), Math.min(first.y + first.height, second.y + second.height)];
    expect(bottom - top, `${String(width)} wide: the two buttons overlap`).toBeGreaterThan(4);
    const [x, y] = [first.x + first.width / 2, (top + bottom) / 2];

    for (const clickCount of [2, 1]) {
      await stop.click();
      await expect(everyone).toBeVisible();
      // A double click, then two quick single clicks at the same place.
      if (clickCount === 2) await alice.mouse.dblclick(x, y);
      else { await alice.mouse.click(x, y); await alice.mouse.click(x, y); }
      await expect(question).toBeVisible();
      // The second press did land on the button that stops everyone.
      await expect(alice.locator('body')).toHaveAttribute('data-pressed', /停全公司每個人的 Agent 工作都停\|確定停全公司$/);
      expect(sent, `${String(width)} wide, click count ${String(clickCount)}`).toBe(0);
      if (clickCount === 2) await question.getByRole('button', { name: '取消' }).click();
    }
    await expect(question).toBeVisible();
    await questionSettled(alice);
    await confirm.click();
    await expect(alice.getByRole('status').filter({ hasText: '已停止 0 件' })).toBeVisible();
    expect(sent).toBe(1);
    await alice.context().close();
  }
});
