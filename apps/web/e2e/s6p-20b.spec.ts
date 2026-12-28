import { expect, test } from '@playwright/test';
import { channelCreate, channelRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { defaultTierLabels, invitationCreated, memberApiPaths, memberTierList, tierChangeApiPaths, workspaceApiPaths } from '@brain-ripple/contracts/members';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { category, questionAtBothWidths, rail } from './nav.ts';
import { readSynced } from './synced-read.ts';
import { closeContexts } from './close-contexts.ts';
import { messageArrived, pageSettled, postWaiting, recordEvents } from './waits.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  recordEvents(page);
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}
const sidebar = (page: Page) => page.getByRole('navigation', { name: '工作區' });
/** The part of the settings page about leaving. For an admin the sidebar has a group with the same name; only this one says who the admin is. */
const workspaceSettings = (page: Page) => page.getByRole('region', { name: '工作區' }).filter({ hasText: '主要管理員' });
async function openPeople(page: Page) {
  await category(page, '設定');
  await sidebar(page).locator('[data-section="settings-workspace"]').getByRole('button', { name: '人員與權限', exact: true }).click();
  await expect(page.getByRole('heading', { name: '人員與權限', level: 1 })).toBeVisible();
}
const tabs = (page: Page) => page.getByRole('navigation', { name: '人員與權限的分頁' });
const search = (page: Page) => page.getByRole('searchbox', { name: '搜尋姓名或 Email' });
const row = (page: Page, id: string) => page.locator(`li[data-member="${id}"]`);
/** Answers both member lists as the server would after `change`, from what the server has now. */
async function answerMembers(page: Page, change: (member: Record<string, unknown>) => Record<string, unknown>) {
  for (const path of [memberApiPaths.members, memberApiPaths.memberDetails]) {
    await page.route('**' + path, async route => {
      const response = await route.fetch();
      const body = await response.json() as { items: Record<string, unknown>[] };
      await route.fulfill({ response, json: { ...body, items: body.items.map(change) } });
    });
  }
}
const members = async (page: Page) => memberTierList.parse(await readSynced(page, memberApiPaths.members)).items;

