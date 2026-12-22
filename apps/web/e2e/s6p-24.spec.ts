import { expect, test } from '@playwright/test';
import { category, messageAdd, rail } from './nav.ts';
import { joinNoticePaths, joinNoticeRequired, joinNoticeVersion, joinNoticeView } from '@brain-ripple/contracts/auth';
import { invitationCreated, memberApiPaths } from '@brain-ripple/contracts/members';
import type { Browser, BrowserContext, Page } from '@playwright/test';


const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function page(browser: Browser) {
  const context = await browser.newContext();
  contexts.push(context);
  return context.newPage();
}
async function signIn(browser: Browser, who: string) {
  const opened = await page(browser);
  await opened.goto(`/?as=${who}`);
  await opened.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(opened)).toBeVisible();
  return opened;
}
const notice = (opened: Page) => opened.getByRole('region', { name: '加入 Bell Tech 工作區前請先閱讀' });
const workspace = (opened: Page) => opened.getByRole('navigation', { name: '工作區' });

test('新成員接受邀請後先看到告知頁，按「我已了解」才進得去；之後直接進入，設定頁可以再看', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const id = Math.random().toString(36).slice(2, 10);
  const invitation = invitationCreated.parse(await (await alice.request.post(memberApiPaths.invitations, {
    data: { email: `invitee-${id}@example.test`, tier: 'inner' },
  })).json());

  const invitee = await page(browser);
  await invitee.goto(new URL(invitation.invite_url).pathname + '?as=invitee-' + id);
  await invitee.getByRole('region', { name: '接受邀請' }).getByRole('button', { name: '用 Google 帳號登入' }).click();
  await invitee.getByRole('button', { name: '接受邀請' }).click();

  await expect(notice(invitee)).toContainText('草稿，尚未定稿');
  await expect(notice(invitee).getByRole('listitem')).toHaveCount(7);
  await expect(notice(invitee)).toContainText('工作成果屬於公司');
  await expect(notice(invitee)).toContainText('查不到來源的題目');
  await expect(notice(invitee)).toContainText('Bell Tech 的角色');
  await expect(workspace(invitee)).toHaveCount(0);
  expect(joinNoticeView.parse(await (await invitee.request.get(joinNoticePaths.notice)).json()).accepted).toBe(false);
  const early = await invitee.request.post('/api/channels', { data: { name: '告知前 ' + id, visibility: 'public', member_ids: [] } });
  expect(early.status()).toBe(403);
  expect(((await early.json()) as { error: { code: string } }).error.code).toBe(joinNoticeRequired);

  await notice(invitee).getByRole('button', { name: '我已了解' }).click();
  await expect(workspace(invitee)).toBeVisible();
  const saved = joinNoticeView.parse(await (await invitee.request.get(joinNoticePaths.notice)).json());
  expect(saved).toMatchObject({ version: joinNoticeVersion, accepted: true });
  expect(saved.accepted_at).not.toBeNull();

  // Next visit: straight in. The settings page shows the notice and when it was accepted.
  await invitee.reload();
  await expect(workspace(invitee)).toBeVisible();
  await expect(notice(invitee)).toHaveCount(0);
  await invitee.getByRole('button', { name: '設定', exact: true }).click();
  const settings = invitee.getByRole('region', { name: '加入時的告知' });
  await expect(settings).toContainText('按了「我已了解」（版本 ' + joinNoticeVersion + '）');
  await settings.getByText('看告知內容').click();
  await expect(settings.getByRole('listitem')).toHaveCount(7);
});

test('告知內容改版：既有成員下次登入要再按一次；頁面開著時改版會回 409，重新載入新版', async ({ browser }) => {
  const alice = await page(browser);
  // As if the text had changed since Alice last accepted it.
  let version = 'older-draft';
  const posted: string[] = [];
  await alice.route('**' + joinNoticePaths.notice, route => route.fulfill({ json: { version, accepted: false, accepted_at: null } }));
  await alice.route('**' + joinNoticePaths.accept, async route => {
    const sent = (route.request().postDataJSON() as { version: string }).version;
    posted.push(sent);
    // The first try is from a page opened before another change: refused, and the page loads the new text.
    if (sent === 'older-draft') {
      version = joinNoticeVersion;
      await route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message: '告知內容已更新', retryable: false } } });
      return;
    }
    await route.fulfill({ json: { version: sent, accepted: true, accepted_at: new Date().toISOString() } });
  });
  await alice.goto('/?as=alice');
  await alice.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(notice(alice)).toBeVisible();
  await expect(workspace(alice)).toHaveCount(0);

  await notice(alice).getByRole('button', { name: '我已了解' }).click();
  await expect(notice(alice).getByRole('alert')).toHaveText('告知內容已更新，請重新閱讀後再按「我已了解」。');
  await expect(workspace(alice)).toHaveCount(0);
  await notice(alice).getByRole('button', { name: '我已了解' }).click();
  await expect(workspace(alice)).toBeVisible();
  expect(posted).toEqual(['older-draft', joinNoticeVersion]);
});

