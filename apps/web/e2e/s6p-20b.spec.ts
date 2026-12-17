import { expect, test } from '@playwright/test';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { defaultTierLabels, invitationCreated, memberApiPaths, memberTierList, tierChangeApiPaths, workspaceApiPaths } from '@brain-ripple/contracts/members';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { category, questionAtBothWidths } from './nav.ts';
import { readSynced } from './synced-read.ts';


const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}
const sidebar = (page: Page) => page.getByRole('navigation', { name: '工作區' });
async function openMembers(page: Page) {
  await category(page, '設定');
  await sidebar(page).locator('[data-section="settings-workspace"]').getByRole('button', { name: '成員', exact: true }).click();
}
const table = (page: Page) => page.getByRole('table', { name: '成員與職等' });
const row = (page: Page, name: string) => table(page).getByRole('row').filter({ has: page.getByRole('rowheader', { name: new RegExp('^' + name) }) });
const members = async (page: Page) => memberTierList.parse(await readSynced(page, memberApiPaths.members)).items;

test('管理員：成員頁標「管理員」，升降核心圈先確認「立即生效」，可以把管理員交給另一位核心圈；交出後只看到說明', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  // The fixture people exist once they have signed in (this test may run alone or before the others).
  await signIn(browser, 'bob');
  await signIn(browser, 'carol');
  const real = await members(alice);
  const me = real.find(member => member.name === 'Alice');
  const bob = real.find(member => member.name === 'Bob');
  if (!me || !bob) throw new Error('fixture people missing');
  expect(me.is_admin).toBe(true);

  let handedOver = false;
  const promoted: unknown[] = [];
  await alice.route('**/api/members/' + bob.id + '/tier', async route => {
    promoted.push(route.request().postDataJSON());
    await route.fulfill({ json: { ...bob, tier: 'core', is_admin: false } });
  });
  const handovers: unknown[] = [];
  await alice.route('**' + workspaceApiPaths.admin, async route => {
    handovers.push(route.request().postDataJSON());
    handedOver = true;
    await route.fulfill({ json: { admin_user_id: bob.id } });
  });
  await alice.route('**' + memberApiPaths.members, async route => {
    if (!handedOver) { await route.continue(); return; }
    const items = (await members(alice)).map(member => member.id === bob.id ? { ...member, tier: 'core', is_admin: true }
      : { ...member, is_admin: false });
    await route.fulfill({ json: { items } });
  });

  await openMembers(alice);
  await expect(row(alice, 'Alice')).toContainText('主要管理員');
  await expect(alice.getByRole('group', { name: '管理員' })).toHaveCount(0);
  await expect(alice.getByText('建議至少')).toHaveCount(0);
  await expect(alice.getByText('冷卻')).toHaveCount(0);
  await expect(alice.getByRole('note').filter({ hasText: '只有主要管理員能調整' })).toHaveCount(0);
  // The admin's own row has neither a tier picker nor 移除.
  await expect(row(alice, 'Alice').getByRole('combobox')).toHaveCount(0);
  await expect(row(alice, 'Alice').getByRole('button', { name: '移除' })).toHaveCount(0);

  await row(alice, 'Bob').getByRole('combobox', { name: 'Bob 的職等' }).selectOption({ label: defaultTierLabels.core });
  const ask = alice.getByRole('alertdialog', { name: `確認升為${defaultTierLabels.core}` });
  await expect(ask).toContainText(`把 Bob 升為${defaultTierLabels.core}？立即生效，會通知當事人和全體${defaultTierLabels.core}。`);
  expect(promoted).toEqual([]);
  await ask.getByRole('button', { name: `確定升為${defaultTierLabels.core}` }).click();
  await expect(ask).toHaveCount(0);
  await expect(row(alice, 'Bob').getByRole('combobox', { name: 'Bob 的職等' })).toHaveValue('core');
  expect(promoted).toEqual([{ tier: 'core' }]);

  const handover = alice.getByRole('region', { name: '把主要管理員交給…' });
  await expect(handover.getByRole('option')).toHaveText([`選擇${defaultTierLabels.core}`, 'Bob']);
  await handover.getByRole('combobox').selectOption({ label: 'Bob' });
  await handover.getByRole('button', { name: '交給他' }).click();
  const give = alice.getByRole('alertdialog', { name: '確認交出主要管理員' });
  await expect(give).toContainText(`把主要管理員交給 Bob？立刻生效，會通知全體${defaultTierLabels.core}。`);
  await give.getByRole('button', { name: '確定交出' }).click();
  expect(handovers).toEqual([{ user_id: bob.id }]);

  // Alice is core but no longer the admin: an explanation instead of the core controls.
  await expect(row(alice, 'Bob')).toContainText('主要管理員');
  await expect(row(alice, 'Alice')).not.toContainText('主要管理員');
  await expect(alice.getByRole('note').filter({ hasText: `只有主要管理員能調整${defaultTierLabels.core}` })).toBeVisible();
  await expect(row(alice, 'Bob').getByRole('combobox')).toHaveCount(0);
  await expect(row(alice, 'Bob').getByRole('button', { name: '移除' })).toHaveCount(0);
  await expect(row(alice, 'Carol').getByRole('combobox', { name: 'Carol 的職等' }).getByRole('option', { name: defaultTierLabels.core })).toHaveCount(0);
  await expect(handover).toHaveCount(0);
  await expect(alice.getByRole('form', { name: '邀請成員' }).getByRole('option', { name: defaultTierLabels.core })).toHaveCount(0);
});

