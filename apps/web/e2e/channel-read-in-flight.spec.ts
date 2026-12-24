import { expect, test } from '@playwright/test';
import { category, sidebar } from './nav.ts';
import { signIn, slow, thread, tagged, go, newRoom, post, signal, closeContexts, openDm, postDm } from './s6p-95-shared.ts';

test.afterEach(closeContexts);

// Tests in other files run at the same time, some signed in as Bob too. A read from any of his pages clears the count
// on all of them, and these tests hold the reads of one page only: each reads a conversation no other test opens.

test('頻道：回報已讀還在路上時離開再回來，畫面停在最新的訊息，不是最上面', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  // 「訊息」 opens the first channel by name on a page that opened none before. A name that goes on where another
  // one ends sorts after it, so `channel` is never the first on Bob's other pages.
  const first = await newRoom(alice, bob);
  const channel = await newRoom(alice, bob, first.name + ' 之後');
  const tag = tagged();
  const topic = '還沒回報完-' + tag;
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
  const [ivan, bob] = await Promise.all([signIn(browser, 'ivan'), signIn(browser, 'bob')]);
  // Not Bob's DM with Alice: other tests open that one as Bob.
  const dmId = await openDm(ivan, bob);
  const tag = tagged();
  // More lines than the list shows at once.
  for (let line = 0; line < 14; line += 1) await postDm(ivan, dmId, '第 ' + String(line) + ' 則 ' + tag);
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
  const row = sidebar(bob).locator('[data-section="dms"]').getByTitle('Ivan', { exact: true });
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
