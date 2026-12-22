import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { closeContexts, dmWith, go, opened, post, postDm, room, signIn, slow, tagged, thread } from './s6p-95-shared.ts';

test.afterEach(closeContexts);

const phone = { width: 390, height: 844 };
const line = (index: number, tag: string) => '第 ' + String(index) + ' 則 ' + tag;
const box = (page: Page) => page.getByRole('textbox', { name: '訊息', exact: true });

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
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  await alice.setViewportSize(phone);
  const dmId = await dmWith(alice, bob);
  const tag = tagged();
  for (let index = 0; index < 14; index += 1) await postDm(alice, dmId, line(index, tag));

  await reopen(alice, '#/dm/' + dmId, line(13, tag));
  await atNewest(alice, line(13, tag), line(0, tag));
  await alice.screenshot({ path: test.info().outputPath('dm-phone-newest.png') });
});