test('離開工作區：成員按了就登出；管理員看到會交給誰，沒人能接手時說「要離開只能解散工作空間」', async ({ browser }, testInfo) => {
  const alice = await signIn(browser, 'alice');
  // Bob signs in so there is an inner member to take over (fixture people exist once they have signed in).
  await signIn(browser, 'bob');
  const id = Math.random().toString(36).slice(2, 10);
  const invitation = invitationCreated.parse(await (await alice.request.post(memberApiPaths.invitations, {
    data: { email: `invitee-${id}@example.test`, tier: 'outer' },
  })).json());
  const context = await browser.newContext();
  contexts.push(context);
  const invitee = await context.newPage();
  await invitee.goto(new URL(invitation.invite_url).pathname + '?as=invitee-' + id);
  await invitee.getByRole('region', { name: '接受邀請' }).getByRole('button', { name: '用 Google 帳號登入' }).click();
  await invitee.getByRole('button', { name: '接受邀請' }).click();
  await invitee.getByRole('button', { name: '我已了解' }).click();
  await expect(invitee.getByText('Bell Tech', { exact: true })).toBeVisible();

  // Everyone sees who the admin is; a member who is not the admin just leaves.
  await invitee.getByRole('button', { name: '設定', exact: true }).click();
  const leave = invitee.getByRole('region', { name: '工作區' });
  await expect(leave).toContainText('主要管理員：Alice');
  await leave.getByRole('button', { name: '離開工作區' }).click();
  const question = invitee.getByRole('alertdialog', { name: '確認離開工作區' });
  await expect(question).toContainText('你的個人知識庫會立刻鎖住，其他人都看不到，管理員也不行；44 天後永久刪除。');
  await questionAtBothWidths(invitee, question, testInfo, 'leave-workspace');
  await question.getByRole('button', { name: '確定離開' }).click();
  await expect(invitee.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect.poll(async () => (await members(alice)).some(member => member.name === 'Invitee ' + id)).toBe(false);

  // The admin is told who takes over — the server's choice (admin_successor, 049 br_admin_successor): no other core
  // member, so the inner member who has been inner longest. Which one depends on who else signed in before (in a full
  // run the desktop fixture user may come before Bob), so the page is checked against the server's answer.
  const real = await readSynced(alice, tierChangeApiPaths.list) as Record<string, unknown>;
  expect(real['admin_successor']).toMatchObject({ tier: 'inner' });
  const shown = real['admin_successor'] as { user_id: string; name: string };
  await alice.getByRole('button', { name: '設定', exact: true }).click();
  const mine = alice.getByRole('region', { name: '工作區' });
  await expect(mine).toContainText('主要管理員：Alice（你）');
  await expect(mine.getByRole('note')).toContainText(`離開時主要管理員將交給 ${shown.name}（${defaultTierLabels.inner}），並升為${defaultTierLabels.core}，會通知對方和全體${defaultTierLabels.core}。`);

  let successor: unknown = real['admin_successor'];
  await alice.route('**/api/tier-changes', route => route.fulfill({ json: { ...real, admin_successor: successor } }));
  const leaves: unknown[] = [];
  await alice.route('**' + workspaceApiPaths.leave, route => {
    leaves.push(route.request().postDataJSON());
    successor = { user_id: 'usr_s6p20b_carol', name: 'Carol', tier: 'outer' };
    return route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message: 'successor changed', retryable: false } } });
  });
  await mine.getByRole('button', { name: '離開工作區' }).click();
  await alice.getByRole('alertdialog', { name: '確認離開工作區' }).getByRole('button', { name: '確定離開' }).click();
  await expect(mine.getByRole('alert')).toHaveText('接手人已經變了，請再確認。');
  await expect(mine.getByRole('note')).toContainText(`離開時主要管理員將交給 Carol（${defaultTierLabels.outer}），並升為${defaultTierLabels.core}`);
  expect(leaves).toEqual([{ expected_successor_id: shown.user_id }]);

  // Nobody but guests left to take over: the button is off and says why.
  successor = null;
  await alice.reload();
  await alice.getByRole('button', { name: '設定', exact: true }).click();
  await expect(mine.getByRole('note')).toContainText('要離開只能解散工作空間。');
  await expect(mine.getByRole('button', { name: '離開工作區' })).toBeDisabled();

  await alice.route('**' + memberApiPaths.members, route => route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'x', retryable: true } } }));
  await alice.reload();
  await alice.getByRole('button', { name: '設定', exact: true }).click();
  await expect(mine).toContainText('主要管理員：無法載入');
  await expect(mine.getByRole('alert')).toContainText('目前無法載入成員和接手人');
  await expect(mine.getByRole('note')).toHaveCount(0);
  await expect(mine.getByRole('button', { name: '離開工作區' })).toBeDisabled();
  expect(leaves).toHaveLength(1);
});

