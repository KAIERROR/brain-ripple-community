import { expect, test } from '@playwright/test';
import { category, messageAdd, questionAtBothWidths, rail, sidebar } from './nav.ts';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { meView } from '@brain-ripple/contracts/auth';
import { defaultTierLabels, invitationCreated, invitationList, memberApiPaths, memberTierList } from '@brain-ripple/contracts/members';
import type { Browser, BrowserContext, Page } from '@playwright/test';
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
  await expect(rail(page)).toBeVisible();
  return page;
}

/** Opens an invitation link as a fresh invitee and signs in on the invitation page. */
async function openInvite(browser: Browser, link: string, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(new URL(link).pathname + '?as=' + who);
  const card = page.getByRole('region', { name: '接受邀請' });
  await expect(card).toContainText('你受邀加入 Bell Tech 工作區');
  await card.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(card.getByRole('button', { name: '接受邀請' })).toBeVisible();
  return page;
}

const suffix = () => Math.random().toString(36).slice(2, 10);

const tabs = (page: Page) => page.getByRole('navigation', { name: '人員與權限的分頁' });
const search = (page: Page) => page.getByRole('searchbox', { name: '搜尋姓名或 Email' });

/** 設定 › 人員與權限, which opens on 「人員」. */
async function openPeople(page: Page) {
  await category(page, '設定');
  await sidebar(page).getByRole('button', { name: '人員與權限', exact: true }).click();
  await expect(page.getByRole('heading', { name: '人員與權限', level: 1 })).toBeVisible();
}

/** The invitations: 「＋ 邀請同事」 on 人員與權限. */
async function openInvites(page: Page) {
  await openPeople(page);
  await page.getByRole('button', { name: '＋ 邀請同事' }).click();
  await expect(page.getByRole('form', { name: '邀請成員' })).toBeVisible();
}

/** The 「進階」 tab; its name carries the number of changes waiting, if any. */
async function openAdvanced(page: Page) {
  await openPeople(page);
  await tabs(page).getByRole('button', { name: /^進階/ }).click();
  await expect(page.getByRole('heading', { name: '每種身分能做什麼' })).toBeVisible();
}

async function channel(page: Page, name: string, dataLevel: 'public' | 'internal' = 'internal') {
  const response = await page.request.post('/api/channels', { data: { name, visibility: 'public', data_level: dataLevel, member_ids: [] } });
  expect(response.status()).toBe(201);
  return channelRecord.parse(await response.json());
}

