import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { kbApiPaths, kbSourceList, kbTree } from '@brain-ripple/contracts/kb';
import { fromMore, sidebar, signInHere } from './nav.ts';

// The service's answers are stand-ins here, checked against the contracts. That the service tells the right people the
// right numbers, and sends no path for a personal folder, is tested with the database in kb-level-ceiling.integration.ts.
const sourceId = 'kbs_e2e_held_documents';
const mine = '範例個人';
const team = '範例專案';
const at = '2026-01-05T02:00:00.000Z';
/** A held document. The stand-ins carry it where the contracts have no field for it; no screen may show it. */
const withheld = { title: '範例加薪草稿', path: mine + '/範例加薪草稿.md' };
const wide = { width: 1280, height: 800 };
const narrow = { width: 390, height: 780 };

const picture = (name: string) => ({ path: test.info().outputPath(name + '.png') });
const overflow = (box: Locator) => box.evaluate(element => element.scrollWidth - element.clientWidth);

async function expectNothingCutOff(page: Page, box: Locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
  expect(await overflow(page.locator('.main')), 'the content is wider than the screen').toBeLessThanOrEqual(0);
  expect(await overflow(box), 'the text is wider than its box').toBeLessThanOrEqual(0);
}

async function signIn(page: Page, who: string) {
  await page.setViewportSize(wide);
  await page.goto('/?as=' + who);
  await signInHere(page);
}

async function openKnowledge(page: Page, tree: { items: unknown[]; own_held?: unknown[] }) {
  kbTree.parse(tree);
  await page.route(url => url.pathname === kbApiPaths.tree, route => route.fulfill({ json: tree }));
  await fromMore(page, '知識庫');
  await sidebar(page).locator('.sidebar-nav').getByRole('button', { name: '知識庫', exact: true }).click();
  await expect(page.getByRole('heading', { name: '知識庫', level: 1 })).toBeVisible();
}

const ownHeld = [
  { data_level: 'confidential', doc_count: 1, ...withheld },
  { data_level: 'secret', doc_count: 2, ...withheld },
];
const ownHeldText = '你的個人空間有 3 份文件高於這個空間的等級上限（機密 1 份、極機密 2 份），現在沒有人能讀，包括你自己。 '
  + '請核心圈提高你的層級或這個空間的上限。沒有寫等級的文件會當成「機密」。';

test('the owner of a personal folder is told how many are held, above the documents left to read', async ({ page }) => {
  await signIn(page, 'carol');
  const left = { title: '範例讀書筆記', path: mine + '/範例讀書筆記.md' };
  await openKnowledge(page, {
    items: [{ source_id: sourceId, space: mine, docs: [{
      id: 'kbd_e2e_held_left', source_id: sourceId, space: mine, ...left, data_level: 'internal', archived: false,
      commit: 'a'.repeat(40), updated_at: at,
    }] }],
    own_held: ownHeld,
  });
  const knowledge = page.locator('.kb-page');
  const note = knowledge.getByRole('note');
  for (const [size, name] of [[wide, 'held-own-some-wide'], [narrow, 'held-own-some-narrow']] as const) {
    await page.setViewportSize(size);
    await expect(note).toBeVisible();
    await expect(note).toHaveText(ownHeldText);
    // The list is there and prints a path, so a held document in it would be seen.
    await expect(knowledge.locator('.kb-doc-row')).toHaveCount(1);
    await expect(knowledge.getByRole('link', { name: left.title, exact: true })).toBeVisible();
    await expect(knowledge.locator('.kb-doc-row')).toContainText(left.path);
    await expect(knowledge).not.toContainText(withheld.title);
    await expect(knowledge).not.toContainText(withheld.path);
    await expect(page.getByRole('region', { name: '來源' })).toHaveCount(0);
    if (size === narrow) await expectNothingCutOff(page, note);
    await page.screenshot(picture(name));
  }
});

