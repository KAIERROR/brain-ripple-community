import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { dmList, dmMessagePage, dmPeerLeftMessage, dmRecord } from '@brain-ripple/contracts/chat';
import { invitationCreated, memberApiPaths } from '@brain-ripple/contracts/members';
import type { Browser, BrowserContext, Page, WebSocketRoute } from '@playwright/test';
import { readSynced } from './synced-read.ts';
import { rail } from './nav.ts';
import { closeContexts } from './close-contexts.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function page(browser: Browser, path: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const opened = await context.newPage();
  await opened.goto(path);
  return opened;
}

const messages = (at: Page) => at.getByRole('list', { name: '訊息' });
const line = (at: Page, text: string) => messages(at).locator('li.message', { hasText: text });

/** From `hold()` to `release()`, an answer to the page's read of its direct messages waits. The page reads them again now
 *  and then; one that comes after the removal makes the DM read-only by itself, before anything is refused. */
async function dmReads(at: Page) {
  let held: Promise<void> | undefined;
  let release = () => { /* nothing is held */ };
  await at.route('**/api/dms', async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  return {
    hold: () => { held = new Promise(resolve => { release = resolve; }); },
    release: () => { held = undefined; release(); },
  };
}

/** Alice and a fresh invitee who wrote to her; the invitee can be removed without touching other tests. */
async function aliceAndInvitee(browser: Browser) {
  const id = Math.random().toString(36).slice(2, 10);
  const alice = await page(browser, '/?as=alice');
  await alice.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(alice.getByRole('textbox', { name: '訊息' }).or(rail(alice)).first()).toBeVisible();

  // A fresh outer member joins through an invitation and writes to Alice.
  const created = await alice.request.post(memberApiPaths.invitations, { data: { email: `invitee-${id}@example.test`, tier: 'outer' } });
  expect(created.status()).toBe(201);
  const invitation = invitationCreated.parse(await created.json());
  const invitee = await page(browser, new URL(invitation.invite_url).pathname + '?as=invitee-' + id);
  const card = invitee.getByRole('region', { name: '接受邀請' });
  await card.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await card.getByRole('button', { name: '接受邀請' }).click();
  await invitee.getByRole('button', { name: '我已了解' }).click();
  await expect(rail(invitee)).toBeVisible();
  const inviteeId = meView.parse(await readSynced(invitee, '/api/me')).user_id;
  const aliceId = meView.parse(await readSynced(alice, '/api/me')).user_id;
  const dm = dmRecord.parse(await (await invitee.request.post('/api/dms', { data: { user_id: aliceId } })).json());
  expect((await invitee.request.post(`/api/dms/${dm.id}/messages`, { data: { body: '離開前留的話 ' + id } })).status()).toBe(201);

  return { id, alice, inviteeId, dm };
}

test('私訊開著時對方被移除：下一次送出切成唯讀並說明，不存文字；編輯消失，刪除自己的訊息還可以', async ({ browser }) => {
  const { id, alice, inviteeId, dm } = await aliceAndInvitee(browser);
  const reads = await dmReads(alice);

  // Alice answers in the open DM while they are still a member: her message has 編輯 and 刪除.
  await alice.goto('/#/dm/' + dm.id);
  const box = alice.getByRole('textbox', { name: '訊息' });
  await box.fill('我先回一則 ' + id);
  await alice.getByRole('button', { name: '送出' }).click();
  const mine = line(alice, '我先回一則 ' + id);
  await expect(mine.getByRole('button', { name: '編輯' })).toBeVisible();
  await expect(mine.getByRole('button', { name: '刪除' })).toBeVisible();

  // The invitee is removed while Alice's page is open (no reload): it still shows the composer.
  reads.hold();
  expect((await alice.request.delete(memberApiPaths.member(inviteeId))).status()).toBe(204);
  await expect(box).toBeVisible();

  // Her next send is refused by the server: the DM turns read-only and says why, not an error.
  await box.fill('還在嗎 ' + id);
  await alice.getByRole('button', { name: '送出' }).click();
  await expect(alice.getByRole('note')).toHaveText(dmPeerLeftMessage);
  reads.release();
  await expect(alice.getByRole('textbox', { name: '訊息' })).toHaveCount(0);
  await expect(alice.getByRole('alert')).toHaveCount(0);
  const stored = dmMessagePage.parse(await (await alice.request.get(`/api/dms/${dm.id}/messages`)).json()).items;
  expect(stored.map(item => item.body)).not.toContain('還在嗎 ' + id);
  // The list says so too (peer_left from the server).
  const listed = dmList.parse(await (await alice.request.get('/api/dms')).json()).items.find(item => item.id === dm.id);
  expect(listed?.peer_left).toBe(true);

  // Editing is gone; deleting her own message still works.
  await expect(mine.getByRole('button', { name: '編輯' })).toHaveCount(0);
  await expect(mine.getByRole('button', { name: '刪除' })).toBeVisible();
  await alice.screenshot({ path: test.info().outputPath('s6p-58-read-only-after-send.png') });
  const messageId = await mine.getAttribute('data-id');
  await mine.getByRole('button', { name: '刪除' }).click();
  await alice.getByRole('alertdialog', { name: '刪除訊息' }).getByRole('button', { name: '刪除' }).click();
  await expect(messages(alice).locator(`li[data-id="${messageId ?? ''}"]`)).toHaveText(/已刪除/);
  await expect(alice.getByRole('alert')).toHaveCount(0);
  // Their old message is still readable.
  await expect(line(alice, '離開前留的話 ' + id)).toBeVisible();
  await alice.screenshot({ path: test.info().outputPath('s6p-58-deleted-own.png') });

  // On the next load it opens read-only at once.
  await alice.reload();
  await expect(alice.getByRole('note')).toHaveText(dmPeerLeftMessage);
  await expect(alice.getByRole('textbox', { name: '訊息' })).toHaveCount(0);
});

test('私訊開著時對方被移除：正在編輯的訊息按儲存被伺服器擋下，切成唯讀並說明，內容沒改', async ({ browser }) => {
  const { id, alice, inviteeId, dm } = await aliceAndInvitee(browser);
  const reads = await dmReads(alice);
  await alice.goto('/#/dm/' + dm.id);
  await alice.getByRole('textbox', { name: '訊息' }).fill('原本的內容 ' + id);
  // This send once left no 編輯 button for 30 s and nothing said why: check the server's answer first.
  const sent = alice.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === `/api/dms/${dm.id}/messages`);
  await alice.getByRole('button', { name: '送出' }).click();
  const answer = await sent;
  expect(answer.status(), await answer.text()).toBe(201);
  const mine = line(alice, '原本的內容 ' + id);
  await mine.getByRole('button', { name: '編輯' }).click();
  const edit = alice.getByRole('form', { name: '編輯訊息' });
  await edit.getByRole('textbox', { name: '訊息內容' }).fill('改過的內容 ' + id);

  // Removed while the edit is open; 儲存 is refused (409 DM_PEER_LEFT): read-only with the reason, no error.
  reads.hold();
  expect((await alice.request.delete(memberApiPaths.member(inviteeId))).status()).toBe(204);
  await edit.getByRole('button', { name: '儲存' }).click();
  await expect(alice.getByRole('note')).toHaveText(dmPeerLeftMessage);
  reads.release();
  await expect(alice.getByRole('form', { name: '編輯訊息' })).toHaveCount(0);
  await expect(alice.getByRole('textbox', { name: '訊息' })).toHaveCount(0);
  await expect(alice.getByRole('alert')).toHaveCount(0);
  await expect(mine.getByRole('button', { name: '編輯' })).toHaveCount(0);
  await expect(mine).toContainText('原本的內容 ' + id);
  const stored = dmMessagePage.parse(await (await alice.request.get(`/api/dms/${dm.id}/messages`)).json()).items;
  expect(stored.map(item => item.body)).toContain('原本的內容 ' + id);
  expect(stored.map(item => item.body)).not.toContain('改過的內容 ' + id);
  await alice.screenshot({ path: test.info().outputPath('s6p-58-read-only-after-edit.png') });
});

