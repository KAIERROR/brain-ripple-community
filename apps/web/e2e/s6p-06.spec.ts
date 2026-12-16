import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { dmRecord } from '@brain-ripple/contracts/chat';
import { invitationCreated, memberApiPaths } from '@brain-ripple/contracts/members';
import type { Browser, BrowserContext } from '@playwright/test';
import { readSynced } from './synced-read.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function page(browser: Browser, path: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const opened = await context.newPage();
  await opened.goto(path);
  return opened;
}

test('對方離開工作區後，私訊標「已離開」並鎖住輸入框，舊訊息還讀得到', async ({ browser }) => {
  const id = Math.random().toString(36).slice(2, 10);
  const alice = await page(browser, '/?as=alice');
  await alice.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(alice.getByRole('textbox', { name: '訊息' }).or(alice.getByText('Bell Tech', { exact: true })).first()).toBeVisible();

  // A fresh outer member joins through an invitation and writes to Alice.
  const created = await alice.request.post(memberApiPaths.invitations, { data: { email: `invitee-${id}@example.test`, tier: 'outer' } });
  expect(created.status()).toBe(201);
  const invitation = invitationCreated.parse(await created.json());
  const invitee = await page(browser, new URL(invitation.invite_url).pathname + '?as=invitee-' + id);
  const card = invitee.getByRole('region', { name: '接受邀請' });
  await card.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await card.getByRole('button', { name: '接受邀請' }).click();
  await invitee.getByRole('button', { name: '我已了解' }).click();
  await expect(invitee.getByText('Bell Tech', { exact: true })).toBeVisible();
  const aliceId = meView.parse(await readSynced(alice, '/api/me')).user_id;
  const inviteeId = meView.parse(await readSynced(invitee, '/api/me')).user_id;
  const dm = dmRecord.parse(await (await invitee.request.post('/api/dms', { data: { user_id: aliceId } })).json());
  const said = '離開前留的話 ' + id;
  expect((await invitee.request.post(`/api/dms/${dm.id}/messages`, { data: { body: said } })).status()).toBe(201);

  // While they are a member Alice can answer.
  await alice.goto('/#/dm/' + dm.id);
  await expect(alice.getByText(said)).toBeVisible();
  await expect(alice.getByRole('textbox', { name: '訊息' })).toBeVisible();
  await expect(alice.getByText('已離開', { exact: true })).toHaveCount(0);

  // Alice removes them; on the next load the DM is read-only and says why.
  expect((await alice.request.delete(memberApiPaths.member(inviteeId))).status()).toBe(204);
  await alice.reload();
  await expect(alice.getByText(said)).toBeVisible();
  await expect(alice.getByText('已離開', { exact: true })).toBeVisible();
  await expect(alice.getByRole('note')).toHaveText('對方已離開工作區，這則私訊只能讀，不能再發訊息。');
  await expect(alice.getByRole('textbox', { name: '訊息' })).toHaveCount(0);
});