test('Alice 邀請更外圈的新成員並綁定頻道，對方接受後只看得到那個頻道', async ({ browser }, testInfo) => {
  const id = suffix();
  const alice = await signIn(browser, 'alice');
  const invited = await channel(alice, '受邀 ' + id, 'public');
  const other = await channel(alice, '其他 ' + id);
  await alice.reload();

  await openInvites(alice);
  const form = alice.getByRole('form', { name: '邀請成員' });
  await form.getByLabel('Email').fill(`invitee-${id}@example.test`);
  // By role: the form also has a box for each channel, and other tests' channel names can contain this word.
  await form.getByRole('combobox', { name: '身分' }).selectOption({ label: defaultTierLabels.guest });
  await expect(form.getByRole('button', { name: '建立邀請' })).toBeDisabled();
  await form.getByRole('checkbox', { name: '# 受邀 ' + id }).check();
  await form.getByRole('button', { name: '建立邀請' }).click();
  const ready = alice.getByRole('status', { name: '邀請已建立' });
  await expect(ready).toBeVisible();
  const link = await ready.getByRole('textbox', { name: '邀請連結' }).inputValue();
  expect(new URL(link).pathname).toMatch(/^\/invite\/inv_/);
  await expect(alice.getByRole('list', { name: '待接受的邀請' })).toContainText(`invitee-${id}@example.test`);

  const guest = await openInvite(browser, link, 'invitee-' + id);
  await guest.getByRole('button', { name: '接受邀請' }).click();
  await guest.getByRole('button', { name: '我已了解' }).click();
  await expect(rail(guest)).toBeVisible();
  await expect(guest).toHaveURL(/\/$|\/#/);
  await category(guest, '訊息');
  await expect(sidebar(guest).getByRole('button', { name: '# 受邀 ' + id })).toBeVisible();
  await expect(sidebar(guest).getByRole('button', { name: '# 其他 ' + id })).toHaveCount(0);
  await expect((await messageAdd(guest)).getByRole('button', { name: '瀏覽公開頻道' })).toHaveCount(0);
  await expect((await messageAdd(guest)).getByRole('button', { name: '建立頻道' })).toHaveCount(0);
  await category(guest, '設定');
  await expect(sidebar(guest).getByRole('button', { name: '人員與權限', exact: true })).toHaveCount(0);
  const me = meView.parse(await readSynced(guest, '/api/me'));
  expect(me.tier).toBe('guest');
  expect([403, 404]).toContain((await guest.request.post(`/api/channels/${other.id}/join`)).status());
  expect([403, 404]).toContain((await guest.request.get(`/api/channels/${other.id}/messages`)).status());
  expect((await guest.request.get(`/api/channels/${invited.id}/messages`)).status()).toBe(200);

  // The accepted invitation leaves the pending list; removing the member signs them out on their next request.
  await alice.reload();
  await openInvites(alice);
  await expect(alice.getByRole('list', { name: '待接受的邀請' }).or(alice.getByText('目前沒有待接受的邀請。')))
    .not.toContainText(`invitee-${id}@example.test`);
  await openPeople(alice);
  await search(alice).fill('Invitee ' + id);
  await alice.getByRole('button', { name: `Invitee ${id} 的身分：${defaultTierLabels.guest}` }).click();
  await alice.getByRole('button', { name: `移除 Invitee ${id}…` }).click();
  const question = alice.getByRole('dialog', { name: `移除 Invitee ${id}` });
  await expect(question).toContainText('他的個人知識庫會立刻鎖住，其他人都看不到，管理員也不行；44 天後永久刪除。');
  await questionAtBothWidths(alice, question, testInfo, 'remove-member');
  await question.getByRole('button', { name: '確定移除' }).click();
  await expect(alice.getByText('找不到符合的人。')).toBeVisible();
  expect((await guest.request.get('/api/me')).status()).toBe(401);
});

test('撤銷的邀請不能用，也不能用別人的帳號接受', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const [first, second] = [suffix(), suffix()];
  const create = async (who: string) => invitationCreated.parse(await (await alice.request.post(memberApiPaths.invitations, {
    data: { email: `invitee-${who}@example.test`, tier: 'outer' },
  })).json());
  const revoked = await create(first);
  const mine = await create(second);
  await openInvites(alice);
  const pending = alice.getByRole('list', { name: '待接受的邀請' });
  const item = pending.getByRole('listitem').filter({ hasText: `invitee-${first}@example.test` });
  await item.getByRole('button', { name: '撤銷' }).click();
  await expect(item).toHaveCount(0);
  await expect(pending.getByRole('listitem').filter({ hasText: `invitee-${second}@example.test` })
    .getByRole('button', { name: '複製連結' })).toBeVisible();

  // A revoked invitation no longer lets its invitee sign in.
  const gone = await browser.newContext();
  contexts.push(gone);
  const goneInvitee = await gone.newPage();
  await goneInvitee.goto(new URL(revoked.invite_url).pathname + '?as=invitee-' + first);
  await goneInvitee.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(goneInvitee.getByRole('alert')).toContainText('登入未完成。請確認帳號已獲准加入 Bell Tech。');

  // Someone else's invitation: a different invitee (with an invitation of their own) is refused.
  const third = suffix();
  await create(third);
  const wrong = await openInvite(browser, mine.invite_url, 'invitee-' + third);
  await wrong.getByRole('button', { name: '接受邀請' }).click();
  await expect(wrong.getByRole('alert')).toContainText('這份邀請不是給目前登入的帳號');
});