test('the owner of a personal folder is told how many are held when nothing is left to read', async ({ page }) => {
  await signIn(page, 'carol');
  await openKnowledge(page, { items: [], own_held: ownHeld });
  const knowledge = page.locator('.kb-page');
  const note = knowledge.getByRole('note');
  for (const [size, name] of [[wide, 'held-own-only-wide'], [narrow, 'held-own-only-narrow']] as const) {
    await page.setViewportSize(size);
    await expect(note).toBeVisible();
    await expect(note).toHaveText(ownHeldText);
    await expect(knowledge.getByText('目前沒有你能閱讀的知識文件。', { exact: true })).toBeVisible();
    await expect(knowledge).not.toContainText(withheld.title);
    await expect(knowledge).not.toContainText('.md');
    if (size === narrow) await expectNothingCutOff(page, note);
    await page.screenshot(picture(name));
  }
});

test('the sources page lists held documents by path for a project folder, by number and level for a personal one', async ({ page }) => {
  await signIn(page, 'alice');
  const me = meView.parse(await (await page.request.get('/api/me')).json());
  const paths = [team + '/範例報價.md', team + '/範例時程.md'];
  // The page prints whatever paths it is sent. That a personal folder comes without any is the service's promise, so the
  // stand-in keeps it; the document's name is in a field the contract does not have.
  const sources = { items: [{
    id: sourceId, name: '範例筆記', repo: 'belltech/e2e-fake-vault', branch: 'main', sync_user_id: me.user_id,
    interval_minutes: 60, status: 'idle', head_commit: null, last_synced_at: null, last_error: null,
    web_url: 'https://github.com/belltech/e2e-fake-vault', created_at: at,
    held_folders: [
      { folder: team, personal: false, doc_count: 2, levels: [], paths },
      { folder: mine, personal: true, doc_count: 3, title: withheld.title, paths: [],
        levels: [{ data_level: 'confidential', doc_count: 1 }, { data_level: 'secret', doc_count: 2 }] },
    ],
  }] };
  kbSourceList.parse(sources);
  await page.route(url => url.pathname === kbApiPaths.sources, route => route.fulfill({ json: sources }));
  await page.route(url => url.pathname === kbApiPaths.sourceRuns(sourceId), route => route.fulfill({ json: { items: [] } }));
  await openKnowledge(page, { items: [] });

  const panel = page.getByRole('region', { name: '來源' });
  const held = panel.locator('.kb-held');
  const rows = panel.locator('.kb-held > ul > li');
  const shown = panel.locator('.kb-held > ul > li > ul > li');
  await expect(held.locator('summary')).toHaveText('5 份文件高於空間的等級上限，現在沒有人能讀');
  await expect(shown.first()).toBeHidden();
  await held.locator('summary').click();
  // Tall enough for the whole list between the two bars of the phone layout.
  for (const [size, name] of [[wide, 'held-folders-wide'], [{ ...narrow, height: 1400 }, 'held-folders-narrow']] as const) {
    await page.setViewportSize(size);
    await expect(held.locator('summary')).toBeVisible();
    await expect(held.locator('p')).toHaveText('把空間的上限調高，或在來源把文件的等級改低再同步一次，就會放行。沒有寫等級的文件會當成「機密」。 '
      + '專案的等級調高之後，要再存一次這個資料夾的空間設定才會放行。'
      + '個人空間不同：只列份數和等級，要提高本人的層級或那個空間的上限，在來源改低不一定會放行。 '
      + '主人離開期間扣住的文件，調低等級也不會放回，要等本人回來。');
    await expect(held.locator('p')).toBeVisible();
    // The list is open: the project folder's paths are on the screen.
    await expect(shown).toHaveText(paths);
    await expect(shown.first()).toBeVisible();
    await expect(shown.last()).toBeVisible();
    await expect(rows).toHaveText([team + '：2 份' + paths.join(''), mine + '：機密 1 份、極機密 2 份']);
    await expect(rows.last()).toBeVisible();
    await expect(rows.last()).not.toContainText(/\.md|\//);
    await expect(panel).not.toContainText(withheld.title);
    if (size.width === narrow.width) await expectNothingCutOff(page, held);
    await panel.scrollIntoViewIfNeeded();
    await panel.screenshot(picture(name));
  }
});
