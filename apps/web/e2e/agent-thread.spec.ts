import { expect, test } from '@playwright/test';
import { expectFormattedReply } from './formatted-reply.ts';
import { category, openAgent, signInHere } from './nav.ts';
import { picture } from './picture.ts';
import type { Locator, Page } from '@playwright/test';
import { showsRefusal, uploadRefusals } from './upload-refusals.ts';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const fixture = (name: string) => decodeURIComponent(new URL('./fixtures/s5a-files/' + name, import.meta.url).pathname);

async function openDm(page: Page, name: string) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await openAgent(page, name);
  await expect(page.getByRole('heading', { name: '私訊：' + name })).toBeVisible();
  return page.getByRole('textbox', { name: '給 Agent 的訊息' });
}

const thread = (page: Page) => page.getByRole('list', { name: 'Agent 私訊' });
const slow = { timeout: 15_000 };
const replyWidths = [['wide', 1280], ['narrow', 390]] as const;

test('A1 空對話：說明讀得到的範圍，範例只填入輸入框不送出', async ({ page }) => {
  const input = await openDm(page, '寫作助理');
  await expect(thread(page)).toContainText('你和這個 Agent 職位都讀得到的交集');
  await page.getByRole('group', { name: '範例' }).getByRole('button', { name: '把這週會議重點整理成三點' }).click();
  await expect(input).toHaveText('把這週會議重點整理成三點');
  await expect(thread(page).locator('.staff-user')).toHaveCount(0);
});

test('私訊標題和 Agent 的回覆旁有形象：裝飾用不唸出來，名字和「私訊：」還在，只有標題會動', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  const header = page.getByRole('heading', { level: 1, name: '私訊：研究助理' });
  const face = header.locator('.agent-avatar');
  await expect(face).toHaveAttribute('aria-hidden', 'true');
  await expect(face).toHaveClass(/av-moving/);
  const code = await face.getAttribute('data-avatar');
  expect(code).toMatch(/^av\d\d$/);
  await input.click();
  await page.keyboard.type('幫我整理三點');
  await page.keyboard.press('Enter');
  const reply = thread(page).locator('.staff-staff').last();
  await expect(reply).toContainText('的回答（假資料）', slow);
  // The same picture by the Agent's name in the reply; it does not move; the name is still written.
  await expect(reply.locator('.meta .agent-avatar')).toHaveAttribute('data-avatar', code ?? '');
  await expect(reply.locator('.meta .agent-avatar')).not.toHaveClass(/av-moving/);
  await expect(reply.locator('.meta strong')).toHaveText('研究助理');
});

test('A2→A3 直接打字按 Enter：步驟即時列出、回覆串流，完成後步驟收合', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.click();
  await page.keyboard.type('幫我整理三點');
  await page.keyboard.press('Enter');
  await expect(input).toHaveText('');
  const turn = thread(page).locator('.turn').last();
  await expect(turn.getByRole('list', { name: '步驟' })).toContainText('讀取你的問題');
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(turn.locator('.stream')).toContainText('研究助理', slow);
  await expect(thread(page).locator('.staff-staff').last()).toContainText('的回答（假資料）', slow);
  await expect(turn.locator('details.steps')).not.toHaveAttribute('open');
  await expect(turn.locator('details.steps > summary')).toHaveText('2 個步驟');
  await expect(page.getByRole('button', { name: '送出' })).toBeVisible();
});

test('A3 來源與檔案可以點：知識庫開在站內，雲端硬碟開新分頁', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('整理第二季計畫');
  await input.press('Enter');
  const answer = thread(page).locator('.staff-staff').last();
  await expect(answer.getByRole('link', { name: '計畫', exact: true })).toHaveAttribute('href', /#\/kb-doc\/kbd_mock_plan/, slow);
  await expect(answer.getByRole('link', { name: '會議紀錄' })).toHaveAttribute('href', /^https:\/\/drive\.google\.com\/open\?id=mock_drive_file$/);
  // The words of an outside link are the Agent's, so the site it opens follows them; the one inside the app gets nothing.
  await expect(answer.locator('.link-site')).toHaveText(['（drive.google.com）']);
  await expect(answer.locator('.drive-link + .link-site')).toBeVisible();
  await answer.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('agent-link-site.png') });
});

