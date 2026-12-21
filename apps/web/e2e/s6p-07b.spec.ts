import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelRecord, messagePage, messageRecord, messageRemovalRecord } from '@brain-ripple/contracts/chat';
import type { MessageRemoval } from '@brain-ripple/contracts/chat';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { readSynced } from './synced-read.ts';
import { closeContexts } from './close-contexts.ts';
import { inTopics, rail } from './nav.ts';


const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}
const slow = { timeout: 10_000 };
const thread = (page: Page) => page.getByRole('list', { name: '訊息' });
const line = (page: Page, text: string) => thread(page).getByRole('listitem').filter({ hasText: text });
const userId = async (page: Page) => meView.parse(await readSynced(page, '/api/me')).user_id;

let shared: Promise<string> | undefined;
async function createShared(alice: Page, bob: Page) {
  const data = { name: '移除 ' + Math.random().toString(36).slice(2, 8), visibility: 'private', member_ids: [await userId(bob)] };
  for (let waited = 0; ; waited += 2000) {
    const created = await alice.request.post('/api/channels', { data });
    if (created.status() === 429 && waited < 70_000) {
      if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
      await alice.waitForTimeout(2000);
      continue;
    }
    expect(created.status()).toBe(201);
    return channelRecord.parse(await created.json()).id;
  }
}
async function room(alice: Page, bob: Page) {
  shared ??= createShared(alice, bob).catch((problem: unknown) => { shared = undefined; throw problem; });
  return { id: await shared, topic: '移除-' + Math.random().toString(36).slice(2, 8) };
}
type Room = Awaited<ReturnType<typeof room>>;
const channelUrl = (channel: Room) => '/#/channel/' + channel.id + '/' + encodeURIComponent(channel.topic);
async function post(page: Page, channel: Room, body: string) {
  const response = await page.request.post('/api/channels/' + channel.id + '/messages', { data: { topic: channel.topic, body } });
  expect(response.status()).toBe(201);
  return messageRecord.parse(await response.json());
}