test('內圈只能邀外圈和更外圈；外圈看不到人員與權限，直接開舊的成員頁網址也沒有權限', async ({ browser }) => {
  const [bob, carol] = await Promise.all([signIn(browser, 'bob'), signIn(browser, 'carol')]);
  await category(bob, '設定');
  await expect(sidebar(bob).getByRole('button', { name: '人員與權限', exact: true })).toHaveCount(0);
  await sidebar(bob).getByRole('button', { name: '邀請', exact: true }).click();
  const options = await bob.getByRole('form', { name: '邀請成員' }).getByRole('combobox', { name: '身分' }).locator('option').allTextContents();
  expect(options).toEqual([defaultTierLabels.outer, defaultTierLabels.guest]);
  expect((await bob.request.post(memberApiPaths.invitations, {
    data: { email: `invitee-${suffix()}@example.test`, tier: 'inner' },
  })).status()).toBe(403);
  expect((await bob.request.post(memberApiPaths.invitations, {
    data: { email: `invitee-${suffix()}@example.test`, tier: 'guest' },
  })).status()).toBe(400);

  await category(carol, '設定');
  await expect(sidebar(carol).getByRole('button', { name: '人員與權限', exact: true })).toHaveCount(0);
  await expect(sidebar(carol).getByRole('button', { name: '邀請', exact: true })).toHaveCount(0);
  await category(carol, '訊息');
  await expect((await messageAdd(carol)).getByRole('button', { name: '瀏覽公開頻道' })).toBeVisible();
  await expect((await messageAdd(carol)).getByRole('button', { name: '建立頻道' })).toHaveCount(0);
  await carol.goto('/#/members');
  await carol.reload();
  await expect(carol).toHaveURL(/#\/people$/);
  await expect(carol.getByRole('alert')).toContainText('找不到這個頁面，或你沒有權限。');
  const me = meView.parse(await readSynced(carol, '/api/me'));
  expect((await carol.request.put(memberApiPaths.memberTier(me.user_id), { data: { tier: 'core' } })).status()).toBe(403);
  expect((await carol.request.post(memberApiPaths.invitations, {
    data: { email: `invitee-${suffix()}@example.test`, tier: 'outer' },
  })).status()).toBe(403);
  expect(invitationList.parse(await readSynced(carol, memberApiPaths.invitations)).items).toEqual([]);
});

test('人員與權限：沒登入只看到登入鈕；管理員直接開網址看得到名單；不能管人員的人選單沒有這一頁，開網址也沒有權限', async ({ browser }) => {
  const search = (page: Page) => page.getByRole('searchbox', { name: '搜尋姓名或 Email' });
  const signedOut = await browser.newContext();
  contexts.push(signedOut);
  const visitor = await signedOut.newPage();
  await visitor.goto('/?as=alice#/people');
  await expect(visitor.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect(visitor.getByRole('heading', { name: '人員與權限' })).toHaveCount(0);
  await expect(search(visitor)).toHaveCount(0);

  const alice = await signIn(browser, 'alice');
  await alice.goto('/#/people');
  await alice.reload();
  await expect(alice.getByRole('heading', { name: '人員與權限', level: 1 })).toBeVisible();
  await expect(alice.getByRole('region', { name: /^公司的人 \d+$/ })).toContainText('主要管理員');

  for (const [who, invites] of [['bob', true], ['carol', false]] as const) {
    const page = await signIn(browser, who);
    await category(page, '設定');
    // Wait until the menu shows this person's permissions before checking what is missing.
    if (invites) await expect(sidebar(page).getByRole('button', { name: '邀請', exact: true })).toBeVisible();
    await expect(sidebar(page).getByRole('button', { name: '人員與權限' })).toHaveCount(0);
    await page.goto('/#/people');
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('找不到這個頁面，或你沒有權限。');
    await expect(search(page)).toHaveCount(0);
    await expect(page.getByRole('region', { name: /^公司的人/ })).toHaveCount(0);
  }
});

test('舊的成員頁網址打開人員與權限：網址換成新的，選單沒有「成員」，人員和進階都在', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await alice.goto('/#/members');
  await alice.reload();
  await expect(alice).toHaveURL(/#\/people$/);
  await expect(alice.getByRole('heading', { name: '人員與權限', level: 1 })).toBeVisible();
  await expect(alice.getByRole('region', { name: /^公司的人 \d+$/ })).toContainText('主要管理員');
  await expect(tabs(alice).getByRole('button', { name: '人員', exact: true })).toHaveAttribute('aria-current', 'page');
  await category(alice, '設定');
  await expect(sidebar(alice).getByRole('button', { name: '成員', exact: true })).toHaveCount(0);
  await expect(sidebar(alice).getByRole('button', { name: '邀請', exact: true })).toHaveCount(0);
  await sidebar(alice).getByRole('button', { name: '人員與權限', exact: true }).click();
  await tabs(alice).getByRole('button', { name: /^進階/ }).click();
  await expect(alice).toHaveURL(/#\/people\/advanced$/);
  await alice.reload();
  await expect(alice.getByRole('heading', { name: '每種身分能做什麼' })).toBeVisible();
  await expect(tabs(alice).getByRole('button', { name: /^進階/ })).toHaveAttribute('aria-current', 'page');
});

test('身分名稱：改名後畫面一律顯示新名稱；核心圈和還有成員的身分不能隱藏', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await openAdvanced(alice);
  const form = alice.getByRole('form', { name: '身分名稱與隱藏' });
  await expect(form.getByRole('checkbox', { name: new RegExp(`^隱藏（${defaultTierLabels.core}不能隱藏）`) })).toBeDisabled();
  await expect(form.getByRole('checkbox', { name: /^隱藏（還有成員，不能隱藏）/ }).first()).toBeDisabled();
  const name = '夥伴 ' + suffix().slice(0, 4);
  await form.getByLabel(`${defaultTierLabels.outer}的名稱`, { exact: true }).fill(name);
  await form.getByRole('button', { name: '儲存' }).click();
  await expect(form.getByRole('status')).toHaveText('已儲存');
  try {
    await expect(alice.getByRole('table', { name: '每種身分能做什麼' }).getByRole('columnheader', { name })).toBeVisible();
    await tabs(alice).getByRole('button', { name: '人員', exact: true }).click();
    await search(alice).fill('Carol');
    await expect(alice.getByRole('button', { name: `Carol 的身分：${name}` })).toBeVisible();
    await alice.getByRole('button', { name: '＋ 邀請同事' }).click();
    await expect(alice.getByRole('form', { name: '邀請成員' }).getByRole('combobox', { name: '身分' }).locator('option', { hasText: name })).toHaveCount(1);
  } finally {
    await openAdvanced(alice);
    await form.getByLabel(`${defaultTierLabels.outer}的名稱`, { exact: true }).fill(defaultTierLabels.outer);
    await form.getByRole('button', { name: '儲存' }).click();
    await expect(form.getByRole('status')).toHaveText('已儲存');
  }
});

test('改職等遇到 503 一次：1 秒後自動再送一次就成功，不顯示錯誤', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const id = suffix();
  // A fresh member, so the fixture people keep their tiers for the other tests.
  const invitation = invitationCreated.parse(await (await alice.request.post(memberApiPaths.invitations, {
    data: { email: `invitee-${id}@example.test`, tier: 'outer' },
  })).json());
  const invitee = await openInvite(browser, invitation.invite_url, 'invitee-' + id);
  await invitee.getByRole('button', { name: '接受邀請' }).click();
  await invitee.getByRole('button', { name: '我已了解' }).click();
  await expect(rail(invitee)).toBeVisible();

  const sent: number[] = [];
  await alice.route('**/api/members/*/tier', async route => {
    sent.push(Date.now());
    if (sent.length === 1) {
      await route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: '服務暫時無法使用，請稍後再試。', retryable: true } } });
    } else {
      await route.continue();
    }
  });
  await alice.reload();
  await openPeople(alice);
  await search(alice).fill(`Invitee ${id}`);
  await alice.getByRole('button', { name: `Invitee ${id} 的身分：${defaultTierLabels.outer}` }).click();
  const dialog = alice.getByRole('dialog', { name: `Invitee ${id} 的身分` });
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  await dialog.getByRole('button', { name: `確定改成${defaultTierLabels.inner}` }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect((sent[1] ?? 0) - (sent[0] ?? 0)).toBeGreaterThanOrEqual(900);
  await expect(dialog).toHaveCount(0);
  await expect(alice.getByRole('button', { name: `Invitee ${id} 的身分：${defaultTierLabels.inner}` })).toBeVisible();
  await expect(alice.getByText('系統忙碌')).toHaveCount(0);
  const members = memberTierList.parse(await readSynced(alice, memberApiPaths.members)).items;
  expect(members.find(member => member.name === `Invitee ${id}`)?.tier).toBe('inner');
});

