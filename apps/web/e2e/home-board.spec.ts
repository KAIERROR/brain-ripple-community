import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentApiPaths, approvalList, taskRecord } from '@brain-ripple/contracts/a2a';
import type { AgentTask } from '@brain-ripple/contracts/a2a';

import { category, rail, sidebar, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const shot = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(name + '.png'), fullPage: true }); };
const slow = { timeout: 15_000 };
const columns = ['要你處理', '進行中', '等待中'] as const;
const column = (page: Page, label: typeof columns[number]) => page.getByRole('region', { name: new RegExp('^' + label) });
const tabs = (page: Page) => page.getByRole('navigation', { name: '首頁的三欄' });

/** The page with made-up data. Signing in happens on the main page. */
async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await expect(rail(page)).toBeVisible();
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const { name, width, side } of [
  { name: 'desktop', width: 1440, side: 3 },
  { name: 'laptop', width: 1100, side: 2 },
] as const) {
  test.describe(name, () => {
    test.use({ viewport: { width, height: 900 } });

    test(`${name}: the three columns are all in sight, ${String(side)} next to each other`, async ({ page }) => {
      await openMock(page);
      await expect(column(page, '進行中').getByRole('article').first()).toBeVisible(slow);
      for (const label of columns) await expect(column(page, label)).toBeVisible();
      await expect(tabs(page)).toBeHidden();
      const lefts = await page.locator('.board-column').evaluateAll(all => all.map(item => Math.round(item.getBoundingClientRect().left)));
      expect(new Set(lefts).size).toBe(side);
      // 停止 is under the line, so the title has the whole width of the card.
      const stopUnder = await page.locator('.board-column .task-card:has(> .task-stop)').evaluateAll(cards => cards.map(card => {
        const row = card.querySelector(':scope > .work-row > summary')?.getBoundingClientRect();
        const stop = card.querySelector(':scope > .task-stop')?.getBoundingClientRect();
        return row !== undefined && stop !== undefined && stop.top >= row.bottom - 1;
      }));
      expect(stopUnder.length).toBeGreaterThan(0);
      expect(stopUnder).not.toContain(false);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await shot(page, name + '-home-board');
    });
  });
}