test('管理員：人員頁標「主要管理員」，升為核心圈先說「立即生效」，在進階把主要管理員交給另一位核心圈；交接後只看到說明', async ({ browser }, testInfo) => {
  const alice = await signIn(browser, 'alice');
  // The fixture people exist once they have signed in (this test may run alone or before the others).
  await signIn(browser, 'bob');
  await signIn(browser, 'carol');
  const real = await members(alice);
  const me = real.find(member => member.name === 'Alice');
  const bob = real.find(member => member.name === 'Bob');
  const carol = real.find(member => member.name === 'Carol');
  if (!me || !bob || !carol) throw new Error('fixture people missing');
  expect(me.is_admin).toBe(true);

  // The server is answered by route: the fixture people keep their tiers for the other tests.
  let promotedBob = false;
  let handedOver = false;
  const promoted: unknown[] = [];
  await alice.route('**/api/members/' + bob.id + '/tier', async route => {
    promoted.push(route.request().postDataJSON());
    promotedBob = true;
    await route.fulfill({ json: { ...bob, tier: 'core', is_admin: false } });
  });
  const handovers: unknown[] = [];
  await alice.route('**' + workspaceApiPaths.admin, async route => {
    handovers.push(route.request().postDataJSON());
    handedOver = true;
    await route.fulfill({ json: { admin_user_id: bob.id } });
  });
  await answerMembers(alice, member => member['id'] === bob.id
    ? { ...member, tier: promotedBob ? 'core' : member['tier'], is_admin: handedOver }
    : { ...member, is_admin: handedOver ? false : member['is_admin'] });

  await openPeople(alice);
  await search(alice).fill('Alice');
  await expect(row(alice, me.id)).toContainText('主要管理員');
  // My own row has no tier button.
  await expect(row(alice, me.id).getByRole('button')).toHaveCount(0);
  await expect(alice.getByText('建議至少')).toHaveCount(0);
  await expect(alice.getByText('冷卻')).toHaveCount(0);

  await search(alice).fill('Bob');
  await row(alice, bob.id).getByRole('button', { name: /^Bob 的身分：/ }).click();
  const dialog = alice.getByRole('dialog', { name: 'Bob 的身分' });
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.core}`) }).check();
  await expect(dialog).toContainText(`立即生效，會通知當事人和全體${defaultTierLabels.core}。`);
  expect(promoted).toEqual([]);
  await dialog.getByRole('button', { name: `確定改成${defaultTierLabels.core}` }).click();
  await expect(dialog).toHaveCount(0);
  expect(promoted).toEqual([{ tier: 'core' }]);
  await expect(row(alice, bob.id).getByRole('button', { name: `Bob 的身分：${defaultTierLabels.core}` })).toBeVisible();

  await tabs(alice).getByRole('button', { name: /^進階/ }).click();
  const handover = alice.getByRole('region', { name: '交接主要管理員' });
  await expect(handover).toContainText(`現在是你（Alice）。交接後你仍是${defaultTierLabels.core}，但不能再升降${defaultTierLabels.core}。`);
  // Only core members are offered: Bob now, Carol (outer) not.
  await expect(handover.getByRole('option', { name: 'Bob', exact: true })).toHaveCount(1);
  await expect(handover.getByRole('option', { name: 'Carol', exact: true })).toHaveCount(0);
  await handover.getByRole('combobox', { name: `接手的人（只列${defaultTierLabels.core}）` }).selectOption({ label: 'Bob' });
  await handover.getByRole('button', { name: '交給他…' }).click();
  const give = alice.getByRole('dialog', { name: '把主要管理員交給Bob？' });
  await expect(give).toContainText(`立刻生效，會通知全體${defaultTierLabels.core}。交接後你仍是${defaultTierLabels.core}，但不能再升降${defaultTierLabels.core}。`);
  // The dialog starts on 取消: Enter right away hands nothing over.
  await expect(give.getByRole('button', { name: '取消' })).toBeFocused();
  await questionAtBothWidths(alice, give, testInfo, 'people-handover');
  await give.getByRole('button', { name: '取消' }).click();
  await expect(give).toHaveCount(0);
  expect(handovers).toEqual([]);
  await handover.getByRole('button', { name: '交給他…' }).click();
  await give.getByRole('button', { name: '確定交接' }).click();
  await expect.poll(() => handovers).toEqual([{ user_id: bob.id }]);

  // Alice is core but no longer the primary admin: one sentence instead of the controls.
  await expect(handover).toContainText('主要管理員是Bob。只有Bob能交接。');
  await expect(handover.getByRole('combobox')).toHaveCount(0);
  await expect(handover.getByRole('button')).toHaveCount(0);
  await expect(alice.getByRole('status').filter({ hasText: '已把主要管理員交給 Bob。' })).toBeVisible();
  await tabs(alice).getByRole('button', { name: '人員', exact: true }).click();
  await search(alice).fill('Bob');
  await expect(row(alice, bob.id)).toContainText('主要管理員');
  await expect(row(alice, bob.id).getByRole('button')).toHaveCount(0);
  await search(alice).fill('Carol');
  await row(alice, carol.id).getByRole('button', { name: /^Carol 的身分：/ }).click();
  await expect(alice.getByRole('dialog', { name: 'Carol 的身分' }).getByRole('radio', { name: new RegExp(`^${defaultTierLabels.core}`) })).toBeDisabled();
});

test('離開工作區：成員按了就登出；管理員看到會交給誰，沒人能接手時說「要離開只能解散工作區」', async ({ browser }, testInfo) => {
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
  await expect(rail(invitee)).toBeVisible();

  // Everyone sees who the admin is; a member who is not the admin just leaves.
  await invitee.getByRole('button', { name: '設定', exact: true }).click();
  const leave = workspaceSettings(invitee);
  await expect(leave).toContainText('主要管理員：Alice');
  await leave.getByRole('button', { name: '離開工作區' }).click();
  const question = invitee.getByRole('alertdialog', { name: '確認離開工作區' });
  await expect(question).toContainText('你的個人知識庫會立刻鎖住，其他人都看不到，管理員也不行；44 天後永久刪除。');
  await expect(question).toContainText('離開後在那一頁重新整理；Brain Ripple 還在清單上的話，請自己移除。');
  await expect(question.getByRole('link', { name: 'Google 帳號的存取權頁面' })).toBeVisible();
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
  const mine = workspaceSettings(alice);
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
  await expect(mine.getByRole('note')).toContainText('要離開只能解散工作區。');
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

test('畫面過期：交接後舊管理員按了被拒（403），人員頁自動重抓，核心圈改不了；從 #/invites 進去也沒有核心圈選項', async ({ browser }) => {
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
  await answerMembers(alice, member => !handedOver ? member
    : member['id'] === bob.id ? { ...member, tier: 'core', is_admin: true } : { ...member, is_admin: false });
  await alice.route('**/api/members/' + carol.id + '/tier', route => {
    handedOver = true;
    return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: 'x', retryable: false } } });
  });
  await openPeople(alice);
  await search(alice).fill('Carol');
  await expect(row(alice, carol.id)).toBeVisible();

  const listed: string[] = [];
  alice.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === memberApiPaths.memberDetails) listed.push(request.url());
  });
  const meAfterFocus = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/me');
  await alice.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await meAfterFocus;
  await expect.poll(() => listed).toHaveLength(1);
  await pageSettled(alice);
  expect(listed).toHaveLength(1);

  const meAfter403 = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/me');
  const listAfter403 = alice.waitForResponse(response => new URL(response.url()).pathname === memberApiPaths.memberDetails);
  await row(alice, carol.id).getByRole('button', { name: /^Carol 的身分：/ }).click();
  const dialog = alice.getByRole('dialog', { name: 'Carol 的身分' });
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  await dialog.getByRole('button', { name: `確定改成${defaultTierLabels.inner}` }).click();
  await expect(dialog.getByRole('alert')).toContainText('沒有完成：你可能已經不是主要管理員');
  // The reload that follows the 403 (my permissions, the list) does not clear the explanation just shown.
  await Promise.all([meAfter403, listAfter403]);
  await pageSettled(alice);
  await expect(dialog.getByRole('alert')).toContainText('沒有完成：你可能已經不是主要管理員');
  await expect(dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.core}`) })).toBeDisabled();
  await expect(dialog).toContainText(`只有主要管理員（Bob）能調整${defaultTierLabels.core}`);
  await dialog.getByRole('button', { name: '取消' }).click();
  await search(alice).fill('Bob');
  await expect(row(alice, bob.id)).toContainText('主要管理員');
  await expect(row(alice, bob.id).getByRole('button')).toHaveCount(0);
  await tabs(alice).getByRole('button', { name: /^進階/ }).click();
  await expect(alice.getByRole('region', { name: '交接主要管理員' })).toContainText('主要管理員是Bob。只有Bob能交接。');

  const me = await readSynced(alice, '/api/me') as { permissions: Record<string, unknown> };
  await alice.route('**/api/me', route => route.fulfill({ json: { ...me,
    permissions: { ...me.permissions, invite: ['core', 'inner', 'outer', 'guest'], workspace_admin: false } } }));
  await alice.goto('/#/invites');
  await alice.reload();
  const form = alice.getByRole('form', { name: '邀請成員' });
  await expect(form.getByRole('option', { name: defaultTierLabels.inner })).toHaveCount(1);
  await expect(form.getByRole('option', { name: defaultTierLabels.core })).toHaveCount(0);
});

