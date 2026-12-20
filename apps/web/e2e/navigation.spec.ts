import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { category, fromMore, moreList, named, openWork, rail, sidebar, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const shot = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(name + '.png') }); };
const onRail = (page: Page) => rail(page).locator('.rail-pins > button:visible .rail-label');
const inMore = (page: Page) => moreList(page).locator('.nav-item .label');
const pin = (page: Page, label: string) => moreList(page).getByRole('button', { name: '釘選到左側：' + label });
const unpin = (page: Page, label: string) => moreList(page).getByRole('button', { name: '已釘選：' + label + '，再按一次拿掉', exact: true });

/** The page with made-up data: its pins are in this browser context only. Signing in happens on the main page. */
async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await expect(rail(page)).toBeVisible();
}

const screens = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
] as const;

/** Each row of 「更多」 with the note under its name, the address and the heading of the page it opens. */
const entries = [
  { label: '排程', note: '時間到自動做的事', hash: '#/schedules', heading: '排程' },
  { label: '知識庫', note: '公司的文件和知識', hash: '#/kb', heading: '知識庫' },
  { label: '資料表', note: '一起填、一起查的表格', hash: '#/tables', heading: '資料表' },
  { label: '技能庫', note: 'Agent 會的做法', hash: '#/skills', heading: '我的技能' },
  { label: '決策紀錄', note: '做過的決定和原因', hash: '#/decisions', heading: '決策紀錄' },
];

for (const { name, viewport } of screens) {
  test.describe(name, () => {
    test.use({ viewport });

    test(`${name}: four entries on the bar, the other pages open from 「更多」`, async ({ page }) => {
      await openMock(page);
      await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
      await shot(page, name + '-home');

      await category(page, '更多');
      await expect(inMore(page)).toHaveText(entries.map(entry => entry.label));
      await shot(page, name + '-more');
      for (const { label, hash, heading } of entries) {
        await fromMore(page, label);
        await expect.poll(() => page.evaluate(() => location.hash)).toBe(hash);
        await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
        await expect(moreList(page)).toHaveCount(0);
        await shot(page, name + '-open-' + hash.slice(2));
      }
    });

    test(`${name}: the bar and 「更多」 have names, list structure and enough contrast, with and without pins`, async ({ page }) => {
      await openMock(page);
      const problems = async () => (await new AxeBuilder({ page }).include('.nav-shell')
        .withRules(['color-contrast', 'button-name', 'list', 'listitem']).analyze())
        .violations.flatMap(violation => violation.nodes.map(node => `${violation.id} ${node.target.join(' ')}`));
      await category(page, '更多');
      await expect(moreList(page)).toBeVisible();
      expect(await problems()).toEqual([]);
      await pin(page, '知識庫').click();
      await expect(unpin(page, '知識庫')).toBeVisible();
      expect(await problems()).toEqual([]);
      await shot(page, name + '-accessibility');
    });

    test(`${name}: the page one is on keeps its colours while the pointer is still on it`, async ({ page }) => {
      // No fading between colours, so what is read is what is shown.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await openMock(page);
      const messages = rail(page).getByRole('button', { name: named('訊息') });
      const colours = () => messages.evaluate(button => { const style = getComputedStyle(button); return [style.color, style.backgroundColor]; });
      // After the click the pointer stays on 訊息, as a finger's tap leaves it on a phone.
      await category(page, '訊息');
      await expect(messages).toHaveAttribute('aria-current', 'page');
      const pointed = await colours();
      await page.mouse.move(viewport.width - 5, viewport.height / 2);
      await expect.poll(colours).toEqual(pointed);
      await shot(page, name + '-current-page-lit');
    });
  });
}

test('desktop: pinned ones sit between 訊息 and 更多, can be reordered and unpinned, and survive a reload', async ({ page }) => {
  await openMock(page);
  await category(page, '更多');
  // Nothing else has a pin: not the fixed three, not 技能庫 or 決策紀錄.
  await expect(moreList(page).getByRole('button', { name: /^釘選到左側：/ })).toHaveCount(3);
  await pin(page, '知識庫').click();
  await pin(page, '排程').click();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '知識庫', '排程', '更多']);
  await moreList(page).getByRole('button', { name: '上移：排程' }).click();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '排程', '知識庫', '更多']);
  await shot(page, 'desktop-pinned');
  await page.reload();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '排程', '知識庫', '更多']);
  await category(page, '知識庫');
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/kb');

  await category(page, '更多');
  await unpin(page, '排程').click();
  await unpin(page, '知識庫').click();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
  await page.reload();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
  await shot(page, 'desktop-unpinned');
});

