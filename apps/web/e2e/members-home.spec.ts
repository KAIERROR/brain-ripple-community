import { expect, test } from '@playwright/test';

import { column, folderCard, home, invite, phone, picture, revoke, signIn, signOutAll, waitingFolders } from './home-company-fixtures.ts';

// What each tier sees of the company on the home page. Bob is inner (a manager): only his own invitations, without the
// company tag, and no folder card. Carol is outer (a colleague): neither, and no pointer to work she may not claim.

test.afterEach(signOutAll);

test('主管：沒有新資料夾的卡，只看到自己發的邀請；同事：沒有公司的卡，也不提可以認領的工作', async ({ browser }) => {
  const [alice, bob, carol] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob'), signIn(browser, 'carol')]);
  for (const page of [bob, carol]) await page.setViewportSize({ width: 1280, height: 900 });
  // Even if the list of folders were there for them, it is not asked for.
  const [bobAsked, carolAsked] = [await waitingFolders(bob, { folders: ['薪資表'] }), await waitingFolders(carol, { folders: ['薪資表'] })];
  const [bobs, alices] = [await invite(bob), await invite(alice)];
  try {
    await home(bob);
    const waiting = column(bob, '等待中');
    const card = waiting.getByRole('article', { name: '還沒加入：' + bobs.email });
    await expect(card).toContainText(bobs.email + ' 還沒加入');
    await expect(card).toContainText('你發的邀請・連結到');
    await expect(card).not.toContainText('公司');
    await expect(card.getByRole('button', { name: '複製連結' })).toBeVisible();
    await expect(waiting).not.toContainText(alices.email);
    await expect(folderCard(bob)).toHaveCount(0);
    expect(bobAsked).toEqual([]);
    await picture(bob, 'home-company-manager-wide');
    await phone(bob, '等待中');
    await expect(card).toBeVisible();
    await picture(bob, 'home-company-manager-narrow');

    await home(carol);
    await expect(column(carol, '進行中')).toBeVisible();
    // Only once every column has read: before that, no card and no 可以認領的工作 prove nothing.
    await expect(carol.getByText('正在讀取…')).toHaveCount(0);
    await expect(carol.getByRole('article', { name: /^(公司：|還沒加入：)/ })).toHaveCount(0);
    await expect(carol.getByText(/可以認領的工作/)).toHaveCount(0);
    expect(carolAsked).toEqual([]);
    await picture(carol, 'home-company-colleague-wide');
    await phone(carol, '等待中');
    await expect(carol.getByRole('article', { name: /^還沒加入：/ })).toHaveCount(0);
    await picture(carol, 'home-company-colleague-narrow');
  } finally {
    await revoke(bob, bobs.id);
    await revoke(alice, alices.id);
  }
});
