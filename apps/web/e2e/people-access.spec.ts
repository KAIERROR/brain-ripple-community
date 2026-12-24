import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { defaultTierLabels, invitationCreated, memberApiPaths, memberTierList, workspaceApiPaths } from '@brain-ripple/contracts/members';
import type { LateChanges } from '@brain-ripple/contracts/members';
import { orgUnitRoutes, orgUnitCreate } from '@brain-ripple/contracts/org-units';

import { answered, category, rail, sidebar, signInHere } from './nav.ts';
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
  await signInHere(page);
  return page;
}

const suffix = () => Math.random().toString(36).slice(2, 10);

async function invite(alice: Page, id: string, guestOf?: string) {
  const response = await alice.request.post(memberApiPaths.invitations, { data: { email: `invitee-${id}@example.test`,
    ...(guestOf ? { tier: 'guest', channel_ids: [guestOf] } : { tier: 'outer' }) } });
  expect(response.status()).toBe(201);
  return invitationCreated.parse(await response.json());
}

/** A fresh member in 外圈, or a guest of one channel, so the fixture people keep their tiers for the other tests. */
async function join(browser: Browser, alice: Page, guestOf?: string) {
  const id = suffix();
  const { invite_url } = await invite(alice, id, guestOf);
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(new URL(invite_url).pathname + '?as=invitee-' + id);
  const card = page.getByRole('region', { name: '接受邀請' });
  await card.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await card.getByRole('button', { name: '接受邀請' }).click();
  await page.getByRole('button', { name: '我已了解' }).click();
  await expect(rail(page)).toBeVisible();
  return 'Invitee ' + id;
}

async function openPeople(page: Page) {
  await category(page, '設定');
  await sidebar(page).getByRole('button', { name: '人員與權限', exact: true }).click();
  await expect(page.getByRole('heading', { name: '人員與權限', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: /^公司的人 \d+$/ })).toBeVisible();
}

const search = (page: Page) => page.getByRole('searchbox', { name: '搜尋姓名或 Email' });

async function tierOf(page: Page, name: string) {
  return memberTierList.parse(await readSynced(page, memberApiPaths.members)).items.find(member => member.name === name)?.tier;
}

async function picture(page: Page, testInfo: TestInfo, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page is wider than the window')
    .toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath(name + '.png') });
}

