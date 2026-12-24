import { approvalList, approvalRecord, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord, dmMessageRecord, dmRecord, messageCreate, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { promotionApiPaths, promotionCreate, promotionResult } from '@brain-ripple/contracts/promotions';
import { closeCodes } from '@brain-ripple/contracts/realtime';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Request } from '@playwright/test';

import { category, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';
import { closeContexts } from './close-contexts.ts';

// The page reads its lists first and the server sends events only once the realtime connection is there. These tests
// hold that connection back, so that something can happen in between.

const slow = { timeout: 15_000 };
const contexts: BrowserContext[] = [];
// A person has at most 5 realtime connections at a time: every page is closed.
test.afterEach(() => closeContexts(contexts));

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

/** The page's reads of the API. `settled()`: all are answered and none was sent for half a second; returns how many so far. `asked()`: how many so far, without waiting. */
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
    asked: () => asked,
    settled: async () => {
      await expect.poll(() => open.size === 0 && Date.now() - last > 500, slow).toBe(true);
      return asked;
    },
  };
}

const drawn = (page: Page) => page.evaluate(() => new Promise<void>(resolve => {
  requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(); }); });
}));
const needsMe = (page: Page) => page.getByRole('region', { name: /^要你處理/ });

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
  // No other test sends a request between Grace and Heidi: the line on Home counts every one of this direct message.
  const tag = crypto.randomUUID().slice(0, 8);
  const link: { held?: Awaited<ReturnType<typeof holdConnection>>; reads?: ReturnType<typeof apiReads> } = {};
  const heidi = await signedIn(browser, 'heidi', async page => {
    link.held = await holdConnection(page);
    link.reads = apiReads(page);
  });
  await category(heidi, '首頁');
  await expect(needsMe(heidi)).toBeVisible();
  const heidiId = meView.parse(await readSynced(heidi, '/api/me')).user_id;
  await link.reads?.settled();

  const grace = await signedIn(browser, 'grace');
  const dm = dmRecord.parse(await (await grace.request.post('/api/dms', { data: { user_id: heidiId } })).json());
  const said = dmMessageRecord.parse(await (await grace.request.post(`/api/dms/${dm.id}/messages`, { data: { body: '報價（假資料）' + tag } })).json());
  const line = needsMe(heidi).locator(`a[href="#/dm/${dm.id}"]`);
  await expect(line).toHaveCount(0);
  const asked = await grace.request.post(promotionApiPaths.create, { data: promotionCreate.parse({
    source_kind: 'dm', dm_id: dm.id, message_ids: [said.id], target_kind: 'work_item', title: '整理報價（假資料）' + tag,
  }) });
  expect(asked.status()).toBe(201);
  const { promotion } = promotionResult.parse(await asked.json());
  try {
    expect(promotion.status).toBe('pending');
    // No connection, so no event: the page cannot know yet.
    await drawn(heidi);
    await expect(line).toHaveCount(0);

    const listed = heidi.waitForResponse(async response => new URL(response.url()).pathname === promotionApiPaths.list
      && response.ok() && (await response.text()).includes(promotion.id), slow);
    listed.catch(() => undefined); // The line below says it better.
    await link.held?.connect();
    await expect(line).toHaveCount(1, slow);
    await listed;
    await needsMe(heidi).screenshot({ path: test.info().outputPath('asked-before-connection.png') });
  } finally {
    // Nothing stays waiting for Heidi.
    expect((await grace.request.post(promotionApiPaths.withdraw(promotion.id), { data: {} })).status()).toBe(200);
  }
});

