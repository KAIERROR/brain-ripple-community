import { expect, test } from '@playwright/test';
import type { Browser } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { meView } from '@brain-ripple/contracts/auth';
import { category, channelMore, messageAdd, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';

async function signIn(browser: Browser, who: string) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  await category(page, '訊息');
  return page;
}

test('頻道標題旁的人數：別人加入後，再打開頻道看到新的人數', async ({ browser }) => {
  const name = '人數 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  await expect(alice.getByText('1 人', { exact: true })).toBeVisible();

  const bob = await signIn(browser, 'bob');
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + name }).click();
  await expect(bob.getByText('2 人', { exact: true })).toBeVisible();

  // 首頁 does not read the channel list, so only opening the channel again can bring the new count.
  await category(alice, '首頁');
  await expect(alice.getByRole('heading', { name: '# ' + name })).toHaveCount(0);
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: '# ' + name }).click();
  await expect(alice.getByText('2 人', { exact: true })).toBeVisible();
  await alice.context().close();
  await bob.context().close();
});

test('已封存的專案頻道：標題旁有人數，「⋯」裡沒有「邀同事」', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  const headers = { origin: new URL(page.url()).origin };
  const made = await page.request.post('/api/org-units', { headers,
    data: { kind: 'project', name: '封存 ' + Math.random().toString(36).slice(2, 8) } });
  expect(made.ok()).toBe(true);
  const unit = await made.json() as { id: string; channel_id: string };
  const open = async () => {
    await page.goto('/#/channel/' + encodeURIComponent(unit.channel_id));
    await page.reload();
    await expect(page.getByText(/^\d+ 人$/)).toBeVisible();
  };
  const invite = page.getByRole('group', { name: '頻道的更多選項' }).getByRole('button', { name: '邀同事' });
  await open();
  await expect((await channelMore(page)).getByRole('button', { name: '邀同事' })).toBeVisible();
  const closed = await page.request.patch('/api/org-units/' + encodeURIComponent(unit.id), { headers, data: { archived: true } });
  expect(closed.ok()).toBe(true);
  await open();
  await expect(page.getByText('這個專案已封存，不能再發訊息。')).toBeVisible();
  await channelMore(page);
  await expect(invite).toHaveCount(0);
  await page.context().close();
});

test('「邀同事」只給有邀請權的人：同一個公開頻道，內圈在「⋯」裡看得到，外圈只看到人數', async ({ browser }) => {
  const name = '誰能邀 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  const join = async (who: string) => {
    const page = await signIn(browser, who);
    const invites = meView.parse(await readSynced(page, agentApiPaths.me)).permissions?.invite;
    await (await messageAdd(page)).getByRole('button', { name: '瀏覽公開頻道' }).click();
    await page.getByRole('button', { name: '加入 ' + name }).click();
    await expect(page.getByText(/^\d+ 人$/)).toBeVisible();
    // The 「⋯」 is open before either check, so a missing 邀同事 is missing from the open list, not hidden in a closed one.
    return { page, invites, button: (await channelMore(page)).getByRole('button', { name: '邀同事' }) };
  };
  const bob = await join('bob');
  expect(bob.invites).toContain('outer');
  await expect(bob.button).toBeVisible();
  const carol = await join('carol');
  expect(carol.invites).toEqual([]);
  await expect(carol.button).toHaveCount(0);
  await Promise.all([alice, bob.page, carol.page].map(page => page.context().close()));
});