test('人員頁開著時，無關的即時事件（聊天訊息）不重抓人員和身分變更；剛出現的錯誤訊息也不會被洗掉（#255 第三輪）', async ({ browser }) => {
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
  /** Posts and waits till Alice's page has the message's realtime event and has handled it. */
  const post = async (body: string) => {
    const response = await postWaiting(alice, '/api/channels/' + channel.id + '/messages', { topic: '一般', body });
    expect(response.status()).toBe(201);
    await messageArrived(alice, messageRecord.parse(await response.json()).id);
  };

  const opened = [memberApiPaths.memberDetails, tierChangeApiPaths.list].map(path =>
    alice.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'GET'));
  await openPeople(alice);
  await search(alice).fill('Carol');
  await expect(row(alice, carol.id).getByRole('button', { name: /^Carol 的身分：/ })).toBeVisible();
  // The page's own first reads are back.
  await Promise.all(opened);
  await pageSettled(alice);
  const reads: string[] = [];
  alice.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && (path === memberApiPaths.memberDetails || path === tierChangeApiPaths.list)) reads.push(path);
  });
  for (let index = 0; index < 6; index += 1) await post('成員頁無關訊息 ' + String(index));
  expect(reads).toEqual([]);

  // A change that failed (500, not a 403): the alert stays when the next unrelated event arrives.
  await alice.route('**/api/members/' + carol.id + '/tier', route => route.fulfill({ status: 500,
    json: { error: { code: 'INTERNAL', message: 'x', retryable: true } } }));
  await row(alice, carol.id).getByRole('button', { name: /^Carol 的身分：/ }).click();
  const dialog = alice.getByRole('dialog', { name: 'Carol 的身分' });
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  const reread = alice.waitForResponse(response => new URL(response.url()).pathname === memberApiPaths.memberDetails);
  await dialog.getByRole('button', { name: `確定改成${defaultTierLabels.inner}` }).click();
  const alert = dialog.getByRole('alert');
  await expect(alert).toBeVisible();
  const shown = await alert.innerText();
  // The failed change rereads the list once, right away; the unrelated message after it reads nothing.
  await reread;
  await pageSettled(alice);
  reads.length = 0;
  await post('錯誤之後的無關訊息');
  await expect(dialog.getByRole('alert')).toHaveText(shown);
  expect(reads).toEqual([]);

  // Opening 邀請 without a reload rereads my permissions (someone may have changed my tier meanwhile).
  const meOnInvites = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/me');
  await alice.evaluate(() => { location.hash = '#/invites'; });
  await meOnInvites;
  await expect(alice.getByRole('form', { name: '邀請成員' })).toBeVisible();
});