test('跳到較早的一則訊息後連線才接上：畫面留在那一則，連線前送出的新訊息也在', async ({ browser }) => {
  test.setTimeout(120_000); // 53 messages, at most 20 in 10 seconds per person.
  const [grace, heidi] = await Promise.all(['grace', 'heidi'].map(who => signedIn(browser, who)));
  if (!grace || !heidi) throw new Error('sign-in failed');
  const tag = crypto.randomUUID().slice(0, 8);
  const heidiId = meView.parse(await readSynced(heidi, '/api/me')).user_id;
  const created = await grace.request.post('/api/channels', { data: channelCreate.parse({ name: '跳到訊息 ' + tag, visibility: 'private', member_ids: [heidiId] }) });
  expect(created.status(), await created.text()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  const post = async (from: Page, body: string) => {
    for (;;) {
      const response = await from.request.post(`/api/channels/${channel.id}/messages`, { data: messageCreate.parse({ topic: '一般', body }) });
      if (response.status() !== 429) {
        expect(response.status()).toBe(201);
        return messageRecord.parse(await response.json());
      }
      await from.waitForTimeout(1000);
    }
  };
  const target = await post(grace, '要找的那一則 ' + tag);
  // 52 newer ones: the target is not on the newest page (50).
  await Promise.all([grace, heidi].map(async (from, half) => {
    for (let index = 0; index < 26; index += 1) await post(from, `進度 ${String(half * 26 + index)}`);
  }));

  const page = await heidi.context().newPage();
  const held = await holdConnection(page);
  const reads = apiReads(page);
  const line = (id: string) => page.locator(`li[data-id="${id}"]`);
  await page.goto('/#/channel/' + channel.id + '/' + encodeURIComponent('一般') + '/' + target.id);
  await expect(line(target.id)).toBeInViewport(slow);
  await reads.settled();
  const second = await post(grace, '連線前送出一 ' + tag);
  await drawn(page);
  await expect(line(second.id)).toHaveCount(0);

  // Two people wrote at the same moment: the first line of the newest page was stored after the last line before that
  // page, but begun a millisecond earlier. That last line has not left the topic, and the view stays in it.
  const path = `/api/channels/${channel.id}/messages`;
  const stored = async (before?: string) => messagePage.parse(await (await grace.request.get(path, { params: { topic: '一般', ...(before && { before }) } })).json()).items;
  const first = (await stored())[0];
  const last = first && (await stored(first.id)).at(-1);
  if (!first || !last) throw new Error('the newest page has nothing before it');
  let crossed = 0;
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    const response = await route.fetch();
    const read = messagePage.parse(await response.json());
    const items = read.items.map(item => item.id === first.id
      ? { ...item, created_at: new Date(Date.parse(last.created_at) - 1).toISOString() } : item);
    if (items[0]?.id === first.id) crossed += 1;
    await route.fulfill({ response, json: { ...read, items } });
  });

  await held.connect();
  await expect(line(second.id)).toHaveCount(1, slow);
  await reads.settled();
  await drawn(page);
  await expect(line(target.id)).toBeInViewport();
  await expect(line(target.id)).toHaveClass(/focused/);
  expect(crossed).toBeGreaterThan(0);
  expect(decodeURIComponent(new URL(page.url()).hash)).toContain('/一般');
  await page.screenshot({ path: test.info().outputPath('jump-stays-after-connection.png') });

  // The same for a reader at the top of the newest page, without a link to a message.
  await page.goto('/?reads=top#/channel/' + channel.id);
  await expect(line(second.id)).toHaveCount(1, slow);
  await reads.settled();
  const top = await page.locator('li[data-id]').first().getAttribute('data-id');
  if (!top) throw new Error('the first line has no id');
  await line(top).scrollIntoViewIfNeeded();
  await reads.settled();
  await expect(line(top)).toBeInViewport();
  const third = await post(grace, '連線前送出二 ' + tag);
  await held.connect();
  await expect(line(third.id)).toHaveCount(1, slow);
  await reads.settled();
  await drawn(page);
  await expect(line(top)).toBeInViewport();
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
  // Other tests keep drafts of the same action for alice in the shared database: look only at this card.
  const draft = needsMe(page).getByRole('article', { name: '保留的草稿：' + kept.action, exact: true })
    .and(page.locator('[data-approval="' + kept.id + '"]'));
  await expect(draft).toBeVisible(slow);
  await category(page, 'Agent');
  const row = sidebar(page).getByRole('button', { name: agent.name, exact: true });
  await expect(row).toBeVisible(slow);

  gate.open();
  await expect.poll(() => agents.delivered && drafts.delivered, slow).toBe(true);
  // The row is there already: look only after the page had the time to use the late answers.
  await reads.settled();
  await drawn(page);
  await expect(row).toBeVisible();
  await category(page, '首頁');
  await expect(draft).toHaveCount(1);
  // Leave no kept draft on alice's home for the tests after this one.
  expect((await maker.request.post('/api/tasks/' + String(asked.task?.id) + '/cancel', { data: {} })).status()).toBe(200);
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

test('伺服器連續兩次說同時開著的分頁太多：第一次照常顯示正在重新連線，第二次對話頁才說明先暫停連線；回到這一頁就重新連上，那句話消失', async ({ browser }) => {
  const setup = await signedIn(browser, 'gina');
  const name = '分頁太多 ' + crypto.randomUUID().slice(0, 6);
  const created = await setup.request.post('/api/channels', { data: channelCreate.parse({ name, visibility: 'private', member_ids: [] }) });
  expect(created.status(), await created.text()).toBe(201);
  const page = await setup.context().newPage();
  // The page waits a minute and a half after the first refusal: its clock is moved on.
  await page.clock.install();
  const server = { full: true };
  await page.routeWebSocket('**/api/realtime', async socket => {
    if (server.full) await socket.close({ code: closeCodes.tooManyConnections });
    else socket.connectToServer();
  });
  await page.goto('/#/channel/' + channelRecord.parse(await created.json()).id);
  await expect(page.getByRole('heading', { name: '# ' + name, exact: true })).toBeVisible(slow);
  const paused = page.getByRole('status').filter({ hasText: '同時開著的分頁太多，這一頁先暫停連線。' });
  await expect(page.getByText('連線中斷，正在重新連線…')).toBeVisible(slow);
  await expect(paused).toHaveCount(0);
  await page.clock.fastForward('01:31');
  await expect(paused).toBeVisible(slow);
  await expect(page.getByText('正在重新連線')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('too-many-tabs.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  // The sentence and the message box fit on one phone screen.
  const box = page.getByRole('textbox', { name: '訊息', exact: true });
  await box.scrollIntoViewIfNeeded();
  await expect(box).toBeInViewport({ ratio: 1, ...slow });
  await expect(paused).toBeInViewport({ ratio: 1, ...slow });
  await page.screenshot({ path: test.info().outputPath('too-many-tabs-narrow.png') });
  server.full = false;
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect(paused).toHaveCount(0, slow);
  await expect(page.locator('.connection')).toHaveCount(0, slow);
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
      // The hello may still be on its way to the page: count only after the page has started to read again.
      await expect.poll(() => reads.asked() - start, slow).toBeGreaterThan(opened);
      const connected = await reads.settled() - start;
      console.log('READS', JSON.stringify({ place, time, before_connection: opened, with_connection: connected }));
      expect(connected).toBeGreaterThan(opened);
    }
  }
  expect(reads.refused).toEqual([]);
});