test('回答超過私訊上限：提示裡的「工作」打開完整結果，看得到第 8,001 字以後的內容', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[很長] 給我很長的答案');
  await input.press('Enter');
  const answer = thread(page).locator('.staff-staff').last();
  const notice = answer.locator('.dm-cut-notice');
  await expect(notice).toHaveText('……內容過長，完整結果請看工作。', slow);
  // The reply in the DM stops before the end; the end is only in the work.
  await expect(answer).not.toContainText('第 8,001 字以後的結尾');
  const full = answer.locator('details.task-full-result');
  const result = full.locator('.task-result');
  await expect(full).not.toHaveAttribute('open');
  await notice.getByRole('button', { name: '工作', exact: true }).click();
  await expect(full).toHaveAttribute('open');
  await expect(result).toContainText('第 8,001 字以後的結尾（假資料）。');
  await expect(full.locator('summary')).toBeFocused();
  await full.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
  await expect(notice).toBeInViewport();
  const end = result.getByText('第 8,001 字以後的結尾（假資料）。');
  const edges = (target: Locator) => target.evaluate(element => {
    const { top, bottom } = element.getBoundingClientRect();
    return { top, bottom };
  });
  // The line that opens the result and its whole box do not fit together on a real phone, so this one is taller.
  for (const [size, width, height] of [['wide', 1280, 844], ['narrow', 390, 1300]] as const) {
    await page.setViewportSize({ width, height });
    await expectFormattedReply(result);
    // The box cuts off what is left of it, and a bullet or a number of two digits is drawn left of its item.
    const itemLeft = await result.getByRole('listitem').first().evaluate(element => element.getBoundingClientRect().left);
    expect(itemLeft - await result.evaluate(element => element.getBoundingClientRect().left)).toBeGreaterThanOrEqual(30);
    await full.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await result.evaluate(element => { element.scrollTop = element.scrollHeight; });
    // Half a pixel: the box scrolls to whole pixels only, while the height of what is in it has a fraction.
    await expect.poll(async () => (await edges(end)).bottom - (await edges(result)).bottom).toBeLessThanOrEqual(0.5);
    await expect.poll(async () => (await edges(end)).top - (await edges(result)).top).toBeGreaterThanOrEqual(0);
    await picture(page, `agent-dm-full-result-${size}`, [full.locator('summary'),
      result.getByRole('heading', { name: '整理結果（假資料）' }), result]);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  // 看完整結果 closes and opens it again by itself.
  await full.locator('summary').click();
  await expect(full).not.toHaveAttribute('open');
  await full.locator('summary').click();
  await expect(result).toContainText('第 8,001 字以後的結尾（假資料）。');
});

test('a reply that is still being written keeps wide code and tables in their own box, also after a stop', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[寫到一半] 整理步驟');
  await input.press('Enter');
  const turn = thread(page).locator('.turn').last();
  const reply = turn.locator('.stream');
  const beyond = (element: Element) => element.scrollWidth - element.clientWidth;
  const code = reply.getByRole('region', { name: '程式碼，可左右捲動' });
  const table = reply.getByRole('region', { name: '表格，可左右捲動' });
  await expect(reply).toContainText('接著寫', slow);
  const check = async (state: string) => {
    for (const [name, width] of replyWidths) {
      await page.setViewportSize({ width, height: 844 });
      await expect.poll(() => thread(page).evaluate(beyond)).toBe(0);
      expect(await code.evaluate(beyond)).toBeGreaterThan(0);
      if (name === 'narrow') {
        expect(await table.evaluate(beyond)).toBeGreaterThan(0);
        await expect(reply.locator('.agent-reply ol')).toHaveCSS('padding-left', '16px');
      }
      const imageNote = reply.locator('.reply-picture');
      await expect(imageNote).toContainText('外部圖片沒有載入');
      await expect(imageNote).toContainText('https://picture.example/badge.svg');
      await expect(code).toContainText('const fake');
      await expect(table).toContainText('數量');
      await expect(reply.getByRole('listitem')).toHaveText(['第一步', '第二步']);
      await reply.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
      await picture(page, `half-written-reply-${state}-${name}`, [code, table, imageNote]);
    }
  };
  await check('live');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(turn).toContainText('你停止了這項工作。');
  await expect(reply).toHaveClass(/partial/);
  await expect(reply.getByText('停止前的內容，可能不完整：')).toBeVisible();
  await check('stopped');
});

