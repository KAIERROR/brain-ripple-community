import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { memberRequestApiPaths, memberRequestDetail, memberRequestOwn } from '@brain-ripple/contracts/member-requests';
import { defaultTierLabels, invitationCreated, memberApiPaths, memberTierList } from '@brain-ripple/contracts/members';

import { column, home, homeNumber, phone, picture, signIn, signOutAll } from './home-company-fixtures.ts';
import { readSynced } from './synced-read.ts';

// Requests to change a tier on the home page: Alice (core, the workspace's admin) discusses and decides, a person who just
// joined asks for themselves. Each test asks as a person of its own, so the fixture people keep their tiers.

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await signOutAll();
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function join(browser: Browser, alice: Page) {
  const id = 'invitee-' + Math.random().toString(36).slice(2, 10);
  const email = id + '@example.test';
  const made = await alice.request.post(memberApiPaths.invitations, { data: { email, tier: 'outer' } });
  expect(made.status()).toBe(201);
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(new URL(invitationCreated.parse(await made.json()).invite_url).pathname + '?as=' + id);
  const card = page.getByRole('region', { name: '接受邀請' });
  await card.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await card.getByRole('button', { name: '接受邀請' }).click();
  await page.getByRole('button', { name: '我已了解' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  const me = meView.parse(await readSynced(page, '/api/me'));
  return { page, email, id: me.user_id, name: 'Invitee ' + id.slice('invitee-'.length) };
}
type Person = Awaited<ReturnType<typeof join>>;

async function ask({ page, id }: Person) {
  const made = await page.request.post(memberRequestApiPaths.list, { data: { subject_id: id, to_tier: 'inner' } });
  expect(made.status()).toBe(201);
  return memberRequestOwn.parse(await made.json()).id;
}

/** Something happens after Alice pressed and before the server hears of it, so no read in between can show it to her. */
async function meanwhile(alice: Page, happens: () => Promise<void>) {
  let times = 0;
  await alice.route('**/api/member-requests/*/apply', async route => {
    times += 1;
    await happens();
    await route.continue();
  }, { times: 1 });
  return () => times;
}

const tierOf = async (page: Page, id: string) =>
  memberTierList.parse(await readSynced(page, memberApiPaths.members)).items.find(member => member.id === id)?.tier;
const title = (person: Person) => `${person.name}想改成${defaultTierLabels.inner}`;
const cardOf = (alice: Page, person: Person) => column(alice, '要你處理').getByRole('article', { name: '公司：' + title(person) });

test('管理員先討論，再只加進一個頻道：先看到會多看到什麼，確認才加；提出的人看得到討論和結果，身分沒變', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await alice.setViewportSize({ width: 1440, height: 1000 });
  const person = await join(browser, alice);
  const room = channelCreate.parse({ name: '官網改版 ' + person.name.slice(-4), visibility: 'private', member_ids: [] });
  const made = await alice.request.post('/api/channels', { data: room });
  expect(made.status()).toBe(201);
  const channel = channelRecord.parse(await made.json());
  expect((await alice.request.post(`/api/channels/${channel.id}/messages`, { data: { topic: '首頁', body: '新首頁的草稿' } })).status()).toBe(201);
  await home(alice);
  await expect(cardOf(alice, person)).toHaveCount(0);
  await ask(person);

  await alice.reload();
  const card = cardOf(alice, person);
  await expect(card).toContainText('自己提出・改完後最高看得到「機密」資料');
  await card.scrollIntoViewIfNeeded();
  await picture(alice, 'member-request-card-wide');
  const withCard = await homeNumber(alice);
  expect(withCard).toBeGreaterThanOrEqual(1);

  const sent: string[] = [];
  alice.on('request', request => { if (request.method() === 'POST' && request.url().includes('/api/member-requests/')) sent.push(new URL(request.url()).pathname.split('/').at(-1) ?? ''); });
  await card.getByRole('button', { name: '先討論' }).click();
  const dialog = alice.getByRole('dialog', { name: title(person) });
  const box = dialog.getByRole('textbox', { name: '留言' });
  await expect(box).toBeFocused();
  await expect(dialog).toContainText('還沒有人留言。');
  await expect(dialog).toContainText(person.email);
  await expect(dialog).toContainText(`只有${defaultTierLabels.core}和提出的人看得到這段討論`);
  await expect(dialog).toContainText('提出的人也看得到');
  await box.fill('先加進官網頻道可以嗎？');
  await dialog.getByRole('button', { name: '送出留言' }).click();
  await expect(dialog.getByRole('list', { name: '討論' })).toContainText('先加進官網頻道可以嗎？');
  await expect(box).toHaveValue('');
  await expect(box).toBeFocused();

  // The person who asked: the same discussion, no choices, and nobody's email.
  await person.page.setViewportSize({ width: 1440, height: 1000 });
  await home(person.page);
  const own = column(person.page, '等待中').getByRole('article', { name: '你的申請：' + title(person) });
  await expect(own).toContainText('處理中');
  await own.getByRole('button', { name: '看討論' }).click();
  const theirs = person.page.getByRole('dialog', { name: title(person) });
  await expect(theirs).toContainText('先加進官網頻道可以嗎？');
  await expect(theirs.getByRole('radio')).toHaveCount(0);
  await expect(theirs).not.toContainText('@');
  await theirs.getByRole('textbox', { name: '留言' }).fill('可以，我只需要看官網的討論。');
  await theirs.getByRole('button', { name: '送出留言' }).click();
  await expect(theirs.getByRole('list', { name: '討論' })).toContainText('可以，我只需要看官網的討論。');
  await picture(person.page, 'member-request-own-wide');
  await theirs.getByRole('button', { name: '關閉' }).click();

  // Coming back to the window reads the discussion again; it is noticed at most once a second.
  await expect(async () => {
    await alice.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await expect(dialog).toContainText('可以，我只需要看官網的討論。', { timeout: 1500 });
  }).toPass({ timeout: 10_000 });
  await expect(dialog.getByRole('radio')).toHaveCount(3);
  await expect(dialog.getByRole('button', { name: '先選一個', exact: true })).toBeDisabled();
  await dialog.getByRole('radio', { name: /^只加進一個頻道/ }).check();
  await expect(dialog.getByRole('button', { name: '先選一個頻道' })).toBeDisabled();
  await dialog.getByRole('combobox', { name: '加進哪個頻道' }).selectOption(channel.id);
  await expect(dialog).toContainText(`加進後，${person.name}會看到 # ${room.name}（私人頻道，「內部」等級）的：`);
  await expect(dialog).toContainText('到現在為止的訊息');
  await expect(dialog).toContainText(`${person.name}的身分不會變。`);
  const confirm = dialog.getByRole('button', { name: `確認：只加進 # ${room.name}` });
  await confirm.scrollIntoViewIfNeeded();
  await expect(confirm).toBeEnabled();
  await picture(alice, 'member-request-dialog-wide');
  await alice.setViewportSize({ width: 390, height: 844 });
  await confirm.scrollIntoViewIfNeeded();
  await expect(confirm).toBeInViewport({ ratio: 0.99 });
  await picture(alice, 'member-request-dialog-narrow');
  // Picking and reading sent nothing but the comment.
  expect(sent).toEqual(['comments']);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(alice.getByRole('status').filter({ hasText: `${person.name}已加進 # ${room.name}，身分不變。` })).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect.poll(() => homeNumber(alice)).toBe(withCard - 1);
  expect(sent).toEqual(['comments', 'apply']);
  expect(await tierOf(alice, person.id)).toBe('outer');

  await person.page.reload();
  const ended = column(person.page, '等待中').getByText('你的申請有結果了（1）');
  await ended.click();
  await expect(column(person.page, '等待中').getByText('：已加進頻道，身分沒有變')).toBeVisible();
  await expect(own).toHaveCount(0);
  await phone(person.page, '等待中');
  await picture(person.page, 'member-request-own-narrow');
  await expect.poll(async () => (await person.page.request.get(`/api/channels/${channel.id}/messages`)).status()).toBe(200);
});

test('提出的人先撤回了：確認會被拒絕，視窗說已經結案、不再能決定，身分沒變；再提一次，確認才改身分', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const person = await join(browser, alice);
  const first = await ask(person);
  await home(alice);
  const card = cardOf(alice, person);
  const dialog = alice.getByRole('dialog', { name: title(person) });
  await card.getByRole('button', { name: '查看' }).click();
  const raise = dialog.getByRole('radio', { name: new RegExp('^改成' + defaultTierLabels.inner) });
  await raise.check();
  const confirm = dialog.getByRole('button', { name: '確認：改成' + defaultTierLabels.inner });
  await expect(confirm).toBeEnabled();
  const happened = await meanwhile(alice, async () => {
    expect((await person.page.request.post(`${memberRequestApiPaths.list}/${first}/withdraw`)).status()).toBe(200);
  });
  await confirm.click();
  await expect.poll(happened).toBe(1);
  await expect(dialog.getByRole('alert')).toContainText('這筆申請已經結案。');
  await expect(dialog).toContainText('這筆申請已經結案：提出的人已經撤回。');
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /^(確認|先選|之後)/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: '關閉' }).click();
  await expect(card).toHaveCount(0);
  expect(await tierOf(alice, person.id)).toBe('outer');

  await ask(person);
  await alice.reload();
  await card.getByRole('button', { name: '查看' }).click();
  await raise.check();
  await expect(dialog).toContainText(`改成${defaultTierLabels.inner}後，${person.name} 最高看得到「機密」資料，不會自動加入頻道。`);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(alice.getByRole('status').filter({ hasText: `${person.name}已改成${defaultTierLabels.inner}。` })).toBeVisible();
  expect(await tierOf(alice, person.id)).toBe('inner');
});