test('唯一的核心圈移除誤貼的密碼：選原因、確認，雙方立刻看到墓碑；勾選的舊摘要一起移除', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = Math.random().toString(36).slice(2, 8);
  const secret = await post(alice, channel, '誤貼的密碼 hunter2-' + tag);
  const older = await post(alice, channel, '較早的摘要 ' + tag);
  // The answer that removes the message also names Agent work and an older summary (the fixture has none of either).
  await alice.route('**/api/messages/' + secret.id + '/removal', async route => {
    const response = await route.fetch();
    const answer = messageRemovalRecord.parse(await response.json());
    await route.fulfill({ response, json: { ...answer, sent_task_ids: ['tsk_s6p07b'], summary_ids_to_check: [older.id] } });
  });
  for (const page of [alice, bob]) {
    await page.goto(channelUrl(channel));
    await expect(line(page, 'hunter2-' + tag)).toBeVisible(slow);
  }

  // Bob is not a core member: no 「更多」 at all.
  await expect(line(bob, 'hunter2-' + tag).getByRole('button', { name: /^更多/ })).toHaveCount(0);

  await line(alice, 'hunter2-' + tag).getByRole('button', { name: '更多：Alice 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await expect(form.getByRole('button', { name: '確認移除' })).toBeDisabled();
  await form.getByRole('radio', { name: '金鑰、密碼或權杖' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();

  const result = alice.getByRole('status', { name: '移除結果' });
  await expect(result).toContainText('訊息已移除');
  await expect(result).toContainText('有 1 項 Agent 工作已經把這則訊息送給執行端');
  await expect(result.getByRole('checkbox', { name: /較早的摘要/ })).toBeChecked();
  for (const page of [alice, bob]) {
    await expect(thread(page).getByText('hunter2-' + tag)).toHaveCount(0, slow);
    await expect(thread(page).getByText('已由管理員移除')).toHaveCount(1, slow);
  }

  await result.getByRole('button', { name: '移除勾選的 1 則摘要' }).click();
  await expect(result.getByRole('alert')).toHaveText('已移除 1 則摘要。');
  for (const page of [alice, bob]) {
    await expect(thread(page).getByText('較早的摘要 ' + tag)).toHaveCount(0, slow);
    await expect(thread(page).getByText('已由管理員移除')).toHaveCount(2, slow);
  }
  const stored = messagePage.parse(await (await bob.request.get('/api/channels/' + channel.id + '/messages')).json()).items;
  const ours = stored.filter(item => item.id === secret.id || item.id === older.id);
  expect(ours.filter(item => item.deleted_by === 'admin').map(item => item.id).sort()).toEqual([secret.id, older.id].sort());
  expect(JSON.stringify(stored)).not.toContain('hunter2');
});

test('移除開主題的那一則：正在看這個主題的人，網址換成新名字，按上一頁回到進來之前、不是舊主題名的網址', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = Math.random().toString(36).slice(2, 8);
  await post(alice, channel, '誤貼的密碼 hunter2-' + tag);
  await post(alice, channel, '同一個主題的回覆 ' + tag);
  const before = await bob.evaluate(() => location.hash);
  await bob.evaluate(next => { location.hash = next; }, channelUrl(channel).slice(1));
  await expect(line(bob, '同一個主題的回覆 ' + tag)).toBeVisible(slow);
  expect(await bob.evaluate(() => decodeURIComponent(location.hash))).toContain(channel.topic);

  await alice.goto(channelUrl(channel));
  await line(alice, 'hunter2-' + tag).getByRole('button', { name: '更多：Alice 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await form.getByRole('radio', { name: '金鑰、密碼或權杖' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();
  await expect(alice.getByRole('status', { name: '移除結果' })).toContainText('訊息已移除');

  await expect(thread(bob).getByText('已由管理員移除')).toHaveCount(1, slow);
  await expect.poll(() => bob.evaluate(() => decodeURIComponent(location.hash)), slow).not.toContain(channel.topic);
  await expect(line(bob, '同一個主題的回覆 ' + tag)).toBeVisible();
  // One step back is the address from before the topic was opened; with `location.hash = …` it would be the old name.
  await bob.goBack();
  await expect.poll(() => bob.evaluate(() => location.hash), slow).toBe(before);
});

test('有第二位核心圈時：申請人看到「等第二位核心圈確認」可撤回；另一位核心圈可以確認或拒絕', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = Math.random().toString(36).slice(2, 8);
  const mine = await post(alice, channel, '我申請移除的 ' + tag);
  const theirs = await post(alice, channel, '別人申請移除的 ' + tag);
  const aliceId = await userId(alice);
  const request = (message: string, requestedBy: string, extra: Partial<MessageRemoval> = {}) => messageRemovalRecord.parse({
    id: 'mrm_' + (message === mine.id ? 'a' : 'b').repeat(32), message_id: message, channel_id: channel.id, author_id: aliceId,
    requested_by: requestedBy, reason: 'personal_data', status: 'pending', sole_core: false, created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(), decided_by: null, decided_at: null, ...extra,
  });
  // As if a second core member (usr_s6p07b_other) were in the workspace.
  await alice.route('**/api/message-removals', route => route.fulfill({ json: { items: [request(theirs.id, 'usr_s6p07b_other')] } }));
  await alice.route('**/api/messages/' + mine.id + '/removal', route => route.fulfill({ status: 201, json: request(mine.id, aliceId) }));
  const decisions: string[] = [];
  await alice.route('**/api/message-removals/*/decision', async route => {
    const { decision } = route.request().postDataJSON() as { decision: string };
    decisions.push(decision);
    const target = route.request().url().includes('a'.repeat(32)) ? mine.id : theirs.id;
    const by = target === mine.id ? aliceId : 'usr_s6p07b_other';
    await route.fulfill({ json: request(target, by, { status: decision === 'withdraw' ? 'withdrawn' : 'rejected',
      decided_by: aliceId, decided_at: new Date().toISOString() }) });
  });
  await alice.goto(channelUrl(channel));

  // Someone else's request: 確認移除 or 拒絕 on the message itself.
  const waiting = line(alice, '別人申請移除的 ' + tag).getByRole('group', { name: '移除申請' });
  await expect(waiting).toContainText(`等第二位${defaultTierLabels.core}確認（個人資料）`);
  await expect(waiting.getByRole('button', { name: '撤回' })).toHaveCount(0);
  await waiting.getByRole('button', { name: '拒絕' }).click();
  await expect(waiting).toHaveCount(0);
  await expect(line(alice, '別人申請移除的 ' + tag)).toBeVisible();

  // My own request waits for a second core member; I may withdraw it.
  await line(alice, '我申請移除的 ' + tag).getByRole('button', { name: '更多：Alice 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await form.getByRole('radio', { name: '個人資料' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();
  const own = line(alice, '我申請移除的 ' + tag).getByRole('group', { name: '移除申請' });
  await expect(own).toContainText(`等第二位${defaultTierLabels.core}確認`);
  await expect(own.getByRole('button', { name: '確認移除' })).toHaveCount(0);
  await own.getByRole('button', { name: '撤回' }).click();
  await expect(own).toHaveCount(0);
  await expect(line(alice, '我申請移除的 ' + tag).getByRole('button', { name: '更多：Alice 的訊息' })).toHaveCount(1);
  expect(decisions).toEqual(['reject', 'withdraw']);
});

test('申請在別處已經處理過：按確認收到 409，說明「已經處理過或已經過期」並重讀，標記消失；回到視窗時也重讀', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  const channel = await room(alice, bob);
  const tag = Math.random().toString(36).slice(2, 8);
  const first = await post(alice, channel, '已被撤回的申請 ' + tag);
  const second = await post(alice, channel, '後來才申請的 ' + tag);
  const aliceId = await userId(alice);
  const pending = (message: string, letter: string) => messageRemovalRecord.parse({
    id: 'mrm_' + letter.repeat(32), message_id: message, channel_id: channel.id, author_id: aliceId,
    requested_by: 'usr_s6p07b_other', reason: 'credential', status: 'pending', sole_core: false,
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    decided_by: null, decided_at: null, sent_task_ids: [], summary_ids_to_check: [],
  });
  // What the server holds: first a request on `first` (by a second core member, usr_s6p07b_other), which they
  // then withdraw; later they ask for `second`.
  let open = [pending(first.id, 'c')];
  let listed = 0;
  await alice.route('**/api/message-removals', route => { listed += 1; return route.fulfill({ json: { items: open } }); });
  await alice.route('**/api/message-removals/*/decision', route => route.fulfill({
    status: 409, json: { error: { code: 'CONFLICT', message: '這個申請已經處理過或已過期。', retryable: false } } }));
  await alice.goto(channelUrl(channel));
  const marker = line(alice, '已被撤回的申請 ' + tag).getByRole('group', { name: '移除申請' });
  await expect(marker).toContainText(`等第二位${defaultTierLabels.core}確認`);

  open = []; // withdrawn elsewhere; Alice's screen still shows it
  const before = listed;
  await marker.getByRole('button', { name: '確認移除' }).click();
  await expect(alice.getByRole('alert').filter({ hasText: '這個申請已經處理過或已經過期。' })).toBeVisible();
  await expect(marker).toHaveCount(0);
  expect(listed).toBeGreaterThan(before);
  await expect(line(alice, '已被撤回的申請 ' + tag)).toBeVisible();

  // A new request elsewhere shows when the window comes back.
  open = [pending(second.id, 'd')];
  await alice.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect(line(alice, '後來才申請的 ' + tag).getByRole('group', { name: '移除申請' })).toContainText(`等第二位${defaultTierLabels.core}確認`);
});

test('被降級後按移除收到 403：說明只有核心圈能移除，重新讀取自己的職等，「更多」消失', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  const channel = await room(alice, bob);
  const tag = Math.random().toString(36).slice(2, 8);
  const message = await post(alice, channel, '降級後想移除的 ' + tag);
  // As if Alice had been moved out of the core circle after loading the page.
  let demoted = false;
  await alice.route('**/api/messages/' + message.id + '/removal', route => {
    demoted = true;
    return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: 'x', retryable: false } } });
  });
  await alice.route('**/api/me', async route => {
    const response = await route.fetch();
    const me = meView.parse(await response.json());
    await route.fulfill({ response, json: demoted ? { ...me, tier: 'inner' } : me });
  });
  await alice.goto(channelUrl(channel));
  await line(alice, '降級後想移除的 ' + tag).getByRole('button', { name: '更多：Alice 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await form.getByRole('radio', { name: '其他' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();
  await expect(alice.getByRole('alert').filter({ hasText: `只有${defaultTierLabels.core}能移除訊息。` })).toBeVisible();
  await expect(line(alice, '降級後想移除的 ' + tag).getByRole('button', { name: /^更多/ })).toHaveCount(0, slow);
  await expect(form).toHaveCount(0);
});

test('一次移除很多則摘要時被限流（429）：停下來，說「太多了，請稍後再移除剩下的」，剩下的留在清單上', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  const channel = await room(alice, bob);
  const tag = Math.random().toString(36).slice(2, 8);
  const secret = await post(alice, channel, '誤貼的金鑰 ' + tag);
  const summaries = [await post(alice, channel, '舊摘要1 ' + tag), await post(alice, channel, '舊摘要2 ' + tag),
    await post(alice, channel, '舊摘要3 ' + tag)];
  await alice.route('**/api/messages/' + secret.id + '/removal', async route => {
    const response = await route.fetch();
    const answer = messageRemovalRecord.parse(await response.json());
    await route.fulfill({ response, json: { ...answer, summary_ids_to_check: summaries.map(item => item.id) } });
  });
  // The first summary goes through; then the server's 20-a-minute limit answers 429.
  const sent: string[] = [];
  for (const [index, summary] of summaries.entries()) {
    await alice.route('**/api/messages/' + summary.id + '/removal', route => {
      sent.push(summary.id);
      return index === 0 ? route.continue()
        : route.fulfill({ status: 429, headers: { 'Retry-After': '30' }, json: { error: { code: 'RATE_LIMITED', message: 'x', retryable: true } } });
    });
  }
  await alice.goto(channelUrl(channel));
  await line(alice, '誤貼的金鑰 ' + tag).getByRole('button', { name: '更多：Alice 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await form.getByRole('radio', { name: '金鑰、密碼或權杖' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();

  const result = alice.getByRole('status', { name: '移除結果' });
  await result.getByRole('button', { name: '移除勾選的 3 則摘要' }).click();
  await expect(result.getByRole('alert')).toHaveText('已移除 1 則摘要；太多了，請稍後再移除剩下的 2 則（留在清單上）。');
  await expect(result.getByRole('checkbox')).toHaveCount(2);
  await expect(result.getByRole('button', { name: '移除勾選的 2 則摘要' })).toBeEnabled();
  // Stopped at the first 429: the third was never sent.
  expect(sent).toEqual(summaries.slice(0, 2).map(item => item.id));
});

test('移除開主題那則後，主題選單的滑鼠提示換成新名稱，舊名稱不留在任何提示裡', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const opening = await post(alice, channel, 'FAKE 開主題的一則');
  await bob.goto(channelUrl(channel));
  const title = bob.getByRole('button', { name: /^主題：/ });
  await expect(title).toHaveAttribute('title', channel.topic, slow);
  // The topic list can come before the messages. A first page read after the removal is empty, and the view then goes to
  // all topics instead of the new name.
  await expect(line(bob, 'FAKE 開主題的一則')).toBeVisible(slow);
  const removed = await alice.request.post('/api/messages/' + opening.id + '/removal', { data: { reason: 'credential' } });
  expect(removed.status()).toBe(201);
  // This topic's own new name (migration 051): earlier tests leave renamed topics in the shared channel, and the list is
  // briefly empty while the view switches. Only once it is current is the old name's absence meaningful.
  const renamed = '已由管理員移除 · ' + createHash('sha256').update(opening.id).digest('hex').slice(0, 6);
  await expect(title).toHaveAttribute('title', renamed, slow);
  await expect(bob.getByTitle(channel.topic)).toHaveCount(0, slow);
  await inTopics(bob, async list => {
    await expect(list.getByTitle(renamed, { exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(bob.getByTitle(channel.topic)).toHaveCount(0);
  });
});
