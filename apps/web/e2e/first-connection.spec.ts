import { approvalList, approvalRecord, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord, dmMessageRecord, dmRecord, messageCreate } from '@brain-ripple/contracts/chat';
import { promotionApiPaths, promotionCreate, promotionResult } from '@brain-ripple/contracts/promotions';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Request } from '@playwright/test';

import { category, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';

// The page reads its lists first and the server sends events only once the realtime connection is there. These tests
// hold that connection back, so that something can happen in between.

const slow = { timeout: 15_000 };
const contexts: BrowserContext[] = [];
// A person has at most 5 realtime connections at a time: every page is closed.
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });

async function signedIn(browser: Browser, who: string, before?: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await before?.(page);
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

/** The page's realtime connections wait until `connect()`, which returns when the server's hello has come. */
async function holdConnection(page: Page) {
  const waiting: (() => void)[] = [];
  let hellos = 0;
  await page.routeWebSocket('**/api/realtime', async socket => {
    await new Promise<void>(resolve => { waiting.push(resolve); });
    socket.connectToServer().onMessage(message => {
      socket.send(message);
      if (String(message).includes('"type":"hello"')) hellos += 1;
    });
  });
  return {
    connect: async () => {
      await expect.poll(() => waiting.length, slow).toBeGreaterThan(0);
      const before = hellos;
      for (const go of waiting.splice(0)) go();
      await expect.poll(() => hellos, slow).toBeGreaterThan(before);
    },
  };
}

/** The page's reads of the API. `settled()`: all are answered and none was sent for half a second; returns how many so far. */
function apiReads(page: Page) {
  const open = new Set<Request>();
  const refused: string[] = [];
  let asked = 0;
  let last = Date.now();
  const path = (request: Request) => new URL(request.url()).pathname;
  page.on('request', request => {
    if (request.method() !== 'GET' || !path(request).startsWith('/api/')) return;
    asked += 1;
    last = Date.now();
    open.add(request);
  });
  const done = (request: Request) => { if (open.delete(request)) last = Date.now(); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  page.on('response', response => { if (response.status() === 429) refused.push(response.request().method() + ' ' + path(response.request())); });
  return {
    refused,
    settled: async () => {
      await expect.poll(() => open.size === 0 && Date.now() - last > 500, slow).toBe(true);
      return asked;
    },
  };
}

const drawn = (page: Page) => page.evaluate(() => new Promise<void>(resolve => {
  requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(); }); });
}));
const needsMe = (page: Page) => page.getByRole('region', { name: /^要我處理/ });

async function personalAgent(page: Page, name: string) {
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name, kind: 'personal', runtime: 'cloud', model: { engine: 'claude', model: '' },
    system_prompt: '只整理資料。', capability: { summary: '整理資料' }, scope: {},
  }) });
  expect(created.status(), await created.text()).toBe(201);
  return agentDetail.parse(await created.json());
}

test('清單讀完、即時連線還沒接上時有人請我同意：連線一接上，首頁就出現那一行，不用重新整理', async ({ browser }) => {
  test.slow(); // Two people's browsers.
  const tag = crypto.randomUUID().slice(0, 8);
  const link: { held?: Awaited<ReturnType<typeof holdConnection>>; reads?: ReturnType<typeof apiReads> } = {};
  const alice = await signedIn(browser, 'alice', async page => {
    link.held = await holdConnection(page);
    link.reads = apiReads(page);
  });
  await category(alice, '首頁');
  await expect(needsMe(alice)).toBeVisible();
  const aliceId = meView.parse(await readSynced(alice, '/api/me')).user_id;
  await link.reads?.settled();

  const bob = await signedIn(browser, 'bob');
  const dm = dmRecord.parse(await (await bob.request.post('/api/dms', { data: { user_id: aliceId } })).json());
  const said = dmMessageRecord.parse(await (await bob.request.post(`/api/dms/${dm.id}/messages`, { data: { body: '報價（假資料）' + tag } })).json());
  const line = needsMe(alice).locator(`a[href="#/dm/${dm.id}"]`);
  const before = await line.count();
  const asked = await bob.request.post(promotionApiPaths.create, { data: promotionCreate.parse({
    source_kind: 'dm', dm_id: dm.id, message_ids: [said.id], target_kind: 'work_item', title: '整理報價（假資料）' + tag,
  }) });
  expect(asked.status()).toBe(201);
  const { promotion } = promotionResult.parse(await asked.json());
  expect(promotion.status).toBe('pending');
  // No connection, so no event: the page cannot know yet.
  await drawn(alice);
  await expect(line).toHaveCount(before);

  const listed = alice.waitForResponse(async response => new URL(response.url()).pathname === promotionApiPaths.list
    && response.ok() && (await response.text()).includes(promotion.id), slow);
  listed.catch(() => undefined); // The line below says it better.
  await link.held?.connect();
  await expect(line).toHaveCount(before + 1, slow);
  await listed;
  await needsMe(alice).screenshot({ path: test.info().outputPath('asked-before-connection.png') });
});

