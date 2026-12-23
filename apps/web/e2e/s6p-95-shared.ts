import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelRecord, dmMessageRecord, dmRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import type { APIResponse, Browser, BrowserContext, Page, Request, WebSocketRoute } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { readSynced } from './synced-read.ts';
import { rail } from './nav.ts';

const contexts: BrowserContext[] = [];
export async function closeContexts() {
  // A page can still be reading (a reread after a rename) when the test has seen what it waits for; a route
  // holding that read would fail the test with "Request context disposed" once its context closes.
  await Promise.all(
    contexts.splice(0).map(async context => {
      await Promise.all(context.pages().map(page => page.unrouteAll({ behavior: 'ignoreErrors' })));
      await context.close();
    }),
  );
}

export const realTime = process.env['E2E_REAL_TIME'] === '1';
const step = 250;
const pace = () => new Promise(done => { setTimeout(done, 25); });
/**
 * Resolves as `waiting` does; till then the page's clock is moved on 250 ms every 25 ms, at most 12 s in all, so the
 * waits of the page before it tries again pass in a tenth of the time. The realtime watchdog (55 s from the last ping,
 * the server pings every 25 s) is far: what one test moves on stays well under 30 s.
 */
export async function meanwhile<T>(page: Page, waiting: Promise<T>): Promise<T> {
  if (realTime) return waiting;
  const state = { settled: false };
  const outcome = waiting.finally(() => { state.settled = true; });
  outcome.catch(() => undefined);
  for (let ahead = 0; !state.settled && ahead < 12_000; ahead += step) {
    await page.clock.fastForward(step);
    await pace();
  }
  return outcome;
}
/**
 * `ms` of the page's time go by (moved on, or waited out with E2E_REAL_TIME=1), and a read the page makes after that is
 * back: what the page's timers asked for in that time has reached the routes. For a test that nothing more is asked.
 */
export async function later(page: Page, ms: number) {
  if (realTime) await page.evaluate(wait => new Promise(done => { setTimeout(done, wait); }), ms);
  else await page.clock.fastForward(ms);
  await page.evaluate(async () => { await fetch('/api/me'); });
}
/**
 * Sends again till the answer is not a 429 (the rate limits the suite shares), every `every` ms, at most `patience`
 * ms; the last answer either way. The first 429 gives the test `extra` ms more.
 */
export async function untilNotBusy(send: () => Promise<APIResponse>, every: number, patience: number, extra: number) {
  let response = await send();
  if (response.status() !== 429) return response;
  test.info().setTimeout(test.info().timeout + extra);
  await expect.poll(async () => { response = await send(); return response.status(); }, { intervals: [every], timeout: patience })
    .not.toBe(429).catch(() => undefined);
  return response;
}

/** Every realtime event a page's sockets received, from before it signs in. */
const events = new WeakMap<Page, ServerEvent[]>();
export async function signIn(browser: Browser, who: string, before?: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  if (!realTime) await page.clock.install();
  await before?.(page);
  const seen: ServerEvent[] = [];
  events.set(page, seen);
  page.on('websocket', socket => {
    socket.on('framereceived', frame => {
      let payload: unknown;
      try { payload = JSON.parse(String(frame.payload)); } catch { return; }
      const event = serverEvent.safeParse(payload);
      if (event.success) seen.push(event.data);
    });
  });
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  // On a busy machine the notice people read before joining can take longer than the default 5 s to step aside.
  await expect(rail(page)).toBeVisible({ timeout: 10_000 });
  return page;
}
export const slow = { timeout: 10_000 };
export type Change = 'message.edited' | 'message.deleted' | 'dm_message.edited' | 'dm_message.deleted';
/** The reader's socket has the event for that message: the page has handled it before the held answer goes through. */
export async function received(page: Page, type: Change, messageId: string) {
  await expect.poll(() => (events.get(page) ?? []).some(event => event.type === type && event.message.id === messageId), slow).toBe(true);
}
/**
 * The reader's socket has the event of that new message. A view opened before it comes takes the message as a live
 * line, also when its first page is being kept by the test: a test about a view with no line yet waits for this.
 */
