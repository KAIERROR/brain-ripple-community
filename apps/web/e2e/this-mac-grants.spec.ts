import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Route } from '@playwright/test';
import { DESKTOP_PROTOCOL } from '../src/desktop-ipc.tsx';
import { rail } from './nav.ts';

const webUrl = () => String((test.info().config.metadata as Record<string, unknown>)['webUrl']);
const contexts: BrowserContext[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });

/** FAKE DATA */
const shared = {
  agent_id: 'agt_fake', agent_name: '測試助理（假資料）',
  conversation_start_id: 'msg_fake', created_at: '2026-12-11T00:00:00.000Z', expires_at: '2026-12-11T08:00:00.000Z',
};
const grant = (id: string, app: string) => ({ ...shared, id, app: { bundle_id: 'com.example.' + app, name: app } });
type FakeGrant = ReturnType<typeof grant>;
const mcpGrant = (id: string, server_key: string, tool: string) => ({ ...shared, id, mcp: { server_key, tool } });
type FakeMcpGrant = ReturnType<typeof mcpGrant>;

/** Above the list, and only while there is something to take back. */
const stays = '你接手操作再交還後，這些允許仍然有效。不想留著，請按「收回」。';

/** A pretend server for GET /api/computer-use/grants and DELETE /api/computer-use/grants/:id. */
function fakeServer(items: FakeGrant[], listStatus = 200, mcpItems?: FakeMcpGrant[]) {
  return async (page: Page) => {
    await page.route('**/api/computer-use/grants**', async (route: Route) => {
      const request = route.request();
      if (request.method() === 'GET') {
        await route.fulfill(listStatus === 200 ? { json: { items, mcp_items: mcpItems } } : { status: listStatus, json: { error: { code: 'X' } } });
        return;
      }
      const id = decodeURIComponent(new URL(request.url()).pathname.split('/').pop() ?? '');
      await new Promise(done => setTimeout(done, 300));
      const list = mcpItems?.some(item => item.id === id) ? mcpItems : items;
      const at = list.findIndex(item => item.id === id);
      if (at < 0) { await route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND' } } }); return; }
      list.splice(at, 1);
      await route.fulfill({ status: 204 });
    });
  };
}

async function open(browser: Browser, setup: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(webUrl() + '/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  await context.addInitScript((protocol: number) => {
    const calls: string[] = [];
    Object.assign(window, {
      isTauri: true, __desktopCalls: calls,
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: (command: string, args: unknown) => {
          calls.push(command + ' ' + JSON.stringify(args ?? {}));
          if (command === 'desktop_protocol') return Promise.resolve(protocol);
          if (command === 'computer_use_get') return Promise.resolve({
            status: { screen_recording: 'granted', accessibility: 'granted', enabled: true, browser: 'agent_profile', supported: true },
            apps: [{ bundle_id: 'com.apple.Safari', name: 'Safari', decision: 'allow', fixed: null }],
          });
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return Promise.reject('not in this fake');
        },
      },
    });
  }, DESKTOP_PROTOCOL);
  const sent: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/computer-use')) sent.push(`${request.method()} ${url.pathname}`);
  });
  await setup(page);
  await page.reload();
  await expect(rail(page)).toBeVisible();
  expect(await page.evaluate(() => 'isTauri' in window)).toBe(true);
  await page.getByRole('button', { name: '設定', exact: true }).click();
  const mac = page.getByRole('region', { name: '這台 Mac' });
  await mac.getByRole('navigation', { name: '這台 Mac 的設定' }).getByRole('button', { name: '讓 AI 操作電腦', exact: true }).click();
  return { page, sent, cu: mac.getByRole('region', { name: '讓 AI 操作電腦和瀏覽器' }) };
}

