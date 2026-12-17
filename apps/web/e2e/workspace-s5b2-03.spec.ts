import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { dmRecord } from '@brain-ripple/contracts/chat';
import type { Browser } from '@playwright/test';

import { category, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';

async function signedIn(browser: Browser, person: string) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/?as=' + person);
  await signInHere(page);
  return { page, id: meView.parse(await readSynced(page, '/api/me')).user_id };
}

test(' 別人把我拉進三人群組：打開後標題和左欄都先寫 3 人，再列出另外兩人', async ({ browser }) => {
  const alice = await signedIn(browser, 'alice');
  const bob = await signedIn(browser, 'bob');
  const carol = await signedIn(browser, 'carol');
  const opened = await carol.page.request.post('/api/dms', {
    headers: { origin: new URL(carol.page.url()).origin }, data: { user_ids: [alice.id, bob.id] },
  });
  expect(opened.ok(), 'POST /api/dms ' + String(opened.status())).toBe(true);
  const group = dmRecord.parse(await opened.json());

  await alice.page.reload();
  await category(alice.page, '訊息');
  const others = '（3 人）(Bob、Carol|Carol、Bob)';
  await sidebar(alice.page).getByRole('button', { name: new RegExp('^' + others) }).click();
  await expect(alice.page).toHaveURL(new RegExp('#/dm/' + group.id));
  await expect(alice.page.getByRole('heading', { level: 1, name: new RegExp('^私訊：' + others + '$') })).toBeVisible();
  await Promise.all([alice, bob, carol].map(person => person.page.context().close()));
});