test('畫面過期：交接後舊管理員按了被拒（403），成員頁自動重抓，只剩說明；從 #/invites 進去也沒有核心圈選項', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  // The fixture people exist once they have signed in (this test may run alone or before the others).
  await signIn(browser, 'bob');
  await signIn(browser, 'carol');
  const real = await members(alice);
  const bob = real.find(member => member.name === 'Bob');
  const carol = real.find(member => member.name === 'Carol');
  if (!bob || !carol) throw new Error('fixture people missing');
  // Someone handed the admin to Bob in another tab (answered by route): the server refuses, the page refetches.
  let handedOver = false;
  await alice.route('**' + memberApiPaths.members, async route => {
    if (!handedOver) { await route.continue(); return; }
    await route.fulfill({ json: { items: real.map(member => member.id === bob.id ? { ...member, tier: 'core', is_admin: true }
      : { ...member, is_admin: false }) } });
  });
  await alice.route('**/api/members/' + carol.id + '/tier', route => {
    handedOver = true;
    return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: 'x', retryable: false } } });
  });
  await openMembers(alice);
  await expect(row(alice, 'Carol')).toBeVisible();

  const listed: string[] = [];
  alice.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === memberApiPaths.members) listed.push(request.url());
  });
  const meAfterFocus = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/me');
  await alice.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await meAfterFocus;
  await alice.waitForTimeout(1000);
  expect(listed).toHaveLength(1);

  const meAfter403 = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/me');
  await row(alice, 'Carol').getByRole('combobox', { name: 'Carol 的職等' }).selectOption({ label: defaultTierLabels.inner });
  await expect(alice.getByRole('alert').first()).toContainText('沒有完成：你可能已經不是主要管理員');
  // The reload that follows the 403 (my permissions, the list) does not clear the explanation just shown.
  await meAfter403;
  await alice.waitForTimeout(1000);
  await expect(alice.getByRole('alert').first()).toContainText('沒有完成：你可能已經不是主要管理員');
  await expect(alice.getByRole('note').filter({ hasText: `只有主要管理員能調整${defaultTierLabels.core}` })).toBeVisible();
  await expect(row(alice, 'Bob')).toContainText('主要管理員');
  await expect(row(alice, 'Bob').getByRole('combobox')).toHaveCount(0);
  await expect(row(alice, 'Carol').getByRole('combobox', { name: 'Carol 的職等' }).getByRole('option', { name: defaultTierLabels.core })).toHaveCount(0);
  await expect(alice.getByText(`只有主要管理員能調整${defaultTierLabels.core}`)).toHaveCount(1);

  const me = await readSynced(alice, '/api/me') as { permissions: Record<string, unknown> };
  await alice.route('**/api/me', route => route.fulfill({ json: { ...me,
    permissions: { ...me.permissions, invite: ['core', 'inner', 'outer', 'guest'], workspace_admin: false } } }));
  await alice.goto('/#/invites');
  await alice.reload();
  const form = alice.getByRole('form', { name: '邀請成員' });
  await expect(form.getByRole('option', { name: defaultTierLabels.inner })).toHaveCount(1);
  await expect(form.getByRole('option', { name: defaultTierLabels.core })).toHaveCount(0);
});

