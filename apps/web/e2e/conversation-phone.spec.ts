import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { category, sidebar } from './nav.ts';
import {
  closeContexts, go, openDm, opened, post, postDm, room, signal, signIn, slow, tagged, thread, userId, write,
} from './s6p-95-shared.ts';

test.afterEach(closeContexts);

const phone = { width: 390, height: 844 };
const line = (index: number, tag: string) => '第 ' + String(index) + ' 則 ' + tag;
const box = (page: Page) => page.getByRole('textbox', { name: '訊息', exact: true });

/** A channel of this test only. Opening one counts as creating (10 a minute per person): on a 429 this waits, at most 65 s. */
async function newChannel(alice: Page, bob: Page, name: string) {
  const created = await write(alice, 'post', '/api/channels', { name, visibility: 'private', member_ids: [await userId(bob)] }, 65_000);
  expect(created.status()).toBe(201);
  return channelRecord.parse(await created.json());
}

/** Opens the conversation, leaves it and opens it again: whatever others wrote there before is read by then. */
async function reopen(page: Page, hash: string, newest: string) {
  await go(page, hash);
  await expect(thread(page).getByText(newest)).toBeVisible(slow);
  await opened(page);
  await go(page, '#/');
  await expect(thread(page)).toHaveCount(0);
  await go(page, hash);
  await expect(thread(page).getByText(newest)).toBeVisible(slow);
}

/** The newest line is whole on the screen, above the box to write in, and the oldest one is not on it. */
async function atNewest(page: Page, newest: string, oldest: string) {
  await opened(page);
  await expect(thread(page).getByText(newest)).toBeInViewport({ ratio: 1 });
  await expect(thread(page).getByText(oldest)).not.toBeInViewport();
  await expect(box(page)).toBeInViewport({ ratio: 1 });
  const [text, input] = await Promise.all([thread(page).getByText(newest).boundingBox(), box(page).boundingBox()]);
  if (!text || !input) throw new Error('the newest line or the box has no place on the screen');
  expect(text.y + text.height, 'the box to write in lies over the newest line').toBeLessThanOrEqual(input.y);
}

test('頻道（窄畫面）：全部讀過的頻道打開時停在最新的訊息；往上看舊訊息時來了新訊息，畫面不會被拉走', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  await alice.setViewportSize(phone);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '窄畫面-' + tag;
  // More lines than the screen shows at once.
  for (let index = 0; index < 14; index += 1) await post(alice, channel.id, topic, line(index, tag));

  await reopen(alice, '#/channel/' + channel.id, line(13, tag));
  await atNewest(alice, line(13, tag), line(0, tag));
  await alice.screenshot({ path: test.info().outputPath('channel-phone-newest.png') });

  const oldest = thread(alice).getByText(line(0, tag));
  await oldest.scrollIntoViewIfNeeded();
  await expect(oldest).toBeInViewport({ ratio: 1 });
  await post(bob, channel.id, topic, line(14, tag));
  await expect(thread(alice).getByText(line(14, tag))).toBeVisible(slow);
  await expect(oldest).toBeInViewport({ ratio: 1 });
  await expect(thread(alice).getByText(line(14, tag))).not.toBeInViewport();
});

test('私訊（窄畫面）：全部讀過的私訊打開時停在最新的訊息', async ({ browser }) => {
  // No other test writes between Ivan and Frank, so what this one wrote last stays the newest line.
  const [ivan, frank] = await Promise.all([signIn(browser, 'ivan'), signIn(browser, 'frank')]);
  await ivan.setViewportSize(phone);
  const dmId = await openDm(ivan, frank);
  const tag = tagged();
  for (let index = 0; index < 14; index += 1) await postDm(ivan, dmId, line(index, tag));

  await reopen(ivan, '#/dm/' + dmId, line(13, tag));
  await atNewest(ivan, line(13, tag), line(0, tag));
  await ivan.screenshot({ path: test.info().outputPath('dm-phone-newest.png') });
});

test('頻道（窄畫面）：回報已讀還在路上時離開再回來，畫面停在最新的訊息，不是最上面', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  await bob.setViewportSize(phone);
  const tag = tagged();
  // Tests in other files run at the same time, some signed in as Bob too, and a read from any of his pages clears the
  // count on all of them. 「訊息」 opens the first channel by name on a page that opened none before: a name that goes on
  // where another one ends sorts after it, so `channel` is never the one another page of his opens.
  const first = await newChannel(alice, bob, '窄畫面 ' + tag);
  const channel = await newChannel(alice, bob, first.name + ' 之後');
  const topic = '窄畫面還沒回報完-' + tag;
  // More lines than the list shows at once.
  for (let index = 0; index < 14; index += 1) await post(alice, channel.id, topic, line(index, tag));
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
  await expect(thread(bob).getByText(line(13, tag))).toBeVisible(slow);
  await reported.promise;
  await go(bob, '#/');
  await expect(thread(bob)).toHaveCount(0);

  await category(bob, '訊息');
  // The list still has the count from before the read: the answer has not come.
  await expect(row.getByLabel(/ 則未讀$/)).toBeVisible(slow);
  await row.click();
  await expect(row).toBeHidden();
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  await expect(thread(bob).getByText(line(13, tag))).toBeInViewport();
  await expect(thread(bob).getByText(line(0, tag))).not.toBeInViewport();
  await bob.screenshot({ path: test.info().outputPath('channel-read-in-flight-narrow.png') });

  open = true;
  gate.resolve();
  // Open the list again: closed, it shows no count whatever the answer was.
  await category(bob, '訊息');
  await expect(row).toBeVisible();
  await expect(row.getByLabel(/ 則未讀$/)).toHaveCount(0, slow);
});