export async function arrived(page: Page, messageId: string) {
  await expect.poll(() => (events.get(page) ?? []).some(event => event.type === 'message.created' && event.message.id === messageId), slow).toBe(true);
}
export interface Link { page: Page; away: boolean; missed: ServerEvent[]; socket: WebSocketRoute | undefined }
export async function cuttable(page: Page) {
  const link: Link = { page, away: false, missed: [], socket: undefined };
  await page.routeWebSocket('**/api/realtime', socket => {
    link.socket = socket;
    socket.connectToServer().onMessage(message => {
      let payload: unknown;
      try { payload = JSON.parse(String(message)); } catch { payload = undefined; }
      const event = serverEvent.safeParse(payload);
      if (event.success && event.data.type === 'topic.renamed' && !ownChannels.has(event.data.channel_id)) return;
      if (!link.away || !event.success || event.data.type === 'ping') { socket.send(message); return; }
      link.missed.push(event.data);
    });
  });
  return link;
}
/** The change was sent while the reader was away: the page did not get it and never will as an event. */
export async function missed(link: Link, type: Change, messageId: string) {
  await expect.poll(() => link.missed.some(event => event.type === type && event.message.id === messageId), slow).toBe(true);
}
/**
 * The removal renamed the topic that message opened, and that event too was sent while the reader was away. It is an
 * event of its own (sent just before message.deleted): a test waits for both before it reconnects, so that neither
 * can reach the new connection and the view shows only what it reads.
 */
export async function missedRename(link: Link, messageId: string) {
  await expect.poll(() => link.missed.some(event => event.type === 'topic.renamed' && event.message_id === messageId), slow).toBe(true);
}
/**
 * The connection drops and the page opens a new one, which resyncs. The page waits 1 s before it connects again
 * (realtime.ts): its clock is moved on till the new connection is there.
 */
export async function reconnect(link: Link) {
  const old = link.socket;
  if (!old) throw new Error('the reader has no realtime connection');
  link.away = false;
  await old.close();
  if (realTime) return;
  await expect.poll(async () => {
    if (link.socket === old) await link.page.clock.fastForward(step);
    return link.socket !== old;
  }, { intervals: [50], timeout: 10_000 }).toBe(true);
}
export const thread = (page: Page) => page.getByRole('list', { name: '訊息' });
/**
 * The first read of the conversation the page just opened is over, also when it failed. Lines can be there before
 * that, each from its own live event, and the read then still brings what the server has by the time it gets there.
 * Call it before changing something the page must not know about, unless the test holds that read itself.
 */
export async function opened(page: Page) {
  await expect(thread(page)).toHaveAttribute('aria-busy', 'false', slow);
}
export const userId = async (page: Page) => meView.parse(await readSynced(page, '/api/me')).user_id;
export const tagged = () => Math.random().toString(36).slice(2, 8);

/** A promise and the call that settles it. */
export function signal() {
  const made: { resolve: () => void } = { resolve: () => undefined };
  const promise = new Promise<void>(done => { made.resolve = done; });
  return { promise, resolve: () => { made.resolve(); } };
}

export async function hold(page: Page, path: string, when: (url: URL) => boolean = () => true) {
  let open = false;
  const gate = signal();
  const reached = signal();
  const handed = signal();
  await page.route(url => url.pathname === path, async route => {
    if (open || route.request().method() !== 'GET' || !when(new URL(route.request().url()))) return route.fallback();
    const response = await route.fetch(); // made before the change
    reached.resolve();
    await gate.promise;
    await route.fulfill({ response });
    handed.resolve();
  });
  return { inFlight: reached.promise, release: () => { open = true; gate.resolve(); }, delivered: handed.promise };
}
/** Only the first read is held (`when` of `hold`). */
export function firstOnly() {
  let asked = 0;
  return () => { asked += 1; return asked === 1; };
}
/**
 * The page has the held answer and has acted on it: a read the page made after it is back, and the page has drawn
 * since. When the answer is rightly left out, nothing on screen says it came.
 */