test.describe('phone pins', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('phone: pinned ones go to the top of 「更多」, the bottom bar keeps its four entries', async ({ page }) => {
    await openMock(page);
    await category(page, '更多');
    await pin(page, '知識庫').click();
    await expect(inMore(page)).toHaveText(['知識庫', '排程', '資料表', '技能庫', '決策紀錄']);
    await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
    await shot(page, 'phone-pinned');
    await page.reload();
    await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
    await category(page, '更多');
    await expect(inMore(page)).toHaveText(['知識庫', '排程', '資料表', '技能庫', '決策紀錄']);
    await unpin(page, '知識庫').click();
    await expect(inMore(page)).toHaveText(['排程', '知識庫', '資料表', '技能庫', '決策紀錄']);
    await shot(page, 'phone-unpinned');
  });
});

for (const { name, viewport, touch } of [
  { name: 'wide column', viewport: { width: 1440, height: 900 }, touch: false },
  { name: 'narrow column', viewport: { width: 1200, height: 900 }, touch: false },
  { name: 'phone', viewport: { width: 390, height: 844 }, touch: true },
  { name: 'small phone', viewport: { width: 320, height: 700 }, touch: true },
]) {
  test(`「更多」, ${name}: every row shows its note and pin button in full, apart from the next row`, async ({ page }) => {
    await openMock(page);
    await page.setViewportSize(viewport);
    await category(page, '更多');
    const list = moreList(page);
    for (const { label, note } of entries) {
      const row = list.getByRole('button', { name: named(label) });
      await expect(row).toHaveAccessibleDescription(note);
      await expect(row.getByText(note, { exact: true })).toBeVisible();
    }
    await expect(pin(page, '知識庫')).toHaveText('釘選');
    await pin(page, '知識庫').click();
    await pin(page, '排程').click();
    await expect(unpin(page, '知識庫')).toHaveText('已釘選');
    await expect(unpin(page, '排程')).toHaveText('已釘選');

    const problems = await list.evaluate((element, minimum) => {
      const outer = element.getBoundingClientRect();
      const found: string[] = [];
      for (const row of element.querySelectorAll('li')) {
        const area = row.getBoundingClientRect();
        const next = row.nextElementSibling;
        if (next && parseFloat(getComputedStyle(next).borderTopWidth) < 1) found.push(`${row.innerText}: no line before the next row`);
        const buttons = [...row.querySelectorAll('button')];
        const boxes = buttons.map(button => button.getBoundingClientRect());
        buttons.forEach((button, index) => {
          const box = boxes[index];
          if (!box) return;
          const what = button.getAttribute('aria-label') ?? button.innerText;
          if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5) found.push(`${what}: outside the list`);
          if (box.top < area.top - 0.5 || box.bottom > area.bottom + 0.5) found.push(`${what}: outside its row`);
          if (box.height < minimum - 0.5) found.push(`${what}: ${String(box.height)}px high`);
          for (const part of [button, ...button.querySelectorAll('.label, .more-note')]) {
            if (part.scrollWidth > part.clientWidth + 1 && part.clientWidth > 0) found.push(`${what}: text is cut off`);
          }
          for (const other of boxes.slice(index + 1)) {
            if (box.left < other.right - 0.5 && other.left < box.right - 0.5 && box.top < other.bottom - 0.5 && other.top < box.bottom - 0.5) {
              found.push(`${what}: overlaps another button`);
            }
          }
        });
      }
      return found;
    }, touch ? 44 : 0);
    expect(problems).toEqual([]);
    await shot(page, 'more-' + name.replace(' ', '-'));
  });
}

test('earlier addresses still open directly', async ({ page }) => {
  // Nine full loads of the app.
  test.info().setTimeout(test.info().timeout + 35_000);
  await openMock(page);
  const addresses = [
    ...entries,
    { hash: '#/work-items', heading: '我負責的工作項' },
    { hash: '#/work-items/claimable', heading: '可領取的工作項' },
    { hash: '#/graph', heading: '工作圖檢視' },
    { hash: '#/browse', heading: '公開頻道' },
  ];
  for (const { hash, heading } of addresses) {
    await page.goto(configUrl('mockUrl') + hash);
    await page.reload();
    await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
    expect(await page.evaluate(() => location.hash)).toBe(hash);
  }
  await shot(page, 'earlier-address');
});