async function postWaiting(page: Page, path: string, data: unknown) {
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post(path, { data });
    if (response.status() !== 429 || waited >= 70_000) return response;
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

test('成員頁開著時，無關的即時事件（聊天訊息）不重抓成員和職等紀錄；剛出現的錯誤訊息也不會被洗掉（#255 第三輪）', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await signIn(browser, 'bob');
  await signIn(browser, 'carol');
  const carol = (await members(alice)).find(member => member.name === 'Carol');
  if (!carol) throw new Error('fixture people missing');
  // Alice's own private channel: its messages reach her page as realtime events, no one else's.
  const created = await postWaiting(alice, '/api/channels', channelCreate.parse({
    name: '成員頁 ' + crypto.randomUUID().slice(0, 8), visibility: 'private', member_ids: [],
  }));
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  const post = async (body: string) => {
    expect((await postWaiting(alice, '/api/channels/' + channel.id + '/messages', { topic: '一般', body })).status()).toBe(201);
  };

  await openMembers(alice);
  await expect(row(alice, 'Carol').getByRole('combobox')).toBeVisible();
  const reads: string[] = [];
  alice.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && (path === memberApiPaths.members || path === tierChangeApiPaths.list)) reads.push(path);
  });
  await alice.waitForTimeout(1000);
  reads.length = 0;
  for (let index = 0; index < 6; index += 1) {
    await post('成員頁無關訊息 ' + String(index));
    await alice.waitForTimeout(300);
  }
  await alice.waitForTimeout(1500);
  expect(reads).toEqual([]);

  // A change that failed (500, not a 403): the alert stays when the next unrelated event arrives.
  await alice.route('**/api/members/' + carol.id + '/tier', route => route.fulfill({ status: 500,
    json: { error: { code: 'INTERNAL', message: 'x', retryable: true } } }));
  await row(alice, 'Carol').getByRole('combobox', { name: 'Carol 的職等' }).selectOption({ label: defaultTierLabels.inner });
  const alert = alice.getByRole('alert').first();
  await expect(alert).toBeVisible();
  const shown = await alert.innerText();
  await post('錯誤之後的無關訊息');
  await alice.waitForTimeout(1500);
  await expect(alice.getByRole('alert').first()).toHaveText(shown);
  expect(reads).toEqual([]);

  // Opening 邀請 without a reload rereads my permissions (someone may have changed my tier meanwhile).
  const meOnInvites = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/me');
  await alice.evaluate(() => { location.hash = '#/invites'; });
  await meOnInvites;
  await expect(alice.getByRole('form', { name: '邀請成員' })).toBeVisible();
});