test('開頁時的第一次讀取晚回來：接上連線後讀到的新 Agent 和保留的草稿都還在，不會被舊的答案蓋掉', async ({ browser }) => {
  test.slow();
  const maker = await signedIn(browser, 'alice');
  // The draft is this Agent's, which the old answer knows too. A task of an Agent that is not in the list makes the
  // page read that list again, and this would hide an old answer that was used.
  const worker = await personalAgent(maker, '草稿-' + crypto.randomUUID().slice(0, 8));
  const page = await maker.context().newPage();
  const held = await holdConnection(page);
  const reads = apiReads(page);
  const gate: { open: () => void } = { open: () => undefined };
  const opened = new Promise<void>(resolve => { gate.open = resolve; });
  /** The first read of these two is answered by the server at once and reaches the page only when the gate opens. */
  const first = async (wanted: (url: URL) => boolean) => {
    const seen = { asked: 0, fetched: false, delivered: false };
    await page.route(wanted, async route => {
      if (route.request().method() !== 'GET') { await route.fallback(); return; }
      seen.asked += 1;
      if (seen.asked > 1) { await route.fallback(); return; }
      const response = await route.fetch();
      seen.fetched = true;
      await opened;
      await route.fulfill({ response });
      seen.delivered = true;
    });
    return seen;
  };
  const agents = await first(url => url.pathname === '/api/agents');
  const drafts = await first(url => url.pathname === '/api/approvals' && url.searchParams.get('status') === 'kept');
  await page.goto('/');
  await expect.poll(() => agents.fetched && drafts.fetched, slow).toBe(true);

  const agent = await personalAgent(maker, '晚到-' + crypto.randomUUID().slice(0, 8));
  const asked = staffRequestResult.parse(await (await maker.request.post('/api/staff/requests', {
    data: { body: '@[' + worker.name + '](' + worker.id + ') 寄出報價 [A3]', action_level: 'A3' },
  })).json());
  const pending = async () => approvalList.parse(await (await maker.request.get('/api/approvals?status=pending')).json()).items
    .find(item => item.task_id === asked.task?.id);
  await expect.poll(async () => (await pending())?.id, slow).toBeTruthy();
  const kept = approvalRecord.parse(await (await maker.request.post('/api/approvals/' + String((await pending())?.id), {
    data: { decision: 'keep_draft', via: 'button' },
  })).json());
  expect(kept.status).toBe('kept');

  await held.connect();
  const draft = needsMe(page).getByRole('article', { name: '保留的草稿：' + kept.action, exact: true });
  await expect(draft.first()).toBeVisible(slow);
  const drafted = await draft.count();
  await category(page, '訊息');
  const row = sidebar(page).getByRole('button', { name: agent.name + '（Agent）' });
  await expect(row).toBeVisible(slow);

  gate.open();
  await expect.poll(() => agents.delivered && drafts.delivered, slow).toBe(true);
  // The row is there already: look only after the page had the time to use the late answers.
  await reads.settled();
  await drawn(page);
  await expect(row).toBeVisible();
  await category(page, '首頁');
  await expect(draft).toHaveCount(drafted);
});

test('開頁時讀到一半接上連線，重讀又失敗：有錯誤訊息，不是空白；回到視窗就讀到清單，錯誤消失', async ({ browser }) => {
  const setup = await signedIn(browser, 'gina');
  const name = '重讀失敗 ' + crypto.randomUUID().slice(0, 6);
  expect((await setup.request.post('/api/channels', { data: channelCreate.parse({ name, visibility: 'private', member_ids: [] }) })).status()).toBe(201);
  const page = await setup.context().newPage();
  const held = await holdConnection(page);
  let reads = 0;
  const gate: { open: () => void } = { open: () => undefined };
  const failed = new Promise<void>(resolve => { gate.open = resolve; });
  await page.route('**/api/channels', async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    reads += 1;
    if (reads === 1) { await failed; await route.fallback(); return; }
    if (reads === 2) { await route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'x', retryable: false } } }); return; }
    await route.fallback();
  });
  await page.goto('/');
  await expect.poll(() => reads, slow).toBe(1);
  await held.connect();
  await expect.poll(() => reads, slow).toBe(2);
  const late = page.waitForResponse(response => new URL(response.url()).pathname === '/api/channels' && response.ok());
  gate.open();
  await (await late).finished();
  const banner = page.locator('.error.banner');
  await expect(banner).toBeVisible(slow);
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await category(page, '訊息');
  await expect(sidebar(page).getByRole('button', { name: new RegExp('# ' + name) })).toBeVisible(slow);
  await expect(banner).toHaveCount(0);
});

test('首頁、頻道、Agent 對話各連續重新整理 3 次：每次都多讀一遍，也不會碰到讀取上限（429）', async ({ browser }) => {
  test.slow(); // Nine page loads.
  // Lena is the one fixture person with the production limits.
  const lena = await signedIn(browser, 'lena');
  const tag = crypto.randomUUID().slice(0, 8);
  const created = await lena.request.post('/api/channels', { data: channelCreate.parse({ name: '讀取次數 ' + tag, visibility: 'private', member_ids: [] }) });
  expect(created.status(), await created.text()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  await expect.poll(async () => (await lena.request.post(`/api/channels/${channel.id}/messages`, {
    data: messageCreate.parse({ topic: '一般', body: '第一則 ' + tag }),
  })).status(), slow).toBe(201);
  const agent = await personalAgent(lena, '讀取-' + tag);

  const page = await lena.context().newPage();
  const held = await holdConnection(page);
  const reads = apiReads(page);
  for (const [place, hash] of [['home', '#/'], ['channel', '#/channel/' + channel.id], ['agent', '#/agent-dm/' + agent.id]] as const) {
    for (let time = 1; time <= 3; time += 1) {
      const start = await reads.settled();
      if (time === 1) await page.goto('/?reads=' + place + hash);
      else await page.reload();
      await expect(sidebar(page)).toBeVisible(slow);
      const opened = await reads.settled() - start;
      await held.connect();
      const connected = await reads.settled() - start;
      console.log('READS', JSON.stringify({ place, time, before_connection: opened, with_connection: connected }));
      expect(connected).toBeGreaterThan(opened);
    }
  }
  expect(reads.refused).toEqual([]);
});
