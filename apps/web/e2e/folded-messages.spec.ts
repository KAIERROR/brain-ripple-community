import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import { sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

async function post(page: Page, path: string, data: object) {
  const response = await page.request.post(path, { headers: { origin: new URL(page.url()).origin }, data });
  expect(response.ok(), path + ' ' + String(response.status())).toBe(true);
  return await response.json() as { id: string };
}

// Judy has no direct messages in the other specs, so nobody else adds or reads anything here.
test('a folded group of 訊息 still lists what is unread and the conversation I am in, and opens again with everything', async ({ browser }) => {
  test.setTimeout(60_000); // Two people sign in, and two conversations are opened.
  const judy = await signIn(browser, 'judy');
  const ivan = await signIn(browser, 'ivan');
  const people = await (await ivan.request.get('/api/members')).json() as { items: { id: string; name: string }[] };
  const idOf = (name: string) => people.items.find(person => person.name === name)?.id;
  const unique = crypto.randomUUID().slice(0, 4);
  const channel = (name: string) => post(ivan, '/api/channels', { name: name + unique, visibility: 'public', member_ids: [idOf('Judy')] });
  const unreadChannel = await channel('有未讀-');
  await channel('沒有新的-');
  const openChannel = await channel('正在看-');
  const unreadDm = await post(ivan, '/api/dms', { user_id: idOf('Judy') });
  await post(judy, '/api/dms', { user_id: idOf('Heidi') });
  const openDm = await post(judy, '/api/dms', { user_id: idOf('Gina') });
  await post(ivan, `/api/channels/${unreadChannel.id}/messages`, { topic: '假資料', body: '假資料一' });
  await post(ivan, `/api/dms/${unreadDm.id}/messages`, { body: '假資料二' });

  const list = sidebar(judy);
  const groups = [
    { label: '頻道', open: '/#/channel/' + openChannel.id, unread: '# 有未讀-' + unique, read: '# 沒有新的-' + unique, current: '# 正在看-' + unique },
    { label: '私訊', open: '/#/dm/' + openDm.id, unread: 'Ivan', read: 'Heidi', current: 'Gina' },
  ];
  for (const { label, open, ...titles } of groups) {
    await judy.goto(open);
    await judy.reload();
    const row = (title: string) => list.getByTitle(title, { exact: true });
    const [unread, read, current] = [row(titles.unread), row(titles.read), row(titles.current)];
    // Each row is listed for one reason only: the open one has nothing unread, the unread one is not open.
    await expect(unread.getByLabel(/則未讀$/)).toBeVisible();
    await expect(unread).not.toHaveAttribute('aria-current');
    await expect(current).toHaveAttribute('aria-current', 'page');
    await expect(current.getByLabel(/則未讀$/)).toHaveCount(0);
    await expect(read).toBeVisible();
    await expect(read.getByLabel(/則未讀$/)).toHaveCount(0);

    const toggle = list.getByRole('button', { name: label, exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(read).toHaveCount(0);
    await expect(unread).toBeVisible();
    await expect(current).toBeVisible();
    await judy.screenshot({ path: test.info().outputPath(`folded-${label === '頻道' ? 'channels' : 'dms'}.png`) });

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    for (const each of [unread, read, current]) await expect(each).toBeVisible();
  }
});