export async function acted(page: Page, read: { delivered: Promise<void> }) {
  await read.delivered;
  await page.evaluate(async () => {
    await fetch('/api/me');
    await new Promise(done => { requestAnimationFrame(() => { requestAnimationFrame(done); }); });
  });
}
export const go = (page: Page, hash: string) => page.evaluate(next => { location.hash = next; }, hash);
/**
 * That page reads `path` 2 lines at a time (the API's `limit`; 50 otherwise). With `held`, the reads that ask for an
 * older page are held as `hold` does.
 */
export async function shortPages(page: Page, path: string, held = false) {
  let open = !held;
  const gate = signal();
  const reached = signal();
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '2');
    if (open || !url.searchParams.has('before')) return route.continue({ url: url.toString() });
    const response = await route.fetch({ url: url.toString() }); // made before the change
    reached.resolve();
    await gate.promise;
    await route.fulfill({ response });
  });
  return { inFlight: reached.promise, release: () => { open = true; gate.resolve(); } };
}
/** No box on the page (the composer's 「主題」) is filled with that text. */
export async function inNoBox(page: Page, text: string) {
  await expect.poll(() => page.locator('input, textarea').evaluateAll(
    boxes => boxes.map(box => (box as HTMLInputElement | HTMLTextAreaElement).value).join('\n')), slow).not.toContain(text);
}

let shared: Promise<{ id: string; name: string }> | undefined;
/** The channels made by this worker (`room`): the ones whose renames reach a cuttable reader. */
const ownChannels = new Set<string>();
/** A private channel of Alice's with Bob in it, for one test alone; `room` is the one a worker's tests share. */
export async function newRoom(alice: Page, bob: Page, name = '載入中 ' + tagged()) {
  const data = { name, visibility: 'private', member_ids: [await userId(bob)] };
  const created = await untilNotBusy(() => alice.request.post('/api/channels', { data }), 2000, 70_000, 75_000);
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  ownChannels.add(channel.id);
  return { id: channel.id, name: channel.name };
}
export async function room(alice: Page, bob: Page) {
  shared ??= newRoom(alice, bob).catch((problem: unknown) => { shared = undefined; throw problem; });
  return shared;
}
/**
 * A write through the API as that person. The suite shares Alice, and a person may write 20 messages per 10 s
 * (chat.ts defaultRateLimits): on a 429 this waits for the window to move on, at most 15 s.
 */
export async function write(page: Page, method: 'post' | 'patch' | 'delete', path: string, data?: object, patience = 15_000) {
  return untilNotBusy(() => page.request[method](path, data ? { data } : {}), 1000, patience, patience);
}
export async function post(page: Page, channelId: string, topic: string, body: string) {
  const response = await write(page, 'post', '/api/channels/' + channelId + '/messages', { topic, body });
  expect(response.status()).toBe(201);
  return messageRecord.parse(await response.json());
}
export async function edit(page: Page, messageId: string, body: string) {
  expect((await write(page, 'patch', '/api/messages/' + messageId, { body })).status()).toBe(200);
}
/**
 * Alice removes a mis-posted secret as the only core member: it takes effect at once. A person may remove 20 messages
 * a minute (message-removal.ts) and this file alone removes 19: on a 429 this waits for that window, at most 65 s.
 */
