import { expect, test } from '@playwright/test';
import { workItemRecord } from '@brain-ripple/contracts/work-graph';
import { dmOpen, dmRecord, memberList } from '@brain-ripple/contracts/chat';
import { category, fromMore, messageAdd, rail, signInHere } from './nav.ts';

test('模擬登入、建立並完成工作項、決定提案、登出', async ({ page }) => {
  const suffix = String(Date.now());
  const workTitle = '準備試用說明 ' + suffix;
  const decisionTitle = '確定試用日期 ' + suffix;
  await page.goto('/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  await page.getByRole('button', { name: '新增工作項' }).click();
  const workForm = page.getByRole('form', { name: '新增工作項' });
  await workForm.getByLabel('標題').fill(workTitle);
  await workForm.getByLabel('說明').fill('整理桌面版試用步驟');
  await expect(workForm.getByLabel('負責人')).toHaveValue('桌面測試使用者');
  await workForm.getByLabel('期限').fill('2026-12-10');
  await workForm.getByRole('button', { name: '建立工作項' }).click();
  const row = page.getByRole('row').filter({ hasText: workTitle });
  const workStatus = row.getByRole('combobox');
  await expect(workStatus.locator('option')).toHaveText(['變更狀態', '進行中', '取消']);
  await workStatus.selectOption('in_progress');
  await workStatus.selectOption('in_review');
  await workStatus.selectOption('done');
  await expect(row.getByText('完成', { exact: true })).toBeVisible();
  await expect(workStatus).toHaveCount(0);
  await page.getByLabel('狀態篩選').selectOption('done');
  await page.reload();
  await expect(row.getByText('完成', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '決策', exact: true }).click();
  await page.getByRole('button', { name: '新增決策' }).click();
  const decisionForm = page.getByRole('form', { name: '新增決策' });
  await decisionForm.getByLabel('標題').fill(decisionTitle);
  await decisionForm.getByLabel('決定內容').fill('12 月 10 日開始');
  await decisionForm.getByRole('button', { name: '建立決策' }).click();
  const decisionRow = page.getByRole('row').filter({ hasText: decisionTitle });
  await decisionRow.getByRole('combobox').selectOption('decided');
  await expect(decisionRow.getByText('已決定', { exact: true })).toBeVisible();
  const cookies = await page.context().cookies();
  expect(cookies.find(cookie => cookie.name === 'better-auth.session_token')?.httpOnly).toBe(true);
  await page.getByRole('button', { name: /^帳號：/ }).click();
  await page.getByRole('button', { name: '登出' }).click();
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
});

test('實際 API 的 409 與 401 會顯示狀態衝突與重新登入提示', async ({ page }) => {
  const title = '衝突驗證 ' + String(Date.now());
  await page.goto('/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  await page.getByRole('button', { name: '新增工作項' }).click();
  await page.getByRole('form').getByLabel('標題').fill(title);
  const [created] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/work-items'),
    page.getByRole('button', { name: '建立工作項' }).click(),
  ]);
  expect(created.status()).toBe(201);
  const item = workItemRecord.parse(await created.json());
  const headers = { origin: new URL(page.url()).origin };
  const row = page.getByRole('row').filter({ hasText: title });
  const transition = row.getByRole('combobox');
  await expect(transition).toBeEnabled();

  const update = await page.request.patch('/api/work-items/' + item.id + '/status', { headers, data: { status: 'in_progress' } });
  expect(update.status()).toBe(200);
  await transition.selectOption('in_progress');
  // 409 reloads that one row, so the other person's change shows without a manual refresh.
  await expect(page.getByRole('main').getByRole('alert')).toContainText('已重新載入最新狀態');
  await expect(row.getByText('進行中', { exact: true })).toBeVisible();

  const logout = await page.request.post('/api/auth/sign-out', { headers, data: {} });
  expect(logout.status()).toBe(200);
  await transition.selectOption('cancelled');
  await expect(page.getByRole('alert')).toContainText('登入已失效');
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
});

test('換到別的頁面照常多一步：按上一頁回到上一頁，不是離開工作區', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  const home = await page.evaluate(() => location.hash);
  const steps = await page.evaluate(() => history.length);
  await fromMore(page, '排程');
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/schedules');
  // One more step, not the same one with another address.
  expect(await page.evaluate(() => history.length)).toBe(steps + 1);

  await page.goBack();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe(home);
  await expect(rail(page)).toBeVisible();
  await page.goForward();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/schedules');
});