test('home has no second column, other pages still have one: the board starts beside the rail, and 搜尋訊息 is under 訊息', async ({ page }) => {
  const box = async (selector: string) => {
    const found = await page.locator(selector).first().boundingBox();
    if (!found) throw new Error(selector + ' is not on the page');
    return found;
  };
  for (const [width, viewport] of [
    ['wide', { width: 1440, height: 900 }], ['smallest-window', { width: 1000, height: 700 }], ['phone', { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(viewport);
    if (width === 'wide') await openMock(page);
    else await category(page, '首頁');
    await expect(column(page, '要你處理')).toBeVisible(slow);
    await expect(page.getByText('跟我的幕僚說要做什麼…', { exact: true })).toBeVisible();
    await expect(page.locator('.second-column')).toHaveCount(0);
    await expect(sidebar(page).getByRole('searchbox', { name: '搜尋訊息' })).toHaveCount(0);
    await expect(sidebar(page).getByText('Bell Tech', { exact: true })).toHaveCount(0);
    await expect(sidebar(page).getByRole('button', { name: '總覽', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '停止 Agent 工作' })).toBeVisible();
    if (width !== 'phone') {
      const railBox = await box('.rail');
      expect(Math.abs((await box('.main')).x - (railBox.x + railBox.width))).toBeLessThan(1);
    }
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await shot(page, 'home-no-column-' + width);
    await category(page, '訊息');
    await expect(sidebar(page).getByRole('searchbox', { name: '搜尋訊息' })).toBeVisible();
  }
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('phone: one column at a time, picked with the three buttons; nothing is wider than the screen', async ({ page }) => {
    await openMock(page);
    await expect(column(page, '要你處理')).toBeVisible(slow);
    for (const label of columns) {
      await tabs(page).getByRole('button', { name: new RegExp('^' + label) }).click();
      await expect(column(page, label)).toBeVisible();
      for (const other of columns.filter(item => item !== label)) await expect(column(page, other)).toHaveCount(0);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await shot(page, 'phone-home-board-' + String(columns.indexOf(label) + 1));
    }
  });
});

test('an approval says which work it belongs to, and that work is not listed a second time', async ({ page }) => {
  await openMock(page);
  const card = column(page, '要你處理').getByRole('article', { name: /^核准卡：/ }).first();
  await expect(card).toBeVisible(slow);
  const work = await card.locator('dl > div').filter({ has: page.getByText('工作', { exact: true }) }).locator('dd').innerText();
  expect(work.trim()).not.toBe('');
  for (const label of ['進行中', '等待中'] as const) {
    await expect(column(page, label).getByRole('article', { name: '工作：' + work.trim(), exact: true })).toHaveCount(0);
  }
  await expect(card.getByRole('button', { name: '核准', exact: true })).not.toBeFocused();
});

test('the board has names, list structure and enough contrast', async ({ page }) => {
  await openMock(page);
  await expect(column(page, '進行中').getByRole('article').first()).toBeVisible(slow);
  const { violations } = await new AxeBuilder({ page }).include('.home-board')
    .withRules(['color-contrast', 'button-name', 'link-name', 'select-name', 'list', 'listitem', 'nested-interactive']).analyze();
  expect(violations.map(violation => violation.id + ': ' + violation.nodes.map(node => node.target.join(' ')).join(', '))).toEqual([]);
});

test('my own work item moves between the columns as its state changes', async ({ page }) => {
  const title = '看板驗證 ' + crypto.randomUUID().slice(0, 8);
  await page.goto('/');
  await signInHere(page);
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  await page.getByRole('button', { name: '新增工作項' }).click();
  const form = page.getByRole('form', { name: '新增工作項' });
  await form.getByLabel('標題').fill(title);
  await form.getByLabel('說明').fill('先整理，再請人看。');
  await form.getByRole('button', { name: '建立工作項' }).click();
  await expect(page.getByRole('row').filter({ hasText: title })).toBeVisible();

  await rail(page).getByRole('button', { name: /^首頁/ }).click();
  const card = (label: typeof columns[number]) => column(page, label).getByRole('article', { name: '工作項：' + title });
  await expect(card('進行中')).toBeVisible(slow);
  await card('進行中').locator('.work-row > summary').click();
  await expect(card('進行中')).toContainText('先整理，再請人看。');
  await card('進行中').getByRole('combobox').selectOption('in_progress');
  await expect(card('進行中').locator('.state')).toHaveText('進行中');
  await card('進行中').getByRole('combobox').selectOption('waiting');
  await expect(card('等待中')).toBeVisible();
  await expect(card('進行中')).toHaveCount(0);
});

/** One made-up task of the person signed in, in place of the service's list; `change` is what the next reads bring. */
async function oneTask(page: Page, title: string, status: AgentTask['status'] = 'running') {
  const time = () => new Date().toISOString();
  let task: AgentTask | undefined;
  const read = async () => {
    const me = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
    return task ??= taskRecord.parse({
      id: 'tsk_fake_computer', tenant_id: 'tnt_fake', request_id: 'req_fake_computer', agent_id: 'agt_fake_computer', status,
      executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
      summary: null, result: null, error_kind: null, error_message: null, run_record_id: null, created_at: time(), updated_at: time(),
      computer_use_possible: false,
      handoff: {
        version: 1, id: 'hnd_fake_computer', tenant_id: 'tnt_fake', origin_user_id: me.user.id, hop: 1, to_agent_id: 'agt_fake_computer',
        chain: [{ kind: 'user', id: me.user.id }, { kind: 'agent', id: 'agt_fake_computer' }], action_level: 'A1', data_level: 'internal',
        parent_task_id: null, request_id: 'req_fake_computer', created_at: time(),
        task: { title, instructions: title, expected_output: '' }, context: { message_ids: [], source_ids: [] },
      },
    });
  };
  const change = async (patch: Partial<AgentTask>) => { task = { ...await read(), ...patch }; return task; };
  const cancelled: string[] = [];
  await page.route(url => url.pathname === agentApiPaths.tasks, async route => { await route.fulfill({ json: { items: [await read()] } }); });
  await page.route(url => url.pathname === agentApiPaths.cancelTask('tsk_fake_computer'), async route => {
    cancelled.push(route.request().method());
    await route.fulfill({ json: await change({ status: 'cancelled', computer_use_possible: false, updated_at: time() }) });
  });
  return { change, cancelled, time };
}

test('work that may control my computer shows up by itself, in sight on a phone whichever column is picked', async ({ page }) => {
  const title = '假資料：填活動報名表';
  const { change } = await oneTask(page, title);
  await page.goto('/');
  await signInHere(page);
  await expect(column(page, '進行中').getByRole('article', { name: '工作：' + title })).toBeVisible(slow);
  const strip = page.getByRole('region', { name: '可以操作你的電腦的工作' });
  await expect(strip).toHaveCount(0);
  // The service marks the task and sends no event: an open page has to find out by itself.
  await change({ computer_use_possible: true });
  await expect(strip).toBeVisible({ timeout: 20_000 });
  await expect(strip).toContainText('可以操作你的電腦');
  const stop = strip.getByRole('button', { name: '停止工作：' + title });
  await expect(stop).toBeInViewport({ ratio: 1 });
  await shot(page, 'desktop-computer-strip');
  const { violations } = await new AxeBuilder({ page }).include('.home-board').withRules(['color-contrast', 'button-name']).analyze();
  expect(violations.map(violation => violation.id)).toEqual([]);

  await page.setViewportSize({ width: 390, height: 844 });
  for (const label of columns) {
    await tabs(page).getByRole('button', { name: new RegExp('^' + label) }).click();
    await page.locator('.home-title').scrollIntoViewIfNeeded();
    await expect(stop).toBeInViewport({ ratio: 1 });
    await stop.click({ trial: true });
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  }
  await shot(page, 'phone-computer-strip');
  // The mark goes as quietly as it came.
  await change({ computer_use_possible: false });
  await expect(strip).toHaveCount(0, { timeout: 20_000 });
});

test('work that waits for my approval can be stopped from its card', async ({ page }) => {
  const title = '假資料：寄出週報';
  const { change, cancelled, time } = await oneTask(page, title, 'awaiting_approval');
  await page.route(url => url.pathname === agentApiPaths.approvals, async route => {
    const task = await change({});
    await route.fulfill({ json: approvalList.parse({ items: [{
      id: 'apr_fake_computer', tenant_id: task.tenant_id, task_id: task.id, agent_id: task.agent_id, origin_user_id: task.handoff.origin_user_id,
      action: '寄出週報', detail: '寄給 example@example.test', status: 'pending', decided_by: null, decided_at: null, created_at: time(),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    }] }) });
  });
  await page.goto('/');
  await signInHere(page);
  const needsMe = column(page, '要你處理');
  const card = needsMe.getByRole('article', { name: '核准卡：寄出週報' });
  await expect(card).toBeVisible(slow);
  // What waits for me is on the board, so its number is on 首頁, not on Agent.
  await expect(rail(page).getByRole('button', { name: /^首頁\s*（\d+ 件）$/ })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: 'Agent', exact: true })).toBeVisible();
  const stop = needsMe.getByRole('button', { name: '停止工作：' + title });
  await shot(page, 'desktop-approval-stop');
  await page.setViewportSize({ width: 390, height: 844 });
  await stop.scrollIntoViewIfNeeded();
  await shot(page, 'phone-approval-stop');
  await stop.click();
  await expect(card).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  expect(cancelled).toEqual(['POST']);
});