test('the list comes from the server; 收回 sends DELETE, reads the list again, and never asks the desktop', async ({ browser }) => {
  const { page, sent, cu } = await open(browser, fakeServer([grant('cug_a', 'Safari'), grant('cug_b', 'Mail')]));
  const list = cu.getByRole('list', { name: '這次對話都允許' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await list.getByRole('listitem').filter({ hasText: 'Safari' }).getByRole('button', { name: '收回' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('測試助理（假資料） · Mail');
  await expect(cu.getByRole('alert')).toHaveCount(0);
  // Signed in in the app, the page also asks once whether an approve needs the app's signature, at a time of its own.
  expect(sent.filter(request => request !== 'GET /api/computer-use/proof-needed'))
    .toEqual(['GET /api/computer-use/grants', 'DELETE /api/computer-use/grants/cug_a', 'GET /api/computer-use/grants']);
  await expect.poll(() => sent).toContain('GET /api/computer-use/proof-needed');
  const calls = await page.evaluate(() => (window as unknown as { __desktopCalls: string[] }).__desktopCalls);
  expect(calls.filter(call => call.includes('grant'))).toEqual([]);
});

test('MCP tools of the same name are told apart by their code; 收回 takes back only that one', async ({ browser }) => {
  const { page, sent, cu } = await open(browser, fakeServer([grant('cug_a', 'Safari')], 200,
    [mcpGrant('cug_m1', '0a1b'.repeat(8), 'search_docs'), mcpGrant('cug_m2', '2c3d'.repeat(8), 'search_docs')]));
  const list = cu.getByRole('list', { name: '這次對話都允許' });
  await expect(list.getByRole('listitem').filter({ hasText: '擴充工具 search_docs' })).toHaveCount(2);
  await expect(cu.getByText(stays, { exact: true })).toBeVisible();
  await list.screenshot({ path: test.info().outputPath('grants-app-and-mcp.png') });
  // The page scrolls inside .main, so a section taller than the window is pictured at the wrong place. Make room for all of it.
  await page.setViewportSize({ width: 1280, height: 1600 });
  await cu.scrollIntoViewIfNeeded();
  await expect(cu).toBeInViewport({ ratio: 0.99 });
  await cu.screenshot({ path: test.info().outputPath('grants-section-wide.png') });
  await list.getByRole('listitem').filter({ hasText: '擴充工具代號 2c3d2c3d。' }).getByRole('button', { name: '收回' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(list).toContainText('測試助理（假資料） · Safari');
  await expect(list).toContainText('擴充工具代號 0a1b0a1b。');
  await list.screenshot({ path: test.info().outputPath('grants-after-taking-one-back.png') });
  expect(sent.filter(call => call.startsWith('DELETE'))).toEqual(['DELETE /api/computer-use/grants/cug_m2']);
});

test('a tool name of 128 characters stays inside its card in a narrow window', async ({ browser }) => {
  const { page, cu } = await open(browser, fakeServer([grant('cug_a', 'Safari')], 200, [mcpGrant('cug_m1', '0a1b'.repeat(8), 't'.repeat(128))]));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: '收起', exact: true }).click();
  const card = cu.getByRole('list', { name: '這次對話都允許' }).getByRole('listitem').filter({ hasText: '擴充工具' });
  const takeBack = card.getByRole('button', { name: '收回' });
  await takeBack.scrollIntoViewIfNeeded();
  // Visible is not enough: the menu or the bottom bar may lie over the button.
  await expect.poll(() => takeBack.evaluate(element => {
    const box = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })).toBe(true);
  await expect.poll(() => card.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
  await cu.getByRole('list', { name: '這次對話都允許' }).screenshot({ path: test.info().outputPath('grants-narrow-long-name.png') });
  const sentence = cu.getByText(stays, { exact: true });
  await expect(sentence).toBeVisible();
  await expect.poll(() => sentence.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
  await cu.screenshot({ path: test.info().outputPath('grants-section-narrow.png') });
});

test('empty list, a list that fails, a list the server does not have yet', async ({ browser }) => {
  const empty = await open(browser, fakeServer([]));
  await expect(empty.cu).toContainText('目前沒有。');
  await expect(empty.cu.getByText(stays, { exact: true })).toHaveCount(0);
  const broken = await open(browser, fakeServer([], 500));
  await expect(broken.cu.getByRole('alert')).toBeVisible();
  await expect(broken.cu.getByText(stays, { exact: true })).toHaveCount(0);
  const missing = await open(browser, fakeServer([], 404));
  await expect(missing.cu.getByRole('alert')).toContainText('伺服器還不支援這份清單');
  await expect(missing.cu.getByRole('alert')).not.toContainText('失效');
});

test('a grant already gone: the message, then the list is read again', async ({ browser }) => {
  const items = [grant('cug_a', 'Safari')];
  const { cu } = await open(browser, fakeServer(items));
  await expect(cu.getByRole('button', { name: '收回' })).toBeVisible();
  items.splice(0);
  await cu.getByRole('button', { name: '收回' }).click();
  await expect(cu.getByRole('alert')).toContainText('這項授權已經失效或不是你的。');
  await expect(cu).toContainText('目前沒有。');
});

test('a double click on 收回 sends one DELETE', async ({ browser }) => {
  const { sent, cu } = await open(browser, fakeServer([grant('cug_a', 'Safari')]));
  await cu.getByRole('button', { name: '收回' }).dblclick();
  await expect(cu).toContainText('目前沒有。');
  await expect(cu.getByRole('alert')).toHaveCount(0);
  expect(sent.filter(call => call.startsWith('DELETE'))).toEqual(['DELETE /api/computer-use/grants/cug_a']);
});
