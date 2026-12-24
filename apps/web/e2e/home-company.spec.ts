import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { column, folderCard, home, homeNumber, invite, phone, picture, revoke, signIn, signOutAll, waitingFolders } from './home-company-fixtures.ts';

// The company's cards on the home page for an admin (Alice, core): new folders that wait, under 要你處理, and the
// invitations she sent that nobody has used yet, under 等待中. The manager's and colleague's view is in members-home.spec.ts.

test.afterEach(signOutAll);

test('管理員：新資料夾合成一張卡，算進首頁數字，按下去到資料夾設定；自己發的邀請在等待中，可以複製連結', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await alice.setViewportSize({ width: 1280, height: 900 });
  const state = { folders: ['薪資表', '產品規格', '行銷素材', '法務合約'] };
  await waitingFolders(alice, state);
  const mine = await invite(alice);
  try {
    await home(alice);
    const card = folderCard(alice);
    await expect(card).toBeVisible();
    await expect(card).toContainText('公司');
    await expect(card.getByRole('heading')).toHaveText('4 個新資料夾，誰可以看？');
    await expect(card).toContainText('「薪資表」、「產品規格」、「行銷素材」 等 4 個。設定好之前，連管理員也讀不到。');
    await expect(column(alice, '要你處理')).toContainText('4 個新資料夾');
    // One card for all four folders: it adds one to the number, not four.
    const withCard = await homeNumber(alice);
    expect(withCard).toBeGreaterThanOrEqual(1);

    const waiting = column(alice, '等待中').getByRole('article', { name: '還沒加入：' + mine.email });
    await expect(waiting).toContainText(mine.email + ' 還沒加入');
    await expect(waiting).toContainText('公司');
    await expect(waiting).toContainText('你發的邀請・連結到');
    await expect(waiting.getByRole('button', { name: '複製連結' })).toBeVisible();
    // Other tests leave approval and draft cards above it: a window tall enough for both cards, each wholly in view.
    // Wholly: 99% or more, since a card's height in sub-pixels can round to just under the full ratio.
    const wholly = 0.99;
    await alice.setViewportSize({ width: 1280, height: 1600 });
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeInViewport({ ratio: wholly });
    await expect(waiting).toBeInViewport({ ratio: wholly });
    await picture(alice, 'home-company-admin-wide');
    await phone(alice, '要你處理');
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeInViewport({ ratio: wholly });
    await picture(alice, 'home-company-admin-narrow');
    await phone(alice, '等待中');
    await waiting.scrollIntoViewIfNeeded();
    await expect(waiting).toBeInViewport({ ratio: wholly });
    await picture(alice, 'home-company-admin-invites-narrow');

    await alice.setViewportSize({ width: 1280, height: 900 });
    await column(alice, '要你處理').scrollIntoViewIfNeeded();
    await card.getByRole('button', { name: '去設定' }).click();
    await expect(alice).toHaveURL(/#\/kb$/);
  } finally {
    await revoke(alice, mine.id);
  }
});

/**
 * Reads the home number while the card shows, makes the card go and expects exactly one less. Other tests sign in as
 * Alice too and can add or settle her cards at any moment, so when the number moved for another reason the whole round
 * is done again; the difference each round expects stays exactly one.
 */
async function oneLess(page: Page, round: (attempt: number) => Promise<{ hide: () => Promise<void> }>) {
  let attempt = 0;
  await expect(async () => {
    const { hide } = await round(attempt++);
    const before = await homeNumber(page);
    await hide();
    await expect.poll(() => homeNumber(page), { timeout: 3000 }).toBe(before - 1);
  }).toPass({ timeout: 30_000 });
}

test('管理員：別人設定好了，回到頁面時卡片就不見；「晚點」只藏這幾個資料夾，有新的又會出現', async ({ browser }) => {
  test.setTimeout(120_000);
  const alice = await signIn(browser, 'alice');
  const state = { folders: ['薪資表', '產品規格'] };
  await waitingFolders(alice, state);
  await home(alice);
  const card = folderCard(alice);
  // Coming back is noticed at most once a second, so come back again until it is read.
  const comeBackUntil = async (count: number) => {
    await expect(async () => {
      await alice.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await expect(card).toHaveCount(count, { timeout: 1500 });
    }).toPass({ timeout: 10_000 });
  };

  // Someone else set them up meanwhile: back on the page, the card is gone and the number is one less.
  await oneLess(alice, async () => {
    state.folders = ['薪資表', '產品規格'];
    await comeBackUntil(1);
    await expect(card.getByRole('heading')).toHaveText('2 個新資料夾，誰可以看？');
    return { hide: async () => { state.folders = []; await comeBackUntil(0); } };
  });

  // 「晚點」 hides the card for these folders, also after a reload; a new folder brings it back. A round that is done
  // again adds a folder, because the folders of the round before stay hidden.
  await oneLess(alice, async attempt => {
    state.folders = ['薪資表', ...Array.from({ length: attempt }, (_, index) => `暫存-${String(index + 1)}`)];
    await comeBackUntil(1);
    await expect(card.getByRole('heading')).toHaveText(`${String(state.folders.length)} 個新資料夾，誰可以看？`);
    return { hide: async () => { await card.getByRole('button', { name: '晚點' }).click(); await expect(card).toHaveCount(0); } };
  });
  await alice.reload();
  await expect(column(alice, '要你處理')).toBeVisible();
  await expect(card).toHaveCount(0);
  state.folders = ['薪資表', '新專案'];
  await alice.reload();
  await expect(card.getByRole('heading')).toHaveText('2 個新資料夾，誰可以看？');
  // What 「晚點」 keeps on the device does not name the folders.
  const kept = await alice.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('br-home-later-folders:')));
  expect(kept.length).toBe(1);
  expect(JSON.stringify(kept)).not.toMatch(/薪資表|新專案|暫存/);
});

test('管理員：讀不到等設定的資料夾時，說讀不到，不說沒有要你處理的事', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await waitingFolders(alice, { folders: [], fail: true });
  await home(alice);
  const needsMe = column(alice, '要你處理');
  await expect(needsMe.getByRole('alert')).toContainText('讀不到等設定的資料夾。');
  await expect(needsMe).not.toContainText('目前沒有要你處理的事。');
  await expect(folderCard(alice)).toHaveCount(0);
});