test('群組私訊的網址直接打開：標題列出其他人和人數，重新整理後一樣', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  const headers = { origin: new URL(page.url()).origin };
  const members = memberList.parse(await (await page.request.get('/api/members', { headers })).json()).items;
  const pick = ['Alice', 'Bob'].map(name => members.find(member => member.name === name)?.id ?? '');
  const response = await page.request.post('/api/dms', { headers, data: dmOpen.parse({ user_ids: pick }) });
  expect(response.ok(), 'POST /api/dms ' + String(response.status())).toBe(true);
  const dm = dmRecord.parse(await response.json());
  expect(dm.kind).toBe('group');
  await page.goto('/#/dm/' + dm.id);
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText(/^私訊：（3 人）(Alice、Bob|Bob、Alice)$/);
  await page.reload();
  await expect(heading).toHaveText(/^私訊：（3 人）(Alice、Bob|Bob、Alice)$/);
});

test('工作圖要先登入，登入後可從工作項目切到工作圖', async ({ page }) => {
  const signIn = page.getByRole('button', { name: '用 Google 帳號登入' });
  const graphHeading = page.getByRole('heading', { name: '工作圖檢視' });
  await page.goto('/#/graph');
  await expect(signIn).toBeVisible();
  await expect(graphHeading).toHaveCount(0);

  await signIn.click();
  await expect(rail(page)).toBeVisible();
  await page.goto('/#/work-items');
  await page.getByRole('button', { name: '工作圖檢視', exact: true }).click();
  await expect(page).toHaveURL(/#\/graph$/);
  await expect(graphHeading).toBeVisible();
});

test('Agent 欄點一列打開它的私訊，多一步；按上一頁回到原本的頁面', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  const name = '上一頁測試 ' + crypto.randomUUID().slice(0, 6);
  const created = await page.request.post('/api/agents', { headers: { origin: new URL(page.url()).origin }, data: {
    kind: 'personal', name, system_prompt: '假資料', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '假資料', skills: [], examples: [] },
  } });
  expect(created.ok(), 'POST /api/agents ' + String(created.status())).toBe(true);
  const { id } = await created.json() as { id: string };
  await page.reload();
  // The rail's 「停止 Agent 工作」 shows while the page still reads who this is: name the category exactly.
  await category(page, 'Agent');
  const before = await page.evaluate(() => location.hash);
  const steps = await page.evaluate(() => history.length);
  await page.getByRole('navigation', { name: '工作區' }).getByTitle(name, { exact: true }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/agent-dm/' + id);
  await expect(page.getByRole('heading', { name: '私訊：' + name })).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(steps + 1);
  await page.goBack();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe(before);
});

test('頻道標題旁的人數打開成員名單；在名單裡退出頻道後回到首頁', async ({ browser }) => {
  const signIn = async (who: string) => {
    const page = await (await browser.newContext()).newPage();
    await page.goto('/?as=' + who);
    await signInHere(page);
    await category(page, '訊息');
    return page;
  };
  const name = '退出回首頁 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn('alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  const bob = await signIn('bob');
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + name }).click();
  // The count beside the channel's title opens its member list.
  await bob.getByRole('button', { name: '2 人', exact: true }).click();
  const list = bob.getByRole('region', { name: '頻道成員' }).getByRole('list', { name: '成員名單' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await list.getByRole('button', { name: '退出頻道', exact: true }).click();
  const confirm = list.getByRole('button', { name: '確定退出頻道' });
  await expect(confirm).toHaveClass(/danger/);
  // A press before the question has settled answers nothing, so press again until the screen has moved on. Leaving takes
  // the screen to the home page, not to the channel the person is no longer in.
  await expect(async () => {
    if (await confirm.isVisible()) await confirm.click({ timeout: 1_000 });
    expect(await bob.evaluate(() => location.hash)).toBe('#/home');
  }).toPass({ intervals: [250, 250, 500], timeout: 15_000 });
  await expect(bob.getByRole('heading', { name: '# ' + name })).toHaveCount(0);
  await Promise.all([alice, bob].map(page => page.context().close()));
});