export async function remove(alice: Page, messageId: string) {
  expect((await write(alice, 'post', '/api/messages/' + messageId + '/removal', { reason: 'credential' }, 65_000)).status()).toBe(201);
}
// Alice's DM with Bob, opened once for the whole file: opening a DM counts as creating (10 a minute per person,
// chat.ts defaultRateLimits, the count new channels use) and the full suite shares Alice. On a 429 this waits for that
// window, at most 65 s.
let dm: Promise<string> | undefined;
export async function openDm(alice: Page, bob: Page) {
  const opened = await write(alice, 'post', '/api/dms', { user_id: await userId(bob) }, 65_000);
  expect(opened.ok()).toBe(true);
  return dmRecord.parse(await opened.json()).id;
}
export async function dmWith(alice: Page, bob: Page) {
  dm ??= openDm(alice, bob).catch((problem: unknown) => { dm = undefined; throw problem; });
  return dm;
}
export async function postDm(page: Page, dmId: string, body: string) {
  const response = await write(page, 'post', '/api/dms/' + dmId + '/messages', { body });
  expect(response.status()).toBe(201);
  return dmMessageRecord.parse(await response.json());
}
export async function editDm(page: Page, messageId: string, body: string) {
  expect((await write(page, 'patch', '/api/dm-messages/' + messageId, { body })).status()).toBe(200);
}
export async function deleteDm(page: Page, messageId: string) {
  expect((await write(page, 'delete', '/api/dm-messages/' + messageId)).status()).toBe(200);
}

export const badGateway = { status: 502, contentType: 'application/json', body: '{}' };
/** From now on the first `times` reads of `path` (GET) fail with a 502, as while the API restarts. `asked` counts every read. */
export async function failing(page: Page, path: string, times: number) {
  const seen = { asked: 0 };
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    seen.asked += 1;
    if (seen.asked > times) await route.fallback();
    else await route.fulfill(badGateway);
  });
  return seen;
}
export function ownReads(page: Page, path: string) {
  const asked = new Set<Request>();
  const kept = new Set<Request>();
  const state = { parking: false, askedAgainBy: 0 };
  const mine = (request: Request) => request.method() === 'GET' && new URL(request.url()).pathname === path;
  page.on('request', request => { if (mine(request)) asked.add(request); });
  page.on('response', response => {
    if (!mine(response.request()) || response.status() !== 429) return;
    // As the page waits (api.ts retryDelay): Retry-After in seconds; without it no longer than all its waits (10 s).
    const after = response.headers()['retry-after']?.trim() ?? '';
    const wait = /^\d+$/.test(after) ? Number(after) * 1000 : 10_000;
    state.askedAgainBy = Math.max(state.askedAgainBy, Date.now() + wait + 500);
  });
  page.on('requestfinished', request => { asked.delete(request); });
  page.on('requestfailed', request => { asked.delete(request); });
  const unsettled = () => (Date.now() < state.askedAgainBy ? 1 : 0) + [...asked].filter(request => !kept.has(request)).length;
  return {
    async park() {
      state.parking = true;
      await page.route(url => url.pathname === path, async route => {
        if (state.parking && route.request().method() === 'GET') kept.add(route.request());
        else await route.fallback();
      });
      await expect.poll(unsettled, { timeout: 20_000 }).toBe(0);
    },
    open() { state.parking = false; },
  };
}
/** The first read of `path` (GET) from now on is kept until `release()` and then fails with a 502. `asked` counts every read. */
export async function failLate(page: Page, path: string) {
  const seen = { asked: 0 };
  const gate = signal();
  const reached = signal();
  const handed = signal();
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    seen.asked += 1;
    if (seen.asked > 1) { await route.fallback(); return; }
    reached.resolve();
    await gate.promise;
    await route.fulfill(badGateway);
    handed.resolve();
  });
  return { seen, inFlight: reached.promise, release: gate.resolve, delivered: handed.promise };
}
/** The next read of `path` that the server answers well. */
export const nextRead = (page: Page, path: string) => page.waitForResponse(response => new URL(response.url()).pathname === path
  && response.request().method() === 'GET' && response.ok());
