import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Request, TestInfo } from '@playwright/test';
import { defaultTierLabels, memberApiPaths, tierChangeApiPaths } from '@brain-ripple/contracts/members';

import { category, sidebar, signInHere } from './nav.ts';
import { closeContexts } from './close-contexts.ts';
import { pageSettled } from './waits.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  return page;
}

async function picture(page: Page, testInfo: TestInfo, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page is wider than the window')
    .toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath(name + '.png'), fullPage: true });
}

/** Phone width, with the second column closed: it lies over the page there. */
async function phone(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

/**
 * The page's reads of my permissions (GET /api/me). Call before it signs in: the page reads them when it opens and
 * again when its realtime connection is there.
 */
function permissionReads(page: Page) {
  let sent = 0;
  let connected = false;
  let reread = false;
  const out = new Set<Request>();
  const afterConnecting = new Set<Request>();
  page.on('websocket', socket => { socket.on('framereceived', frame => { connected ||= String(frame.payload).includes('"type":"hello"'); }); });
  page.on('request', request => {
    if (request.method() !== 'GET' || new URL(request.url()).pathname !== '/api/me') return;
    sent += 1;
    out.add(request);
    if (connected) afterConnecting.add(request);
  });
  page.on('response', response => { reread ||= response.ok() && afterConnecting.has(response.request()); });
  page.on('requestfinished', request => { out.delete(request); });
  page.on('requestfailed', request => { out.delete(request); });
  return {
    sent: () => sent,
    out: () => out.size,
    /** Call right before the page is loaded again: what `connectedAndRead` waits for starts over. */
    startOver: () => { connected = false; reread = false; out.clear(); afterConnecting.clear(); },
    /** The read the connection brings is back and no other is on its way: a read from here on has another reason. */
    connectedAndRead: () => expect.poll(() => reread && out.size === 0, { timeout: 15_000 }).toBe(true),
  };
}

const tabs = (page: Page) => page.getByRole('navigation', { name: '人員與權限的分頁' });
const cards = ['每種身分能做什麼', '身分名稱與隱藏', '部門與專案', '交接主要管理員'];

test('進階：身分權限表、身分名稱、部門與專案、交接主要管理員依序都在；窄畫面先選身分再看那一欄；寬窄都看得完整', async ({ browser }, testInfo) => {
  const alice = await signIn(browser, 'alice');
  // Alice is the only core member here (answered by route): the handover card says how to make another one.
  await alice.route('**' + memberApiPaths.members, async route => {
    const response = await route.fetch();
    const body = await response.json() as { items: { id: string; tier?: string; is_admin?: boolean }[] };
    await route.fulfill({ response, json: { ...body,
      items: body.items.map(member => member.tier === 'core' && member.is_admin !== true ? { ...member, tier: 'inner' } : member) } });
  });
  await alice.setViewportSize({ width: 1440, height: 900 });
  await alice.reload();
  await category(alice, '設定');
  await sidebar(alice).getByRole('button', { name: '人員與權限', exact: true }).click();
  await tabs(alice).getByRole('button', { name: /^進階/ }).click();
  await expect(alice).toHaveURL(/#\/people\/advanced$/);
  await expect(tabs(alice).getByRole('button', { name: /^進階/ })).toHaveAttribute('aria-current', 'page');
  await expect(alice.getByRole('button', { name: '＋ 邀請同事' })).toHaveCount(0);

  const headings = alice.locator('.people-card h2');
  await expect(headings.filter({ hasText: /^(每種身分能做什麼|身分名稱與隱藏|部門與專案|交接主要管理員)$/ })).toHaveText(cards);
  const table = alice.getByRole('table', { name: '每種身分能做什麼' });
  await expect(alice.getByText('只能看，不能在這裡改')).toBeVisible();
  // Wide: every tier's column, no picker.
  await expect(alice.getByRole('combobox', { name: '看哪種身分' })).toBeHidden();
  for (const tier of [defaultTierLabels.core, defaultTierLabels.inner, defaultTierLabels.outer]) await expect(table.getByRole('columnheader', { name: tier, exact: true })).toBeVisible();
  await expect(alice.getByRole('form', { name: '身分名稱與隱藏' })).toBeVisible();
  const handover = alice.getByRole('region', { name: '交接主要管理員' });
  await expect(handover).toContainText(`目前沒有其他${defaultTierLabels.core}可以接手。先到「人員」把要接手的人改成${defaultTierLabels.core}。`);
  await picture(alice, testInfo, 'people-advanced');

  // Narrow: pick a tier, then only its column; 外圈 first.
  await phone(alice);
  const pick = alice.getByRole('combobox', { name: '看哪種身分' });
  await expect(pick).toBeVisible();
  await expect(pick).toHaveValue('outer');
  await expect(table.getByRole('columnheader', { name: defaultTierLabels.outer, exact: true })).toBeVisible();
  // The picked column stays inside its card (a row heading that never wraps pushed it out).
  const card = alice.locator('section.people-card').filter({ has: table });
  const inside = async (tier: string) => {
    const column = await table.getByRole('columnheader', { name: tier, exact: true }).boundingBox();
    const edge = await card.boundingBox();
    if (!column || !edge) throw new Error('the table or its card is not laid out');
    expect(column.x + column.width, tier + ' goes past the card').toBeLessThanOrEqual(edge.x + edge.width);
  };
  await inside(defaultTierLabels.outer);
  await expect(table.getByRole('columnheader', { name: defaultTierLabels.inner, exact: true })).toBeHidden();
  await expect(table.getByRole('columnheader', { name: defaultTierLabels.core, exact: true })).toBeHidden();
  await pick.selectOption({ label: defaultTierLabels.core });
  await expect(table.getByRole('columnheader', { name: defaultTierLabels.core, exact: true })).toBeVisible();
  await inside(defaultTierLabels.core);
  await expect(table.getByRole('columnheader', { name: defaultTierLabels.outer, exact: true })).toBeHidden();
  await expect(table.getByRole('row', { name: /^調整別人的身分/ }).locator('td:visible')).toHaveText(['✓']);
  await picture(alice, testInfo, 'people-advanced-phone');

  // The way to departments and projects, and from the handover card to 人員.
  await alice.getByRole('button', { name: '打開部門與專案' }).click();
  await expect(alice).toHaveURL(/#\/org-units$/);
  await expect(alice.getByRole('heading', { name: '部門與專案', level: 1 })).toBeVisible();
  await alice.goBack();
  await expect(alice).toHaveURL(/#\/people\/advanced$/);
  await handover.getByRole('button', { name: '「人員」' }).click();
  await expect(alice).toHaveURL(/#\/people$/);
  await expect(tabs(alice).getByRole('button', { name: '人員', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('人員與權限：讀變更或讀人員被拒時、回到視窗時，都重讀我的權限；權限沒了就整頁說沒有權限', async ({ browser }) => {
  const context = await browser.newContext();
  contexts.push(context);
  const alice = await context.newPage();
  const myReads = permissionReads(alice);
  await alice.goto('/?as=alice');
  await signInHere(alice);
  const open = async () => {
    await category(alice, '設定');
    await sidebar(alice).getByRole('button', { name: '人員與權限', exact: true }).click();
    await expect(tabs(alice)).toBeVisible();
  };
  // The reads of the member list that have gone out and are not back yet.
  // Kept as requests, not a count: one sent before these listeners can still come back after them.
  const membersReading = new Set<Request>();
  const membersRead = (request: Request) => request.method() === 'GET' && new URL(request.url()).pathname === memberApiPaths.members;
  alice.on('request', request => { if (membersRead(request)) membersReading.add(request); });
  alice.on('requestfinished', request => { membersReading.delete(request); });
  alice.on('requestfailed', request => { membersReading.delete(request); });
  // From the first refused read on, my permissions no longer include managing tiers (answered by route).
  let refused = false;
  await alice.route('**/api/me', async route => {
    const response = await route.fetch();
    const body = await response.json() as { permissions: Record<string, unknown> };
    await route.fulfill({ response, json: refused ? { ...body, permissions: { ...body.permissions, manage_tiers: false } } : body });
  });
  const lost = async () => {
    await expect(tabs(alice)).toHaveCount(0);
    await expect(alice.getByRole('alert').filter({ hasText: '找不到這個頁面，或你沒有權限。' })).toBeVisible();
  };
  const forbidden = { status: 403, json: { error: { code: 'FORBIDDEN', message: 'x', retryable: false } } };

  // The changes are read for the whole page: refused, my permissions are read again (not by the connection's own read).
  await myReads.connectedAndRead();
  await alice.route('**' + tierChangeApiPaths.list, route => { refused = true; return route.fulfill(forbidden); });
  await open();
  await lost();

  await alice.unroute('**' + tierChangeApiPaths.list);
  refused = false;
  myReads.startOver();
  await alice.reload();
  await expect(tabs(alice)).toBeVisible();
  await tabs(alice).getByRole('button', { name: /^進階/ }).click();
  await expect(alice.getByRole('region', { name: '交接主要管理員' })).toBeVisible();

  // Coming back to the window on 進階 reads my permissions again. It rereads at most once a second, so the window
  // comes back until it has. The connection's own read is back first, so it is not the one counted.
  await myReads.connectedAndRead();
  const before = myReads.sent();
  await expect.poll(async () => {
    await alice.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    return myReads.sent();
  }).toBeGreaterThan(before);

  // 進階 reading the people, refused: my permissions are read again.
  await tabs(alice).getByRole('button', { name: '人員', exact: true }).click();
  await expect(tabs(alice).getByRole('button', { name: '人員', exact: true })).toHaveAttribute('aria-current', 'page');
  // Only 進階's own read is refused: the reads already on their way are back first.
  await pageSettled(alice);
  await expect.poll(() => membersReading.size + myReads.out()).toBe(0);
  await alice.route('**' + memberApiPaths.members, route => { refused = true; return route.fulfill(forbidden); });
  await tabs(alice).getByRole('button', { name: /^進階/ }).click();
  await lost();
});