test('三位核心圈有一位升上來未滿 7 天：公司 Agent 的申請沒有合格的確認人，進階說會在 7 天後失效', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const members = memberTierList.parse(await readSynced(alice, memberApiPaths.members)).items;
  const me = members.find(member => member.name === 'Alice');
  const bob = members.find(member => member.name === 'Bob');
  if (!me || !bob) throw new Error('fixture people missing');
  // The fixture has one core member; the lists are answered as the server would with three (the count itself is
  // the server's, covered by apps/api/test/tier-changes.integration.ts).
  const young = { ...bob, id: 'usr_s6p18young', name: 'Erin', tier: 'core' as const };
  await alice.route('**/api/members', route => route.fulfill({ json: { items: [
    ...members.map(member => member.id === bob.id ? { ...member, tier: 'core' } : member), young,
  ] } }));
  const created = new Date().toISOString();
  const pending = {
    id: 'tch_s6p18', kind: 'promote', subject: 'agent', target_id: 'agt_s6p18', target_name: '研究員', from_tier: 'outer', to_tier: 'inner',
    requested_by: me.id, requested_by_name: 'Alice', status: 'pending_confirmation', created_at: created,
    expires_at: new Date(Date.parse(created) + 7 * 86_400_000).toISOString(),
  };
  let eligible = 0;
  await alice.route('**/api/tier-changes', route => route.fulfill({ json: { items: [{ ...pending, eligible_confirmers: eligible }] } }));
  await openPeople(alice);
  // The number of changes waiting is on 「進階」 from every tab.
  await expect(tabs(alice).getByRole('button', { name: '進階 1', exact: true })).toBeVisible();
  await tabs(alice).getByRole('button', { name: '進階 1', exact: true }).click();
  const item = alice.getByRole('list', { name: '待確認的公司 Agent 變更' }).getByRole('listitem');
  await expect(item).toContainText(`Alice 提議將公司 Agent「研究員」從 ${defaultTierLabels.outer} 升為 ${defaultTierLabels.inner}`);
  await expect(item.getByRole('note')).toHaveText('目前沒有合格的確認人，這個申請會在 7 天後失效');

  // Once a core member could confirm it, the note is gone.
  eligible = 1;
  await alice.reload();
  await openAdvanced(alice);
  await expect(item).toContainText(`Alice 提議將公司 Agent「研究員」從 ${defaultTierLabels.outer} 升為 ${defaultTierLabels.inner}`);
  await expect(item.getByRole('note')).toHaveCount(0);
});
