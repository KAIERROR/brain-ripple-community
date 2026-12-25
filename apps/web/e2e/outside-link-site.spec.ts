import { expect, test } from '@playwright/test';
import { kbApiPaths, kbDocDetail } from '@brain-ripple/contracts/kb';
import { signInHere } from './nav.ts';

// The document is a stand-in, checked against the contract. No link is opened: every site here is made up.
const docId = 'kbd_e2e_outside_links';
const longSite = 'a-long-made-up-name-that-does-not-fit-on-one-line-of-a-phone.other.example';
const doc = kbDocDetail.parse({
  id: docId, source_id: 'kbs_e2e_outside_links', space: '範例專案', path: '範例專案/範例連結.md', title: '範例連結',
  data_level: 'internal', archived: false, commit: 'a'.repeat(40), updated_at: '2026-01-05T02:00:00.000Z',
  body: [
    '假資料：[公司首頁](https://other.example/) 的說明。',
    '假資料：[https://other.example/](https://other.example/)',
    '假資料：[名字很長的網站](https://' + longSite + '/)',
  ].join('\n\n'),
  headings: [], links: [], backlinks: [],
  web_url: 'https://github.com/belltech/e2e-fake-vault', obsidian_url: 'obsidian://open?vault=e2e-fake-vault&file=x',
});

test('a document shows the site of a link after its words, and nothing after a link that shows its own address', async ({ page }) => {
  await page.route(url => url.pathname === kbApiPaths.doc(docId), route => route.fulfill({ json: doc }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?as=alice');
  await signInHere(page);
  await page.goto('/#/kb-doc/' + docId);
  const lines = page.locator('.kb-body > p');
  const sites = page.locator('.kb-body .link-site');
  for (const [name, width, height] of [['wide', 1280, 800], ['narrow', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(lines).toHaveText([
      '假資料：公司首頁（other.example） 的說明。',
      '假資料：https://other.example/',
      '假資料：名字很長的網站（' + longSite + '）',
    ]);
    await expect(sites).toHaveText(['（other.example）', '（' + longSite + '）']);
    await expect(lines.getByRole('link', { name: '公司首頁', exact: true })).toHaveAttribute('href', 'https://other.example/');
    // All three are in the picture, and none is wider than its column.
    await lines.first().scrollIntoViewIfNeeded();
    for (const line of await lines.all()) {
      await expect(line).toBeInViewport({ ratio: 1 });
      expect(await line.evaluate(node => node.scrollWidth - node.clientWidth), name).toBeLessThanOrEqual(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), name).toBeLessThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath('document-link-site-' + name + '.png') });
  }
});