for (const [size, width] of replyWidths) {
  test(`the unfinished code becomes a formatted, completed reply (${size})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const input = await openDm(page, '研究助理');
    await input.fill('[排版] 整理清單');
    await input.press('Enter');
    const live = thread(page).locator('.turn .stream');
    await expect(live).toContainText('正在核對清單（假資料）。', slow);
    const writing = live.getByText('產生中…');
    const code = live.getByRole('region', { name: '程式碼，可左右捲動' });
    await expect(writing).toBeVisible();
    await expect(code).toHaveText('const count = 12;');
    await expect(live.getByRole('button', { name: '複製', exact: true })).toHaveCount(0);
    await picture(page, `agent-dm-writing-code-${size}`, [writing, code]);
    const done = thread(page).locator('.staff-staff .agent-reply').last();
    await expect(done.getByRole('heading', { name: '整理結果（假資料）' })).toBeVisible(slow);
    await expect(live).toHaveCount(0);
    await expectFormattedReply(done);
    await done.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await picture(page, `agent-dm-completed-${size}`, [done]);
  });

  test(`a change to a file is shown line by line in its own box (${size})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const input = await openDm(page, '研究助理');
    await input.fill('[改動] 稅率怎麼改');
    await input.press('Enter');
    const reply = thread(page).locator('.staff-staff .agent-reply').last();
    const change = reply.getByRole('region', { name: '改動對照，可左右捲動' });
    await expect(change).toBeVisible(slow);
    await expect(reply.locator('.diff-title')).toContainText('src/total.ts');
    // The numbers before the change are left out on a phone.
    const removed = change.locator('.diff-row.diff-del');
    const added = change.locator('.diff-row.diff-add').first();
    await expect(removed.locator('.diff-number.old')).toHaveText('14');
    await expect(removed.locator('.diff-number.old')).toBeVisible({ visible: width > 740 });
    await expect(added.locator('.diff-number:not(.old)')).toHaveText('14');
    await expect(added.locator('.diff-number:not(.old)')).toBeVisible();
    const background = (line: Locator) => line.evaluate(element => getComputedStyle(element).backgroundColor);
    expect(new Set([await background(removed), await background(added), 'rgba(0, 0, 0, 0)']).size).toBe(3);
    const beyond = (element: Element) => element.scrollWidth - element.clientWidth;
    await expect.poll(() => thread(page).evaluate(beyond)).toBe(0);
    if (width < 740) expect(await change.evaluate(beyond)).toBeGreaterThan(0);
    await reply.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await picture(page, `agent-dm-change-${size}`, [reply]);
    await change.getByRole('button', { name: '展開 12 行未改動' }).click();
    await expect(change).toContainText('const fake1 = 1;');
    await change.getByRole('button', { name: '收合 12 行未改動' }).click();
    await expect(change).not.toContainText('const fake1 = 1;');
  });

  test(`new steps and text keep the older message in place until the reader returns to the end (${size})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const input = await openDm(page, '研究助理');
    const list = thread(page);
    const olderQuestion = '[很長] 給我上一份清單';
    await input.fill(olderQuestion);
    await input.press('Enter');
    const notice = list.locator('.dm-cut-notice');
    await expect(notice).toHaveText('……內容過長，完整結果請看工作。', slow);
    await expect(notice.getByRole('button', { name: '工作', exact: true })).toHaveCSS('opacity', '1');
    await input.fill('[閱讀位置] 繼續核對');
    await input.press('Enter');
    const live = list.locator('.turn .stream');
    await expect(live).toContainText('核對第 1 項（假資料）。', slow);

    const older = list.getByText(olderQuestion, { exact: true });
    await older.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    const top = () => list.evaluate(element => element.scrollTop);
    const before = await top();
    const visibleText = (await live.innerText()).length;
    await expect.poll(async () => (await live.innerText()).length).toBeGreaterThan(visibleText);
    await expect.poll(top).toBe(before);
    await picture(page, `agent-dm-reading-older-${size}`, [older]);

    await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
    const atEnd = await top();
    await expect.poll(top).toBeGreaterThan(atEnd);
    await expect.poll(() => list.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
    await picture(page, `agent-dm-following-end-${size}`, [live]);
  });
}

test('別的 Agent 的工作有進度時，這個對話停在我看的地方，不會自己捲到底', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[很長] 給我很長的答案');
  await input.press('Enter');
  // The answer moves the list to its end by itself.
  await expect.poll(() => thread(page).evaluate(element => element.scrollTop), slow).toBeGreaterThan(1000);
  // The mock's other Agent works on [慢] 整理本月會議紀錄, one step a second, from the moment the page opens.
  const lowest = await thread(page).evaluate(async element => {
    element.scrollTop = 0;
    let top = 0;
    element.addEventListener('scroll', () => { top = Math.max(top, element.scrollTop); });
    await new Promise(resolve => { setTimeout(resolve, 2500); });
    return top;
  });
  expect(lowest).toBe(0);
  // It is still at work, so there were steps while the list was watched.
  await category(page, '首頁');
  await expect(page.getByRole('region', { name: /^進行中/ }).getByRole('article', { name: '工作：[慢] 整理本月會議紀錄' }))
    .toContainText(/目前進度：慢工作 \d+\/30/);
});

test('A4 核准卡嵌在對話裡：打「好」不算核准，用鍵盤按核准才繼續；排入的話在完成後送出', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  await input.fill('好');
  await input.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '打字回覆不算核准' })).toBeVisible();
  await expect(page.getByRole('list', { name: '排入的指示' })).toContainText('好');
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '核准這一次' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status', { name: '核准卡：對外寄出郵件（假資料）' })).toContainText('已同意');
  await expect(thread(page).locator('.staff-user').last()).toHaveText(/好/, slow);
  await expect(page.getByRole('list', { name: '排入的指示' })).toHaveCount(0);
});

test('填登入資料的核准卡：項目名稱、填入什麼、網站各自一行，由右往左寫的名稱不會弄亂旁邊的字；寬和窄螢幕都看得完整', async ({ page }, info) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[填登入] 登入採購網站');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：填入登入資料' });
  await expect(card).toBeVisible(slow);
  await expect(card.locator('.detail bdi')).toHaveText(['חנות (假資料) 2', '密碼', 'https://shop.example.test']);
  await expect(card).not.toContainText('fill_login');
  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await card.scrollIntoViewIfNeeded();
    const detail = card.locator('.detail');
    await expect(detail).toBeVisible();
    expect(await detail.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    // One row under the other, so the site is never on the line of the name.
    const tops = await detail.locator('bdi').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    // More than a few pixels: a name in another script can sit a little higher on the same line.
    expect((tops[1] ?? 0) - (tops[0] ?? 0)).toBeGreaterThan(10);
    expect((tops[2] ?? 0) - (tops[1] ?? 0)).toBeGreaterThan(10);
    await page.screenshot({ path: info.outputPath(`login-fill-card-${name}.png`) });
  }
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(page.getByRole('status', { name: '核准卡：填入登入資料' })).toContainText('已同意');
});

test('A4 在很忙的電腦上：送出後移到核准鈕，輸入框不會把焦點搶回去，Enter 就是核准', async ({ page }) => {
  await page.addInitScript(() => {
    const draw = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => window.setTimeout(() => draw(callback), 300);
  });
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  await input.fill('好');
  await input.press('Enter');
  await expect(page.getByRole('list', { name: '排入的指示' })).toContainText('好');
  const approve = card.getByRole('button', { name: '核准這一次' });
  await approve.focus();
  // Longer than the late frame: the focus stays on the button.
  await page.waitForTimeout(800);
  await expect(approve).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status', { name: '核准卡：對外寄出郵件（假資料）' })).toContainText('已同意');
});

test('核准卡的保留草稿：工作暫停、內容留著，畫面說明可以之後再送', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄週報');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`approval-card-${name}.png`) });
  }
  await card.getByRole('button', { name: '保留草稿' }).click({ timeout: 15_000 });
  await expect(page.getByRole('status', { name: '核准卡：對外寄出郵件（假資料）' })).toContainText('已保留草稿');
  await expect(thread(page).locator('.turn').last()).toContainText('已保留草稿：工作暫停，內容留著', slow);
  await expect(page.getByRole('button', { name: '送出' })).toBeVisible();
});

test('看不到的 Agent 的核准卡：只說明只能取消工作，沒有可按的決定，也沒有表情回應', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[A3看不到] 寄週報');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：交接' });
  await expect(card).toContainText('這個 Agent 你已經看不到，只能取消這件工作。', { timeout: 15_000 });
  await expect(card.getByRole('group', { name: '表情回應' })).toHaveCount(0);
  for (const name of ['核准這一次', '保留草稿', '拒絕']) await expect(card.getByRole('button', { name })).toBeDisabled();
  await card.screenshot({ path: test.info().outputPath('s6p-54-hidden-agent-card.png') });
});

test('放寬卡：只放寬這件工作，同意後繼續完成', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[放寬] 把會議紀錄存進知識空間');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '放寬卡：從 A1 放寬到 A2' });
  await expect(card).toContainText('放寬後可以：在頻道發文', slow);
  await expect(card).toContainText('Agent 的說法');
  await card.getByRole('button', { name: '只放寬這件工作' }).click();
  await expect(page.getByRole('status', { name: '放寬卡：從 A1 放寬到 A2' })).toContainText('已同意');
  await expect(thread(page).locator('.staff-staff').last()).toContainText('已發到頻道', slow);
});

test('A5 失敗保留步驟紀錄，沒做完的那步寫被中斷，可以重試或複製原指示；等待中不算失敗；政策擋下不給重試', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[失敗] 查季報');
  await input.press('Enter');
  const failed = thread(page).locator('.turn').last();
  await expect(failed.getByRole('alert')).toContainText('假引擎失敗', slow);
  await expect(failed.getByRole('alert')).toContainText('上面的步驟紀錄還在。');
  // Nobody said how this step ended, so it is not called failed.
  await expect(failed.getByRole('list', { name: '步驟' }).locator('summary')).toHaveText('■讀取你的問題被中斷');
  await failed.getByRole('button', { name: '複製原指示' }).click();
  await expect(input).toHaveText('[失敗] 查季報');

  await input.fill('[離線] 晚點再跑');
  await input.press('Enter');
  await expect(thread(page).locator('.turn').last()).toContainText('等待中：你的電腦沒有連線', slow);
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(thread(page).locator('.turn').last()).toContainText('你取消了這項工作。');

  await input.fill('[政策] 讀機密');
  await input.press('Enter');
  const blocked = thread(page).locator('.turn').last();
  await expect(blocked.getByRole('alert')).toContainText('政策不允許', slow);
  await expect(blocked.getByRole('button', { name: '重試' })).toHaveCount(0);
});

test('中間一步失敗、後面繼續：步驟留著打開，寫出幾個失敗和原因，寬和窄螢幕都看得完整', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[中間失敗] 整理訪談');
  await input.press('Enter');
  await expect(thread(page).locator('.staff-staff').last()).toContainText('摘要整理好了', slow);
  const group = thread(page).locator('.turn').last().locator('details.steps');
  await expect(group).toHaveAttribute('open');
  await expect(group.locator('> summary')).toHaveText('4 個步驟，1 個失敗');
  const rows = group.getByRole('list', { name: '步驟' }).getByRole('listitem');
  await expect(rows.locator('summary')).toHaveText(['✓讀取你的問題結束', '✓讀取檔案結束', '✕搜尋網路失敗', '✓整理摘要結束']);
  // Opened with the keyboard, the step that failed says why.
  await rows.nth(2).locator('summary').focus();
  await page.keyboard.press('Enter');
  const reason = rows.nth(2).getByText('原因：工具執行失敗，詳細訊息只留在執行工作的那台電腦。');
  await expect(reason).toBeVisible();
  for (const [size, width] of replyWidths) {
    await page.setViewportSize({ width, height: 900 });
    await group.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    for (const row of await rows.locator('summary').all()) {
      expect(await row.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    expect(await group.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    // The focus ring of the row does not cover the reason under it.
    expect(await rows.nth(2).locator('summary').evaluate(row => {
      const ring = getComputedStyle(row);
      const below = (row.nextElementSibling?.getBoundingClientRect().top ?? 0) - row.getBoundingClientRect().bottom;
      return below - parseFloat(ring.outlineWidth) - parseFloat(ring.outlineOffset);
    })).toBeGreaterThanOrEqual(0);
    await picture(page, `step-failed-in-the-middle-${size}`, [group.locator('> summary'), rows.nth(2).locator('summary'), reason, rows.nth(3)]);
  }
});

test('步驟的說明很長：收著先截短，打開那一步看得到整段，寬和窄螢幕都是', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[長說明] 整理資料夾');
  await input.press('Enter');
  await expect(thread(page).locator('.staff-staff').last()).toContainText('資料夾看完了', slow);
  const group = thread(page).locator('.turn').last().locator('details.steps');
  await group.locator('> summary').click();
  const row = group.getByRole('list', { name: '步驟' }).getByRole('listitem').filter({ hasText: '資料夾「示範專案」' });
  const name = row.locator('.tool-step-label');
  await expect(name).toHaveText(/請找管理員協助。$/);
  /** How much of the name, in pixels, is not shown. */
  const cutOff = () => name.evaluate(element => element.scrollHeight - element.clientHeight);
  for (const [size, width] of replyWidths) {
    await page.setViewportSize({ width, height: 900 });
    await group.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    expect(await cutOff()).toBeGreaterThan(0);
    await row.locator('summary').click();
    await expect(row.getByText('時間：')).toBeVisible();
    expect(await cutOff()).toBeLessThanOrEqual(0);
    expect(await group.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await picture(page, `step-with-a-long-name-open-${size}`, [name, row.getByText('時間：')]);
    await row.locator('summary').click();
    await expect(row.getByText('時間：')).toBeHidden();
  }
});

test('等核准的那一步寫「等你核准」，用鍵盤按「看核准卡」只移到那張卡，不會核准', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  const step = thread(page).locator('.turn').last().getByRole('list', { name: '步驟' }).getByRole('listitem').filter({ hasText: '寄出郵件' });
  await expect(step).toContainText('等你核准');
  await step.getByRole('button', { name: '看核准卡' }).focus();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  await expect(card.getByRole('button', { name: '核准這一次' })).toBeEnabled();
  await page.waitForTimeout(700); // a press on the card counts half a second after going there
  await card.getByRole('button', { name: '拒絕', exact: true }).click({ timeout: 15_000 });
  await expect(step).toContainText('被拒絕', slow);
  await expect(step.getByRole('button')).toHaveCount(0);
});

test('A6 停止：用鍵盤停止，排入的指示放回輸入框不自動送出；別人停止時不寫「你停止」', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[慢] 長時間的工作');
  await input.press('Enter');
  await expect(thread(page).locator('.turn').last().getByRole('list', { name: '步驟' })).toContainText('慢工作 1/30', slow);
  await input.fill('順便列出負責人');
  await input.press('Enter');
  await expect(page.getByRole('list', { name: '排入的指示' })).toContainText('順便列出負責人');
  const stop = page.getByRole('button', { name: '停止', exact: true });
  await stop.focus();
  await expect(stop).toBeFocused();
  await stop.press('Enter');
  await expect(thread(page).locator('.turn').last()).toContainText('你停止了這項工作。');
  await expect(input).toHaveText('順便列出負責人');
  await expect(page.getByRole('status').filter({ hasText: '已放回輸入框，不會自動送出' })).toBeVisible();
  await expect(thread(page).locator('.staff-user')).toHaveCount(1);

  await input.fill('[別人停止] 另一件');
  await input.press('Enter');
  const other = thread(page).locator('.turn').last();
  await expect(other).toContainText('已被停止', slow);
  await expect(other).not.toContainText('你停止');
  await expect(other.getByRole('button', { name: '重新執行' })).toBeVisible();
});

test('work the computer ended says so in full and offers to run again, also after leaving the conversation and coming back', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[電腦停止] 整理資料');
  await input.press('Enter');
  // The line right below the message that asked for it.
  const ended = thread(page).locator('.staff-user + .turn');
  const saysSo = async () => {
    await expect(ended.locator('.turn-end.stopped p')).toHaveText('這項工作在你電腦上停了，沒有做完。', slow);
    await expect(ended.getByRole('button', { name: '重新執行' })).toBeVisible();
  };
  await saysSo();

  await openAgent(page, '寫作助理');
  await expect(page.getByRole('heading', { name: '私訊：寫作助理' })).toBeVisible();
  await expect(thread(page).locator('.staff-user')).toHaveCount(0);
  await openAgent(page, '研究助理');
  await expect(thread(page).locator('.staff-user')).toHaveText(/\[電腦停止\] 整理資料/);
  await saysSo();
  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await ended.scrollIntoViewIfNeeded();
    await picture(page, `chat-computer-stop-${name}`, [ended.locator('.turn-end.stopped')]);
  }
});

test('A7 進階選項收起，只影響這一則；只能調低', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  const level = page.getByRole('combobox', { name: '動作上限', includeHidden: true });
  await expect(level).toBeHidden();
  await page.getByRole('button', { name: '自動判斷權限' }).click();
  await expect(level).toBeVisible();
  await expect(level.locator('option')).toHaveText(['自動（A1 讀與草稿）', 'A0 只回答', 'A1 讀與草稿']);
  await expect(page.getByLabel('資料等級').locator('option')).toHaveText(['自動（內部）', '公開', '內部']);
  // Every choice applies at once, also back up to a wider one; the line under it says what the Agent may do then.
  await level.selectOption('A0');
  await expect(level).toHaveAccessibleDescription('這一則只會讀和回答，不寫入、不對外。');
  await level.selectOption('A1');
  await expect(level).toHaveValue('A1');
  await expect(level).toHaveAccessibleDescription('這一則只會讀和寫草稿，不會改動或對外。');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await level.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`action-limit-${String(width)}.png`) });
  }
  await level.selectOption('A0');
  await page.getByLabel('資料等級').selectOption('public');
  // What was lowered stays in sight once the menu is closed.
  await input.fill('只問一個問題');
  await expect(level).toBeHidden();
  await expect(page.getByRole('button', { name: '資料最高到公開、動作最高到 A0 只回答' })).toBeVisible();
  await input.press('Enter');
  await expect(thread(page).locator('.staff-user').last()).toContainText('只問一個問題');
  await expect(level).toHaveValue('');
  await expect(page.getByLabel('資料等級')).toHaveValue('');
  await expect(page.getByRole('button', { name: '自動判斷權限' })).toBeVisible();
});

test('A8 附檔：標等級與上傳狀態，被拒要說原因，上傳完才能送', async ({ page }) => {
  await openDm(page, '研究助理');
  const picker = page.getByLabel('選擇附檔');
  await picker.setInputFiles([fixture('機密-報價.md'), fixture('run.sh'), fixture('empty.txt')]);
  const files = page.getByRole('list', { name: '附檔', exact: true });
  await page.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('看一下附檔');
  await expect(files.getByRole('listitem').filter({ hasText: '機密-報價.md' })).toContainText('機密', slow);
  await expect(files.getByRole('listitem').filter({ hasText: '機密-報價.md' })).toContainText('已上傳');
  await expect(files.getByRole('listitem').filter({ hasText: 'run.sh' })).toContainText('只能附文字、Markdown、PDF 或圖片');
  await expect(files.getByRole('listitem').filter({ hasText: 'empty.txt' })).toContainText('檔案是空的');
  // The data level follows the highest attachment.
  await expect(page.locator('.dm-auto')).toContainText('最高到「機密」');
  await expect(page.getByRole('button', { name: '送出' })).toBeEnabled();
  await page.getByRole('button', { name: '送出' }).click();
  await expect(files).toHaveCount(0);
  await expect(page.getByRole('list', { name: '這則的附檔' })).toContainText('機密-報價.md');
});

test('a long paste for an Agent is listed as a file and can be put back into the box; one with a key in it is neither', async ({ page }) => {
  const box = await openDm(page, '研究助理');
  const paste = (text: string) => box.evaluate((element, given) => {
    const data = new DataTransfer();
    data.setData('text/plain', given);
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, text);
  const files = page.getByRole('list', { name: '附檔', exact: true });
  const long = '這是假資料。'.repeat(700);
  await box.click();
  // Made up here, in pieces, so that no scanner takes it for a real key.
  await paste(long + ' sk-' + 'ant-api03-' + 'a1B2'.repeat(6));
  await expect(page.getByRole('alert').filter({ hasText: '像是金鑰或密碼，沒有貼上' })).toBeVisible();
  await expect(files).toHaveCount(0);
  await expect(box).toHaveText('');

  await paste(long);
  const file = files.getByRole('listitem').filter({ hasText: '貼上的文字.txt' });
  await expect(file).toContainText('已上傳', slow);
  await expect(box).toHaveText('');
  const putBack = file.getByRole('button', { name: '變回文字：貼上的文字.txt' });
  const remove = file.getByRole('button', { name: '移除 貼上的文字.txt' });
  const note = page.getByRole('status').filter({ hasText: '貼上的長文變成附檔了。' });
  await picture(page, 'long-paste-wide', [putBack, remove, note]);
  await page.setViewportSize({ width: 390, height: 844 });
  await picture(page, 'long-paste-narrow', [putBack, remove, note]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await putBack.click();
  await expect(files).toHaveCount(0);
  await expect(box).toHaveText(long);
});

test('an upload over a limit says which limit in an Agent conversation, keeps the text and attaches nothing', async ({ page }) => {
  const box = await openDm(page, '研究助理');
  const draft = '整理這份檔案的重點';
  await box.fill(draft);
  const files = page.getByRole('list', { name: '附檔', exact: true });
  const file = files.locator('li[data-status="rejected"]');
  for (const refusal of uploadRefusals) {
    // The mock server answers these names with the real server's refusal (mock-s5a.ts).
    const name = refusal.code + '.md';
    await page.getByLabel('選擇附檔').setInputFiles({ name, mimeType: 'text/markdown', buffer: Buffer.from('# fake') });
    await showsRefusal(page, 'agent-upload-' + refusal.name, { file, reason: file.locator('.reason'), shown: refusal.shown, box, draft });
    await expect(file).toContainText(name);
    await expect(file).toContainText('不能附');
    await expect(files.getByRole('listitem')).toHaveCount(1);
    if (refusal !== uploadRefusals.at(-1)) await files.getByRole('button', { name: '移除 ' + name }).click();
  }
  // The text still goes out, without the refused file.
  await page.getByRole('button', { name: '送出' }).click();
  await expect(thread(page).locator('.staff-user').filter({ hasText: draft })).toBeVisible();
  await expect(page.getByRole('list', { name: '這則的附檔' })).toHaveCount(0);
});

test('移除成果和附檔：連結只有種類和編號，選原因確認後私訊裡只剩「已由管理員移除」', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: (text: string) => {
      document.documentElement.dataset['copied'] = text;
      return Promise.resolve();
    } } });
  });
  const copied = () => page.evaluate(() => document.documentElement.dataset['copied'] ?? '');
  const input = await openDm(page, '研究助理');
  await page.getByLabel('選擇附檔').setInputFiles([fixture('機密-報價.md')]);
  await expect(page.getByRole('list', { name: '附檔', exact: true }).getByRole('listitem')).toContainText('已上傳', slow);
  await input.fill('整理這份名單');
  await page.getByRole('button', { name: '送出' }).click();
  const reply = thread(page).locator('.staff-staff').last();
  await expect(reply).toContainText('的回答（假資料）', slow);

  const output = thread(page).getByRole('button', { name: /^複製移除連結：整理這份名單/ });
  await output.click();
  await expect(thread(page).getByRole('status').filter({ hasText: '已複製' })).toBeVisible();
  expect(new URL(await copied()).hash).toMatch(/^#\/work-removal\/output\/tsk_[A-Za-z0-9_-]+$/);
  const files = page.getByRole('list', { name: '這則的附檔' });
  await files.getByRole('button', { name: '複製移除連結：機密-報價.md' }).click();
  await expect.poll(async () => new URL(await copied()).hash).toMatch(/^#\/work-removal\/attachment\/att_[A-Za-z0-9_-]+$/);

  const remove = async (kind: '工作成果' | '附檔') => {
    const form = page.getByRole('form', { name: '移除' + kind });
    const confirm = form.getByRole('button', { name: '確認移除' });
    await expect(confirm).toBeDisabled();
    await expect(form).not.toContainText('機密-報價');
    await form.getByRole('radio', { name: '個人資料' }).check();
    const shot = (width: string) => page.screenshot({
      path: test.info().outputPath(`remove-work-confirm-${kind === '附檔' ? 'attachment' : 'output'}-${width}.png`), fullPage: true });
    await shot('wide');
    // On a phone the answer is in reach: nothing covers it and nothing is cut off at the side.
    await page.setViewportSize({ width: 390, height: 844 });
    await form.getByRole('radio', { name: '個人資料' }).check();
    await confirm.click({ trial: true });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await shot('narrow');
    await page.setViewportSize({ width: 1280, height: 720 });
    await form.getByRole('radio', { name: '個人資料' }).check();
    await confirm.click();
    await expect(page.getByRole('heading', { name: kind + '已移除' })).toBeFocused();
    await openAgent(page, '研究助理');
  };
  await files.getByRole('link', { name: '移除：機密-報價.md' }).click();
  await remove('附檔');
  await expect(files).toContainText('已由管理員移除');
  await expect(files).not.toContainText('機密-報價.md');
  await thread(page).getByRole('link', { name: /^移除：整理這份名單/ }).click();
  await expect(page.getByRole('form', { name: '移除工作成果' })).toContainText('核准紀錄也會一併清掉');
  await remove('工作成果');
  await expect(reply).toContainText('已由管理員移除');
  await expect(thread(page)).not.toContainText('的回答（假資料）');
  await expect(output).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('remove-work-done-wide.png') });
});

test('A9 只能問的公司 Agent：沒有動作選項，說明只用提問人讀得到的資料', async ({ page }) => {
  const input = await openDm(page, '程式審查員');
  await expect(page.getByRole('note')).toContainText('你對這個 Agent 只能提問');
  await page.getByRole('button', { name: '自動判斷權限' }).click();
  await expect(page.getByLabel('動作上限')).toHaveCount(0);
  await expect(page.getByLabel('資料等級')).toBeVisible();
  await input.fill('這段程式安全嗎？');
  await input.press('Enter');
  await expect(thread(page).locator('.staff-staff').last()).toContainText('程式審查員', slow);
});

test('輸入法選字中按 Enter 不送出（Agent 私訊）', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.click();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'ㄘㄜˋ', selectionStart: 3, selectionEnd: 3 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 });
  await cdp.send('Input.insertText', { text: '測' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 });
  await expect(input).toHaveText('測');
  await expect(thread(page).locator('.staff-user')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(thread(page).locator('.staff-user')).toHaveCount(1);
});

test('/ 指令：不認得的只提示不送；/level、/status 在畫面上回答；/stop 停下進行中的工作', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('/');
  await expect(page.getByRole('list', { name: '指令' })).toContainText('/stop');
  await input.fill('/deploy 正式環境');
  await input.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '不認得「/deploy」，沒有送給 Agent' })).toBeVisible();
  await expect(input).toHaveText('/deploy 正式環境');
  await expect(thread(page).locator('.staff-user')).toHaveCount(0);

  await input.fill('/level');
  await input.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '動作上限：A1 讀與草稿' })).toBeVisible();
  await expect(input).toHaveText('');

  await input.fill('[慢] 長時間的工作');
  await input.press('Enter');
  await expect(thread(page).locator('.turn').last().getByRole('list', { name: '步驟' })).toContainText('慢工作 1/30', slow);
  await input.fill('/status');
  await input.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '目前的工作：執行中' })).toBeVisible();
  await input.fill('/stop');
  await input.press('Enter');
  await expect(thread(page).locator('.turn').last()).toContainText('你停止了這項工作。');
  await expect(thread(page).locator('.staff-user')).toHaveCount(1);
});

test('排入的指示：離開私訊再回來還在，完成後送出；自動送出失敗就放回輸入框並說明', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  await input.fill('順便附上會議紀錄');
  await input.press('Enter');
  await expect(page.getByRole('list', { name: '排入的指示' })).toContainText('順便附上會議紀錄');
  await page.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: '首頁' }).click();
  await expect(page.getByRole('heading', { name: '私訊：研究助理' })).toHaveCount(0);
  await openAgent(page, '研究助理');
  await expect(page.getByRole('list', { name: '排入的指示' })).toContainText('順便附上會議紀錄');
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(thread(page).locator('.staff-user').last()).toHaveText(/順便附上會議紀錄/, slow);
  await expect(page.getByRole('list', { name: '排入的指示' })).toHaveCount(0);
  await expect(thread(page).locator('.turn').last()).toContainText('這是「研究助理」的回答', slow);

  await input.fill('[A3] 再寄一次');
  await input.press('Enter');
  const again = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(again).toBeVisible(slow);
  await input.fill('[送出失敗] 補一句謝謝');
  await input.press('Enter');
  await expect(page.getByRole('list', { name: '排入的指示' })).toContainText('補一句謝謝');
  await again.getByRole('button', { name: '核准這一次' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '排入的指示沒有送出，已放回輸入框' })).toBeVisible(slow);
  await expect(input).toHaveText('[送出失敗] 補一句謝謝');
  await expect(page.getByRole('list', { name: '排入的指示' })).toHaveCount(0);
});

test('表情：等決定的核准卡（A3）和放寬卡（A2）下面都沒有 ✅／❌，寬窄視窗都一樣，用按鈕決定', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByRole('button', { name: '核准這一次' })).toBeEnabled();
    await expect(card.getByRole('button', { name: '拒絕', exact: true })).toBeEnabled();
    await expect(card.getByRole('group', { name: '表情回應' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: /^按 [✅❌]/ })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`approval-card-no-reactions-${name}.png`) });
  }
  await card.getByRole('button', { name: '拒絕', exact: true }).click();
  await expect(page.getByRole('status', { name: '核准卡：對外寄出郵件（假資料）' })).toContainText('已拒絕');

  await input.fill('[放寬] 發到頻道');
  await input.press('Enter');
  const raise = page.getByRole('region', { name: /^放寬卡：/ });
  await expect(raise).toBeVisible(slow);
  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await raise.scrollIntoViewIfNeeded();
    await expect(raise.getByRole('button', { name: '只放寬這件工作' })).toBeEnabled();
    await expect(raise.getByRole('button', { name: '不放寬' })).toBeEnabled();
    await expect(raise.getByRole('group', { name: '表情回應' })).toHaveCount(0);
    await expect(raise.getByRole('button', { name: /^按 [✅❌]/ })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`raise-card-no-reactions-${name}.png`) });
  }
  await raise.getByRole('button', { name: '只放寬這件工作' }).click();
  await expect(page.getByRole('status', { name: /^放寬卡：/ })).toContainText('已同意');
});

test('/skill：裝在這個 Agent 上的技能才送，送出時帶技能；找不到只提示', async ({ page }) => {
  const input = await openDm(page, '研究助理');
  await input.fill('/skill 月報');
  await input.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '沒有叫「月報」的技能' })).toContainText('週報');
  await expect(input).toHaveText('/skill 月報');
  await expect(thread(page).locator('.staff-user')).toHaveCount(0);
  await input.fill('/skill 週報 整理這週');
  await input.press('Enter');
  await expect(thread(page).locator('.staff-user').last()).toHaveText(/整理這週/, slow);
  await expect(thread(page).locator('.turn').last()).toContainText('套用技能「週報」', slow);
});

test('已無法使用的 Agent：側欄收合的「已無法使用」打開唯讀的舊私訊，沒有輸入框；沒聊過的不會出現', async ({ page }) => {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, 'Agent');
  const nav = page.getByRole('navigation', { name: '工作區' });
  const folded = nav.locator('details.past-agents');
  await expect(folded.locator('summary')).toHaveText('已無法使用（1）');
  const entry = folded.getByRole('button', { name: '@Agent · 11/20' });
  await expect(entry).toBeHidden();
  await folded.locator('summary').click();
  await expect(folded.getByRole('button')).toHaveCount(1);
  await entry.click();
  await expect(page.getByRole('heading', { name: '私訊：@Agent' })).toBeVisible();
  const page_ = page.locator('section.past-agent-dm');
  await expect(page_.getByRole('note')).toHaveText('你已沒有這個 Agent 的使用權，只能看過去的紀錄。');
  const old = page.getByRole('list', { name: 'Agent 私訊（唯讀）' });
  await expect(old).toContainText('幫我整理上個月的採購清單（假資料）');
  await expect(old).toContainText('採購清單整理好了：共 12 筆（假資料）。');
  const user = old.locator('.staff-user');
  await expect(user).toContainText('## 保留我打的字');
  await expect(user.getByRole('heading')).toHaveCount(0);
  await expect(old.getByText('@Agent', { exact: true })).toBeVisible();
  await expect(page_.getByRole('textbox')).toHaveCount(0);
  const reply = old.locator('.staff-staff .agent-reply');
  await expectFormattedReply(reply);
  await expect(page_.getByRole('button')).toHaveCount(2);
  await expect(page_.getByRole('button', { name: '複製', exact: true })).toHaveCount(1);
  await expect(page_.getByRole('button', { name: '複製表格', exact: true })).toHaveCount(1);
  await expect(entry).toHaveAttribute('aria-current', 'page');
  for (const [size, width] of replyWidths) {
    await page.setViewportSize({ width, height: 844 });
    await reply.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await picture(page, `past-agent-dm-${size}`, [reply]);
  }
});

test('the settings button opens the Agent\'s page: its notes at the waiting ones, skills not open yet; back returns', async ({ page }) => {
  await openDm(page, '研究助理');
  await expect(page.getByRole('navigation', { name: 'Agent 分頁' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Agent 設定，2 則記憶待確認', exact: true }).click();
  await expect(page).toHaveURL(/#\/agent\/[^/]+$/);
  await expect(page.getByRole('heading', { level: 1, name: '研究助理' })).toBeVisible();
  const fact = (name: string) => page.locator('.facts > div').filter({ has: page.getByText(name, { exact: true }) });
  await expect(fact('技能')).toContainText('尚未開放');
  await expect(fact('記憶').getByRole('button')).toHaveText('2 則待你確認');
  await expect(page.getByRole('form', { name: '待確認的記憶' })).toHaveCount(2);
  await expect(page.getByRole('button', { name: '拒絕（預設）' }).first()).toBeFocused();
  // Back returns to the conversation.
  await page.goBack();
  await expect(page.getByRole('heading', { name: '私訊：研究助理' })).toBeVisible();
});