test('工作 is on the home page; who pinned it keeps it on the rail with its number, until it is unpinned', async ({ page }) => {
  await page.goto('/?as=judy');
  await signInHere(page);
  await openWork(page);
  // Its pages belong to 首頁 on the rail, and 「更多」 neither lists nor counts it.
  await expect(rail(page).getByRole('button', { name: named('首頁') })).toHaveAttribute('aria-current', 'page');
  const title = '選單數字-' + crypto.randomUUID().slice(0, 8);
  await page.getByRole('button', { name: '新增工作項' }).click();
  await page.getByRole('form', { name: '新增工作項' }).getByLabel('標題').fill(title);
  await page.getByRole('button', { name: '建立工作項' }).click();
  await expect(page.getByRole('row').filter({ hasText: title })).toBeVisible();
  await category(page, '更多');
  await expect(inMore(page)).toHaveText(['排程', '知識庫', '資料表', '技能庫', '決策紀錄']);
  await expect(rail(page).getByRole('button', { name: '更多', exact: true })).toBeVisible();

  const answer = await page.request.get('/api/graph?type=work_item&status=unfinished&mine=true&limit=1');
  expect(answer.status()).toBe(200);
  const { total } = await answer.json() as { total: number };
  expect(total).toBeGreaterThan(0);
  const counted = (label: string) => rail(page).getByRole('button', { name: new RegExp(`^${label}\\s*（${String(total)} 件）$`) });
  // Pinned while it was still listed in 「更多」.
  const pinned = await page.request.put('/api/me/sidebar', { data: { pinned: ['work'] } });
  expect(pinned.status()).toBe(200);
  await page.reload();
  await expect(counted('工作')).toBeVisible();
  await expect(rail(page).getByRole('button', { name: '更多', exact: true })).toBeVisible();
  await shot(page, 'work-count-on-pinned');
  await category(page, '工作');
  await expect(page.getByRole('heading', { name: '我負責的工作項', level: 1 })).toBeVisible();
  // The phone's bottom bar has no 工作, so the number is on 「更多」 there.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(counted('更多')).toBeVisible();
  await category(page, '更多');
  await expect(moreList(page).getByRole('button', { name: new RegExp(`^工作\\s*（${String(total)} 件）$`) })).toBeVisible();
  await shot(page, 'work-count-phone');

  // Unpinned: the row stays while the list is open, in case it was a mistake, and is gone the next time.
  await unpin(page, '工作').click();
  await expect(pin(page, '工作')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(moreList(page)).toHaveCount(0);
  await category(page, '更多');
  await expect(inMore(page)).toHaveText(['排程', '知識庫', '資料表', '技能庫', '決策紀錄']);
});

test('「更多」 works with the keyboard alone, and pinning keeps the focus', async ({ page }) => {
  await openMock(page);
  await rail(page).getByRole('button', { name: /^更多/ }).focus();
  await page.keyboard.press('Enter');
  await expect(moreList(page)).toBeVisible();
  const schedules = moreList(page).getByRole('button', { name: '排程', exact: true });
  await schedules.focus();
  await page.keyboard.press('Tab');
  await expect(pin(page, '排程')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '排程', '更多']);
  // The row went to the top of the list, and the focus with it.
  await expect(inMore(page)).toHaveText(['排程', '知識庫', '資料表', '技能庫', '決策紀錄']);
  await expect(unpin(page, '排程')).toBeFocused();
  await shot(page, 'keyboard-pinned');
  await page.keyboard.press('Space');
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
  await expect(pin(page, '排程')).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(moreList(page)).toHaveCount(0);
  await rail(page).getByRole('button', { name: /^更多/ }).focus();
  await page.keyboard.press('Enter');
  await moreList(page).getByRole('button', { name: '技能庫', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: '我的技能', level: 1 })).toBeVisible();
  // The page belongs to Agent, so that is the second column.
  await expect(sidebar(page).getByRole('heading', { name: 'Agent', exact: true, level: 2 })).toBeVisible();
});