/** Phone width, with the second column closed: it lies over the page there. */
async function phone(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

test('改身分：先說明影響，取消不會送出，確認才改；寬窄都看得完整', async ({ browser }, testInfo) => {
  const alice = await signIn(browser, 'alice');
  const name = await join(browser, alice);
  await alice.setViewportSize({ width: 1440, height: 900 });
  const sent: string[] = [];
  alice.on('request', request => { if (request.method() === 'PUT' && request.url().endsWith('/tier')) sent.push(request.url()); });
  await alice.reload();
  await openPeople(alice);
  await expect(alice.getByRole('region', { name: /^公司的人/ }).getByRole('listitem').first()).toContainText('主要管理員');
  await picture(alice, testInfo, 'people');

  await search(alice).fill(name.toUpperCase());
  await expect(alice.getByRole('region', { name: '公司的人 1', exact: true })).toContainText(name);
  await expect(alice.getByRole('region', { name: /^外部人員/ })).toHaveCount(0);
  const open = alice.getByRole('button', { name: `${name} 的身分：${defaultTierLabels.outer}` });
  const dialog = alice.getByRole('dialog', { name: `${name} 的身分` });
  await open.click();
  await expect(dialog.getByRole('button', { name: '還沒有變更' })).toBeDisabled();
  // A click, not check(), and Cancel still pressable right away: if picking alone sent the change, the dialog is busy
  // and then closes, and a later click would wait out the test instead of failing here.
  const outer = dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.guest}`) });
  await outer.click();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeEnabled();
  await expect(outer).toBeChecked();
  await expect(dialog).toContainText(`改成${defaultTierLabels.guest}後，${name} 會退出等級較高的頻道`);
  await expect(dialog).toContainText('最高只看得到「公開」資料');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(await tierOf(alice, name)).toBe('outer');
  expect(sent).toEqual([]);

  await open.click();
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  await expect(dialog).toContainText(`改成${defaultTierLabels.inner}後，${name} 最高看得到「機密」資料，不會自動加入頻道。`);
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await picture(alice, testInfo, 'people-change');
  await alice.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await phone(alice);
  await picture(alice, testInfo, 'people-phone');
  await open.click();
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  const confirm = dialog.getByRole('button', { name: `確定改成${defaultTierLabels.inner}` });
  await confirm.scrollIntoViewIfNeeded();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await picture(alice, testInfo, 'people-change-phone');
  expect(sent).toEqual([]);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(alice.getByRole('status').filter({ hasText: `已把 ${name} 改成${defaultTierLabels.inner}。` })).toBeVisible();
  await expect(alice.getByRole('button', { name: `${name} 的身分：${defaultTierLabels.inner}` })).toBeVisible();
  expect(sent).toHaveLength(1);
  expect(await tierOf(alice, name)).toBe('inner');
});

test('改身分失敗：視窗說明原因，名單還是原本的身分', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const name = await join(browser, alice);
  await alice.route('**/api/members/*/tier', route => route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message: 'no', retryable: false } } }));
  await alice.reload();
  await openPeople(alice);
  await search(alice).fill(name);
  const open = alice.getByRole('button', { name: `${name} 的身分：${defaultTierLabels.outer}` });
  await open.click();
  const dialog = alice.getByRole('dialog', { name: `${name} 的身分` });
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  await dialog.getByRole('button', { name: `確定改成${defaultTierLabels.inner}` }).click();
  await expect(dialog.getByRole('alert')).toContainText('目前狀態無法這樣變更');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(open).toBeVisible();
  await expect(alice.getByRole('alert')).toHaveCount(0);
  expect(await tierOf(alice, name)).toBe('outer');
});

test('移除成員：先說明會失去什麼，返回不會移除，確定後名單上就沒有這個人', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const name = await join(browser, alice);
  await alice.reload();
  await openPeople(alice);
  await search(alice).fill(name);
  await alice.getByRole('button', { name: `${name} 的身分：${defaultTierLabels.outer}` }).click();
  await alice.getByRole('button', { name: `移除 ${name}…` }).click();
  const question = alice.getByRole('dialog', { name: `移除 ${name}` });
  await expect(question).toContainText('他會立刻登出，失去所有頻道、Agent 和進行中工作的權限。');
  await expect(question).toContainText('他的個人知識庫會立刻鎖住，其他人都看不到，管理員也不行；44 天後永久刪除。');
  await question.getByRole('button', { name: '返回' }).click();
  expect(await tierOf(alice, name)).toBe('outer');
  await alice.getByRole('button', { name: `移除 ${name}…` }).click();
  await question.getByRole('button', { name: '確定移除' }).click();
  await expect(alice.getByText('找不到符合的人。')).toBeVisible();
  expect(await tierOf(alice, name)).toBeUndefined();
});

test('還沒加入的人：用 Email 找得到，窄畫面用篩選視窗，撤銷後就不在名單上', async ({ browser }, testInfo) => {
  const alice = await signIn(browser, 'alice');
  const id = suffix();
  await invite(alice, id);
  const email = `invitee-${id}@example.test`;
  await openPeople(alice);
  await phone(alice);
  await alice.getByRole('button', { name: '篩選', exact: true }).click();
  const filter = alice.getByRole('dialog', { name: '篩選' });
  await filter.getByRole('radio', { name: defaultTierLabels.outer, exact: true }).check();
  await picture(alice, testInfo, 'people-filter-phone');
  await filter.getByRole('button', { name: '看結果' }).click();
  await expect(alice.getByRole('button', { name: `拿掉篩選：${defaultTierLabels.outer}` })).toBeVisible();
  await search(alice).fill(email);
  const waiting = alice.getByRole('region', { name: '還沒加入 1', exact: true });
  await expect(waiting).toContainText(email);
  await expect(waiting.getByRole('button', { name: '複製連結' })).toBeVisible();
  await waiting.getByRole('button', { name: '撤銷' }).click();
  await expect(waiting).toHaveCount(0);
  await expect(alice.getByText('找不到符合的人。')).toBeVisible();
});

test('部門、Email 和外部人員可以進的頻道：部門篩選和 Email 搜尋找得到人，平常不顯示 Email；寬窄都看得完整', async ({ browser }, testInfo) => {
  test.setTimeout(90_000); // Two people join.
  const alice = await signIn(browser, 'alice');
  const tag = suffix();
  const response = await alice.request.post('/api/channels', { data: { name: '合作 ' + tag, visibility: 'public', data_level: 'public', member_ids: [] } });
  expect(response.status()).toBe(201);
  const colleague = await join(browser, alice);
  const guest = await join(browser, alice, channelRecord.parse(await response.json()).id);
  const id = memberTierList.parse(await readSynced(alice, memberApiPaths.members)).items.find(member => member.name === colleague)?.id;
  if (!id) throw new Error('the colleague did not join');
  const department = '部門 ' + tag;
  expect((await alice.request.post(orgUnitRoutes.list, { data: orgUnitCreate.parse({ kind: 'department', name: department, member_ids: [id] }) })).status())
    .toBe(201);

  await alice.setViewportSize({ width: 1440, height: 900 });
  await alice.reload();
  await openPeople(alice);
  const outside = alice.getByRole('region', { name: /^外部人員/ });
  await expect(outside).toContainText('這裡只列你看得到的頻道');
  await expect(outside.getByRole('listitem').filter({ hasText: guest })).toContainText(`可以進：# 合作 ${tag}`);
  await expect(alice.locator('.people-group:not(.waiting)').filter({ hasText: '@example.test' })).toHaveCount(0);

  await alice.getByRole('combobox', { name: '部門' }).selectOption({ label: '部門：' + department });
  const company = alice.getByRole('region', { name: /^公司的人/ });
  await expect(company.locator('[data-member]').filter({ hasText: colleague })).toContainText(department);
  await expect(outside).toHaveCount(0);
  await expect(alice.getByRole('region', { name: /^還沒加入/ })).toHaveCount(0);
  await picture(alice, testInfo, 'people-department');
  await alice.getByRole('combobox', { name: '部門' }).selectOption({ label: '部門：全部' });

  const email = guest.replace('Invitee ', 'invitee-') + '@example.test';
  await search(alice).fill(email);
  await expect(alice.getByRole('region', { name: '外部人員 1', exact: true })).toContainText(email);
  await expect(company).toHaveCount(0);

  await phone(alice);
  await search(alice).fill('');
  await alice.getByRole('button', { name: '篩選', exact: true }).click();
  const filter = alice.getByRole('dialog', { name: '篩選' });
  await filter.getByRole('radio', { name: department, exact: true }).check();
  await picture(alice, testInfo, 'people-department-phone');
  await filter.getByRole('button', { name: '看結果' }).click();
  await expect(company).toContainText(colleague);
  await alice.getByRole('button', { name: '拿掉篩選：' + department }).click();
  await expect(outside).toContainText(guest);
  await outside.scrollIntoViewIfNeeded();
  await picture(alice, testInfo, 'people-outside-phone');
});