test('the lists are read again after the other person is removed: the open DM turns read-only by itself, and nothing was sent', async ({ browser }) => {
  const { id, alice, inviteeId, dm } = await aliceAndInvitee(browser);
  let socket: WebSocketRoute | undefined;
  await alice.routeWebSocket('**/api/realtime', opened => {
    socket = opened;
    opened.connectToServer().onMessage(message => { opened.send(message); });
  });
  await alice.goto('/#/dm/' + dm.id);
  await alice.reload();
  const box = alice.getByRole('textbox', { name: '訊息' });
  await box.fill('還在嗎 ' + id);
  await expect.poll(() => socket !== undefined).toBe(true);
  expect((await alice.request.delete(memberApiPaths.member(inviteeId))).status()).toBe(204);

  // The connection drops and comes back: the page reads its lists again.
  await socket?.close();
  await expect(alice.getByRole('note')).toHaveText(dmPeerLeftMessage);
  await expect(box).toHaveCount(0);
  await expect(alice.getByRole('button', { name: '送出' })).toHaveCount(0);
  await expect(alice.getByRole('alert')).toHaveCount(0);
  await expect(line(alice, '離開前留的話 ' + id)).toBeVisible();
  const stored = dmMessagePage.parse(await (await alice.request.get(`/api/dms/${dm.id}/messages`)).json()).items;
  expect(stored.map(item => item.body)).not.toContain('還在嗎 ' + id);
  await alice.screenshot({ path: test.info().outputPath('read-only-by-itself.png') });
});
