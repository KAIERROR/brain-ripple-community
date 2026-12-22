import { expect, test } from '@playwright/test';
import { category, sidebar } from './nav.ts';
import { signIn, slow, thread, tagged, go, room, post, signal, closeContexts, dmWith, postDm } from './s6p-95-shared.ts';

test.afterEach(closeContexts);

test('頻道：回報已讀還在路上時離開再回來，畫面停在最新的訊息，不是最上面', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '還沒回報完-' + tag;
  // More lines than the list shows at once.
  for (let line = 0; line < 14; line += 1) await post(alice, channel.id, topic, '第 ' + String(line) + ' 則 ' + tag);
  // Every read the reader reports here stays on its way till the end of the test, also one
  // sent when the messages section opens on this channel.
  const gate = signal();
  const reported = signal();
  let open = false;
  await bob.route(url => url.pathname === '/api/channels/' + channel.id + '/read', async route => {
    if (open || route.request().method() !== 'POST') return route.fallback();
    reported.resolve();
    await gate.promise;
    await route.continue();
  });

  // The reader's own list counts them as unread before the reader opens the channel.
  await category(bob, '訊息');
  const row = sidebar(bob).getByRole('button', { name: new RegExp('# ' + channel.name) });
  await expect(row.getByLabel(/ 則未讀$/)).toBeVisible(slow);

  await go(bob, '#/channel/' + channel.id);
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toBeVisible(slow);
  await reported.promise;
  await go(bob, '#/');
  await expect(thread(bob)).toHaveCount(0);

  await go(bob, '#/channel/' + channel.id);
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toBeInViewport();
  await expect(thread(bob).getByText('第 0 則 ' + tag)).not.toBeInViewport();
  // The list still has the count from before the read: the answer has not come.
  await expect(row.getByLabel(/ 則未讀$/)).toBeVisible();
  await bob.screenshot({ path: test.info().outputPath('channel-read-in-flight.png') });

  open = true;
  gate.resolve();
  await expect(row.getByLabel(/ 則未讀$/)).toHaveCount(0, slow);
});

test('私訊：回報已讀還在路上時離開再回來，畫面停在最新的訊息，不是最上面', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const dmId = await dmWith(alice, bob);
  const tag = tagged();
  // More lines than the list shows at once.
  for (let line = 0; line < 14; line += 1) await postDm(alice, dmId, '第 ' + String(line) + ' 則 ' + tag);
  // Every read the reader reports here stays on its way till the end of the test, also one
  // sent when the messages section opens on this conversation.
  const gate = signal();
  const reported = signal();
  let open = false;
  await bob.route(url => url.pathname === '/api/dms/' + dmId + '/read', async route => {
    if (open || route.request().method() !== 'POST') return route.fallback();
    reported.resolve();
    await gate.promise;
    await route.continue();
  });

  // The reader's own list counts them as unread before the reader opens the conversation.
  await category(bob, '訊息');
  const row = sidebar(bob).locator('[data-section="dms"]').getByTitle('Alice', { exact: true });
  await expect(row.getByLabel(/ 則未讀$/)).toBeVisible(slow);

  await go(bob, '#/dm/' + dmId);
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toBeVisible(slow);
  await reported.promise;
  await go(bob, '#/');
  await expect(thread(bob)).toHaveCount(0);

  await go(bob, '#/dm/' + dmId);
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toBeInViewport();
  await expect(thread(bob).getByText('第 0 則 ' + tag)).not.toBeInViewport();
  // The list still has the count from before the read: the answer has not come.
  await expect(row.getByLabel(/ 則未讀$/)).toBeVisible();
  await bob.screenshot({ path: test.info().outputPath('dm-read-in-flight.png') });

  open = true;
  gate.resolve();
  await expect(row.getByLabel(/ 則未讀$/)).toHaveCount(0, slow);
});

test('頻道（窄畫面）：回報已讀還在路上時離開再回來，畫面停在最新的訊息，不是最上面', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  await bob.setViewportSize({ width: 390, height: 844 });
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '窄畫面還沒回報完-' + tag;
  // More lines than the list shows at once.
  for (let line = 0; line < 14; line += 1) await post(alice, channel.id, topic, '第 ' + String(line) + ' 則 ' + tag);
  // Every read the reader reports here stays on its way till the end of the test.
  const gate = signal();
  const reported = signal();
  let open = false;
  await bob.route(url => url.pathname === '/api/channels/' + channel.id + '/read', async route => {
    if (open || route.request().method() !== 'POST') return route.fallback();
    reported.resolve();
    await gate.promise;
    await route.continue();
  });

  // At this width the list lies over the page; picking the channel in it closes the list.
  await category(bob, '訊息');
  const row = sidebar(bob).getByRole('button', { name: new RegExp('# ' + channel.name) });
  await expect(row.getByLabel(/ 則未讀$/)).toBeVisible(slow);
  await row.click();
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toBeVisible(slow);
  await reported.promise;
  await go(bob, '#/');
  await expect(thread(bob)).toHaveCount(0);

  await category(bob, '訊息');
  // The list still has the count from before the read: the answer has not come.
  await expect(row.getByLabel(/ 則未讀$/)).toBeVisible(slow);
  await row.click();
  await expect(row).toBeHidden();
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toBeInViewport();
  await expect(thread(bob).getByText('第 0 則 ' + tag)).not.toBeInViewport();
  await bob.screenshot({ path: test.info().outputPath('channel-read-in-flight-narrow.png') });

  open = true;
  gate.resolve();
  // Open the list again: closed, it shows no count whatever the answer was.
  await category(bob, '訊息');
  await expect(row).toBeVisible();
  await expect(row.getByLabel(/ 則未讀$/)).toHaveCount(0, slow);
});