test('告知頁可以登出，不按「我已了解」就進不去', async ({ browser }) => {
  const bob = await page(browser);
  await bob.route('**' + joinNoticePaths.notice, route => route.fulfill({ json: { version: joinNoticeVersion, accepted: false, accepted_at: null } }));
  await bob.goto('/?as=bob');
  await bob.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await notice(bob).getByRole('button', { name: '登出' }).click();
  await expect(bob.getByRole('heading', { name: '登入 Bell Tech 工作區' })).toBeVisible();
});

test('讀告知內容時登入已失效（401）：回登入頁並說明，不只顯示「無法載入」', async ({ browser }) => {
  const bob = await page(browser);
  await bob.route('**' + joinNoticePaths.notice, route => route.request().method() === 'GET'
    ? route.fulfill({ status: 401, json: { error: { code: 'UNAUTHORIZED', message: 'x', retryable: false } } }) : route.continue());
  await bob.goto('/?as=bob');
  await bob.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(bob.getByRole('heading', { name: '登入 Bell Tech 工作區' })).toBeVisible();
  await expect(bob.getByRole('alert')).toHaveText('登入已失效，請重新登入。');
  await expect(notice(bob)).toHaveCount(0);
});

test('寫入被拒（NOTICE_REQUIRED）時回到告知頁', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  // As if the text changed while Alice was in the workspace (answered by route): her next write is refused.
  let required = false;
  await alice.route('**/api/channels', route => {
    if (route.request().method() !== 'POST') { void route.continue(); return; }
    required = true;
    void route.fulfill({ status: 403, json: { error: { code: joinNoticeRequired, message: 'x', retryable: false } } });
  });
  await alice.route('**' + joinNoticePaths.notice, route => required
    ? route.fulfill({ json: { version: joinNoticeVersion, accepted: false, accepted_at: null } }) : route.continue());
  await category(alice, '訊息');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill('告知後 ' + Math.random().toString(36).slice(2, 8));
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(notice(alice)).toBeVisible();
  await expect(workspace(alice)).toHaveCount(0);
});

test('告知改版時正在打的字不會丟：送出被拒（NOTICE_REQUIRED）回到告知頁，按「我已了解」後輸入框還留著', async ({ browser }) => {
  const heidi = await signIn(browser, 'heidi');
  const created = await heidi.request.post('/api/channels', { data: { name: '告知草稿 ' + Math.random().toString(36).slice(2, 8), visibility: 'public', member_ids: [] } });
  expect(created.status()).toBe(201);
  const channel = (await created.json()) as { id: string };
  // As if the text changed while Heidi was typing (answered by route): her send is refused.
  let required = false;
  await heidi.route('**/api/channels/' + channel.id + '/messages', route => {
    if (route.request().method() !== 'POST' || required) { void route.continue(); return; }
    required = true;
    void route.fulfill({ status: 403, json: { error: { code: joinNoticeRequired, message: 'x', retryable: false } } });
  });
  let accepted = false;
  await heidi.route('**' + joinNoticePaths.notice, route => required && !accepted
    ? route.fulfill({ json: { version: joinNoticeVersion, accepted: false, accepted_at: null } }) : route.continue());
  await heidi.route('**' + joinNoticePaths.accept, route => { accepted = true; return route.continue(); });
  await heidi.goto('/#/channel/' + channel.id);
  const box = heidi.getByRole('textbox', { name: '訊息' });
  await box.pressSequentially('還沒送出的草稿');
  await box.press('Enter');
  await expect(notice(heidi)).toBeVisible();
  await notice(heidi).getByRole('button', { name: '我已了解' }).click();
  await expect(workspace(heidi)).toBeVisible();
  await expect(heidi.getByRole('textbox', { name: '訊息' })).toHaveText('還沒送出的草稿');
});