test('頻道內容變了：確認會被拒絕，選好的要重新選、重新看一次；之後再決定只是先收起來', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const person = await join(browser, alice);
  const made = await alice.request.post('/api/channels', { data: channelCreate.parse({ name: '空頻道 ' + person.name.slice(-4), visibility: 'private', member_ids: [] }) });
  expect(made.status()).toBe(201);
  const channel = channelRecord.parse(await made.json());
  const request = await ask(person);
  await home(alice);
  const card = cardOf(alice, person);
  await card.getByRole('button', { name: '查看' }).click();
  const dialog = alice.getByRole('dialog', { name: title(person) });
  const pick = async () => {
    await dialog.getByRole('radio', { name: /^只加進一個頻道/ }).check();
    await dialog.getByRole('combobox', { name: '加進哪個頻道' }).selectOption(channel.id);
  };
  await pick();
  await expect(dialog).toContainText('現在還沒有訊息、檔案或文件。');
  const happened = await meanwhile(alice, async () => {
    expect((await alice.request.post(`/api/channels/${channel.id}/messages`, { data: { topic: '首頁', body: '剛剛才寫的' } })).status()).toBe(201);
  });
  await dialog.getByRole('button', { name: `確認：只加進 # ${channel.name}` }).click();
  await expect.poll(happened).toBe(1);
  await expect(dialog.getByRole('alert')).toContainText('已經重新讀取，請再看一次再決定。');
  await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '先選一個', exact: true })).toBeDisabled();
  await pick();
  await expect(dialog).toContainText('到現在為止的訊息');

  await dialog.getByRole('button', { name: '之後再決定' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await expect(alice.getByRole('status').filter({ hasText: '先收起來，一天後會再出現。' })).toBeVisible();
  expect(await tierOf(alice, person.id)).toBe('outer');
  // Still open for the person who asked, who takes it back here.
  await home(person.page);
  await column(person.page, '等待中').getByRole('button', { name: '看討論' }).click();
  await person.page.getByRole('dialog', { name: title(person) }).getByRole('button', { name: '撤回申請' }).click();
  await expect(person.page.getByRole('status').filter({ hasText: '已撤回' })).toBeVisible();
  const ended = await person.page.request.get(`${memberRequestApiPaths.list}/${request}`);
  expect(memberRequestDetail.parse(await ended.json()).request).toMatchObject({ view: 'requester', state: 'closed' });
});
