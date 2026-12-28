import { agentApiPaths, taskRecord } from '@brain-ripple/contracts/a2a';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';

import { signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

interface Box { top: number; bottom: number; left: number; right: number }
/** Two boxes that share no area; boxes that only touch are apart. */
const apart = (one: Box, other: Box) =>
  one.bottom <= other.top || other.bottom <= one.top || one.right <= other.left || other.right <= one.left;
const boxOf = (item: Locator) => item.evaluate(node => {
  const { top, bottom, left, right } = node.getBoundingClientRect();
  return { top, bottom, left, right };
});

/** The box with what is drawn around it: its widest box-shadow spread, or its outline and the outline's offset. */
const drawnAround = (item: Locator, kind: 'shadow' | 'outline') => item.evaluate((node, what) => {
  const style = getComputedStyle(node);
  // A computed shadow reads 「rgb(…) 0px 0px 0px 8px, …」: the spread is the last length of each shadow.
  const out = what === 'outline'
    ? (style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset))
    : Math.max(0, ...(style.boxShadow.match(/-?[\d.]+px(?=\s*(?:,|$))/g) ?? []).map(length => parseFloat(length)));
  const { top, bottom, left, right } = node.getBoundingClientRect();
  return { out, box: { top: top - out, bottom: bottom + out, left: left - out, right: right + out } };
}, kind);

/** My open tasks are one made-up task that is running, so the ring above 「我的」 glows. */
async function oneRunning(page: Page) {
  const me = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
  const time = new Date().toISOString();
  const title = '假資料：執行中的工作';
  const task = taskRecord.parse({
    id: 'tsk_fake_running', tenant_id: 'tnt_fake', request_id: 'req_fake_running', agent_id: 'agt_fake_running', status: 'running',
    executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
    summary: null, result: null, error_kind: null, error_message: null, run_record_id: null, created_at: time, updated_at: time,
    computer_use_possible: false,
    handoff: {
      version: 1, id: 'hnd_fake_running', tenant_id: 'tnt_fake', origin_user_id: me.user.id, hop: 1, to_agent_id: 'agt_fake_running',
      chain: [{ kind: 'user', id: me.user.id }, { kind: 'agent', id: 'agt_fake_running' }], action_level: 'A1', data_level: 'internal',
      parent_task_id: null, request_id: 'req_fake_running', created_at: time,
      task: { title, instructions: title, expected_output: '' }, context: { message_ids: [], source_ids: [] },
    },
  });
  await page.route(url => url.pathname === agentApiPaths.tasks, async route => { await route.fulfill({ json: { items: [task] } }); });
}

/** A new channel of Ivan's alone, open at this size. Its name is too long for a phone's title row. */
async function openChannel(browser: Browser, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=ivan');
  await signInHere(page);
  await oneRunning(page);
  const name = '假資料很長的頻道名稱用來看手機標題列放不下時名字會不會讓位-' + crypto.randomUUID().slice(0, 4);
  const response = await page.request.post('/api/channels', {
    headers: { origin: new URL(page.url()).origin }, data: { name, visibility: 'public', member_ids: [] },
  });
  expect(response.ok(), '/api/channels ' + String(response.status())).toBe(true);
  const { id } = await response.json() as { id: string };
  await page.goto('/#/channel/' + id);
  await page.reload();
  const header = page.locator('header.conversation-header');
  const title = header.getByRole('heading', { level: 1, name: '# ' + name, exact: true });
  await expect(title).toBeVisible();
  return { page, header, title };
}

/** The topic, the people count and 「⋯」 sit on the name's row, whole, and nothing runs past the row or the screen. */
async function titleRowOnOneLine(page: Page, header: Locator, title: Locator) {
  const name = await boxOf(title);
  const middle = (name.top + name.bottom) / 2;
  const people = header.getByText(/^\d+ 人$/);
  const more = header.getByRole('button', { name: /^更多選項/ });
  const parts = [['the topic', header.getByRole('button', { name: /^主題：/ })], ['the people count', people], ['「⋯」', more]] as const;
  for (const [what, part] of parts) {
    const box = await boxOf(part);
    expect(box.top <= middle && middle <= box.bottom, `${what} is not on the name's line`).toBe(true);
  }
  for (const part of [people, more]) {
    expect(await part.evaluate(node => node.scrollWidth - node.clientWidth), 'a part at the end of the row is cut').toBeLessThanOrEqual(0);
  }
  expect(await header.evaluate(node => node.scrollWidth - node.clientWidth), 'the row runs past its end').toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page runs past the screen').toBeLessThanOrEqual(0);
}

/** With the message box focused, its outline stays off 「上限 10,000 字」, which is whole on the screen. */
async function limitHintClear(page: Page) {
  const input = page.getByRole('textbox', { name: '訊息', exact: true });
  const hint = page.locator('.composer .char-limit');
  await expect(hint).toHaveText('上限 10,000 字');
  await input.click();
  await expect(input).toBeFocused();
  const { out, box } = await drawnAround(input, 'outline');
  expect(out, 'the focus outline is drawn').toBeGreaterThan(0);
  expect(apart(box, await boxOf(hint)), 'the focus outline runs over 「上限 10,000 字」').toBe(true);
  await expect(hint).toBeInViewport({ ratio: 1 });
}

const runRing = (page: Page) => page.getByRole('button', { name: /^你的執行中工作 \d+ 件/ });

test('wide: the 訊息 title row is one line, the focus outline clears 「上限 10,000 字」, and the running glow clears 「我的」', async ({ browser }) => {
  const { page, header, title } = await openChannel(browser, { width: 1280, height: 800 });
  await titleRowOnOneLine(page, header, title);

  const ring = runRing(page);
  await expect(ring).toHaveClass(/\brunning\b/);
  const label = page.locator('.run-label');
  await expect(label).toHaveText('我的');
  await expect(label).toBeVisible();
  const { out, box } = await drawnAround(ring, 'shadow');
  expect(out, 'the ring glows').toBeGreaterThan(0);
  expect(apart(box, await boxOf(label)), 'the glow runs over 「我的」').toBe(true);

  await limitHintClear(page);
  await page.screenshot({ path: test.info().outputPath('messages-layout-wide.png') });
});

test('phone: the 訊息 title row stays one line with the name cut short, the focus outline clears 「上限 10,000 字」, and no 「我的」 sits under the glow', async ({ browser }) => {
  const { page, header, title } = await openChannel(browser, { width: 390, height: 844 });
  await titleRowOnOneLine(page, header, title);
  // The name gives way on the row, not a line of its own.
  expect(await title.evaluate(node => node.scrollWidth - node.clientWidth), 'the long name is not cut').toBeGreaterThan(0);

  // In the top bar the ring has no 「我的」 under it.
  await expect(runRing(page)).toHaveClass(/\brunning\b/);
  await expect(runRing(page)).toBeVisible();
  await expect(page.locator('.run-label')).toBeHidden();

  await limitHintClear(page);
  await page.screenshot({ path: test.info().outputPath('messages-layout-phone.png') });
});