/** The error line of a read after a reconnect that failed every time. */
export const reloadLine = (page: Page) => page.getByRole('alert').filter({ has: page.getByRole('button', { name: '重新載入' }) });
export const hashOf = (page: Page) => page.evaluate(() => decodeURIComponent(location.hash));
/** Alice and Bob signed in; the realtime connection of `reader` is there and can be cut. */
export async function pair(browser: Browser, reader: 'alice' | 'bob' = 'bob') {
  const links: Link[] = [];
  const cut = async (page: Page) => { links.push(await cuttable(page)); };
  const [alice, bob] = await Promise.all([signIn(browser, 'alice', reader === 'alice' ? cut : undefined),
    signIn(browser, 'bob', reader === 'bob' ? cut : undefined)]);
  const link = links[0];
  if (!link) throw new Error('the reader has no realtime connection');
  // The server sends events from its hello on: what somebody does before that never comes to the reader as an event.
  await expect.poll(() => (events.get(link.page) ?? []).some(event => event.type === 'hello'), slow).toBe(true);
  return { alice, bob, link };
}
export const topicHash = (channelId: string, topic: string) => '#/channel/' + channelId + '/' + encodeURIComponent(topic);


// The reload after a removal that failed because someone had got there first (409): `reloadAfterStale` in
// conversation.tsx. Alice removes the message somewhere else (the API here) while her page is cut off, then asks for
// the same removal on the page. The page's own request waits out the 20 removals a minute the suite shares, as
// `remove` does.
export async function removeOnPage(alice: Page, messageId: string) {
  await alice.route(url => url.pathname === '/api/messages/' + messageId + '/removal', async route => {
    await route.fulfill({ response: await untilNotBusy(() => route.fetch(), 2000, 65_000, 70_000) });
  });
  await thread(alice).locator(`li[data-id="${messageId}"]`).getByRole('button', { name: '更多：Alice 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await form.getByRole('radio', { name: '金鑰、密碼或權杖' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();
}
/** A line posted while the reader was away: the page did not get it as an event. */
export async function missedNew(link: Link, messageId: string) {
  await expect.poll(() => link.missed.some(event => event.type === 'message.created' && event.message.id === messageId), slow).toBe(true);
}

export const refused = { status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }) };
export const notFoundLine = (page: Page) => page.getByRole('alert').filter({ hasText: '找不到這個對話，或你沒有權限。' });
/**
 * The first read of `path` (GET, and `when`) from now is kept until `release()` and then gets `answer`: by default
 * 404, the reader was taken out of the conversation while it was on its way. Later reads go through, or with
 * `later: 'fail'` all fail with a 502. `asked` counts every read; `failed` resolves when `failures` of those 502s
 * have been handed to the page.
 */
export async function refusedLate(page: Page, path: string,
  options: { when?: (url: URL) => boolean; later?: 'fail'; failures?: number; answer?: typeof refused } = {}) {
  const seen = { asked: 0, failed: 0 };
  let kept = false;
  const gate = signal();
  const reached = signal();
  const handed = signal();
  const failed = signal();
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    if (!kept && (options.when?.(new URL(route.request().url())) ?? true)) {
      kept = true;
      seen.asked += 1;
      reached.resolve();
      await gate.promise;
      await route.fulfill(options.answer ?? refused);
      handed.resolve();
      return;
    }
    seen.asked += 1;
    if (options.later !== 'fail') { await route.fallback(); return; }
    await route.fulfill(badGateway);
    seen.failed += 1;
    if (seen.failed === (options.failures ?? 4)) failed.resolve();
  });
  return { seen, inFlight: reached.promise, release: gate.resolve, delivered: handed.promise, failed: failed.promise };
}

export const busyLine = (page: Page) => page.getByText('服務暫時無法處理請求');
export const searchHash = (text: string) => '#/search/' + encodeURIComponent('q=' + encodeURIComponent(text));
export const busySentence = '服務暫時無法處理請求';
/**
 * From now on the reads of `path` (GET) fail with a 502 while `down()` says so. `asked` counts every read, `failed`
 * the 502s handed to the page.
 */
export async function failWhile(page: Page, path: string, down: () => boolean) {
  const seen = { asked: 0, failed: 0, at: [] as number[] };
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    seen.asked += 1;
    seen.at.push(Date.now());
    if (!down()) { await route.fallback(); return; }
    await route.fulfill(badGateway);
    seen.failed += 1;
  });
  return seen;
}