test('權限變更太久沒生效：管理員看得到有幾筆、從什麼時候開始，生效後自己消失；不是管理員的人問不到', async ({ browser }, testInfo) => {
  const alice = await signIn(browser, 'alice');
  let late: LateChanges = { count: 3, since: new Date(Date.now() - 12 * 60_000).toISOString() };
  await alice.route('**' + workspaceApiPaths.lateChanges, route => route.fulfill({ json: late }));
  await openPeople(alice);
  const notice = alice.getByRole('status').filter({ hasText: '權限變更還沒生效' });
  await expect(notice).toContainText('有 3 筆權限變更還沒生效');
  await picture(alice, testInfo, 'late-changes-wide');
  await phone(alice);
  await expect(notice).toBeVisible();
  await picture(alice, testInfo, 'late-changes-phone');

  late = { count: 0, since: null };
  await alice.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect(notice).toHaveCount(0);

  // The server's own answers.
  expect((await alice.request.get(workspaceApiPaths.lateChanges)).status()).toBe(200);
  const erin = await signIn(browser, 'erin');
  expect((await erin.request.get(workspaceApiPaths.lateChanges)).status()).toBe(403);
});

test('權限服務沒有回應時新開人員與權限：管理員仍看得到有幾筆沒生效，不是管理員的人只看到載入中', async ({ browser }, testInfo) => {
  const late: LateChanges = { count: 3, since: new Date(Date.now() - 12 * 60_000).toISOString() };
  /** The people page opened by its address while the server cannot say what this person may do. */
  const openWhileDown = async (who: string) => {
    const page = await signIn(browser, who);
    const asked: string[] = [];
    await page.route('**' + agentApiPaths.me, route => route.fulfill({ status: 503,
      json: { error: { code: 'UNAVAILABLE', message: '服務暫時無法使用，請稍後再試。', retryable: true } } }));
    await page.route('**' + workspaceApiPaths.lateChanges, route => { asked.push(who); return route.fulfill({ json: late }); });
    const settings = answered(page, memberApiPaths.tierSettings);
    await page.goto('/#/people');
    expect((await settings).status()).toBe(200);
    const content = page.locator('.people-page');
    await expect(content.getByText('載入中…', { exact: true })).toBeVisible();
    return { page, asked, content, notice: content.getByRole('status').filter({ hasText: '權限變更還沒生效' }) };
  };

  const { page: alice, content, notice } = await openWhileDown('alice');
  await expect(notice).toContainText('有 3 筆權限變更還沒生效');
  await expect(notice).toContainText('請找負責主機的人。');
  await picture(alice, testInfo, 'late-changes-loading-wide');
  await phone(alice);
  await expect(notice).toBeVisible();
  await expect(content.getByText('載入中…', { exact: true })).toBeVisible();
  await picture(alice, testInfo, 'late-changes-loading-phone');

  const erin = await openWhileDown('erin');
  // Coming back to the page reads again whatever the page reads.
  await erin.page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect(erin.content.getByText('載入中…', { exact: true })).toBeVisible();
  await expect(erin.notice).toHaveCount(0);
  expect(erin.asked).toEqual([]);
  await picture(erin.page, testInfo, 'late-changes-loading-not-admin');

  // The service answers again: the page is whole, with the notice once.
  await alice.unroute('**' + agentApiPaths.me);
  await alice.reload();
  await expect(alice.getByRole('region', { name: /^公司的人 \d+$/ })).toBeVisible();
  await expect(alice.getByRole('status').filter({ hasText: '權限變更還沒生效' })).toHaveCount(1);
});
