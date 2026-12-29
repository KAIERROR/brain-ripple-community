import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { desktopOnlyText, folderRefusalText } from '@brain-ripple/contracts/desktop';

import type { FakeLocalWork } from '../src/this-mac/mock-desktop.ts';
import { rail, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function settings(browser: Browser, where: 'webUrl' | 'mockUrl') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(configUrl('webUrl') + '/?as=bob');
  await signInHere(page);
  if (where === 'mockUrl') {
    await page.goto(configUrl('mockUrl'));
    await expect(rail(page)).toBeVisible();
  }
  await page.getByRole('button', { name: '設定', exact: true }).click();
  return page.getByRole('region', { name: '這台 Mac' });
}

const tab = (mac: ReturnType<Page['getByRole']>, name: string) =>
  mac.getByRole('navigation', { name: '這台 Mac 的設定' }).getByRole('button', { name, exact: true });

/** Pictures of one part of the settings: at an ordinary width and at the narrowest the desktop window gets. */
async function pictures(part: Locator, name: string) {
  const page = part.page();
  const before = page.viewportSize();
  for (const width of [1280, 720]) {
    // Tall enough for the whole part: a wide page scrolls inside .main.
    await page.setViewportSize({ width, height: 1600 });
    // At phone width an open second column lies over the page; 「收起」 shows only when there is one to close.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    // To the middle: at an edge the bars of the narrow layout could lie over it.
    await part.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(part).toBeInViewport({ ratio: 0.99 });
    for (const button of await part.getByRole('button').all()) await button.click({ trial: true });
    await part.screenshot({ path: test.info().outputPath(`${name}-${String(width)}.png`) });
  }
  if (before) await page.setViewportSize(before);
}

test('an ordinary browser says the settings live in the desktop app', async ({ browser }) => {
  const mac = await settings(browser, 'webUrl');
  await expect(mac).toContainText(desktopOnlyText);
  await expect(mac.getByRole('button')).toHaveCount(0);
});

test.describe('mock page', () => {
  test('授權資料夾：加入、拒絕家目錄與登入資料、讀寫紀錄、使用中要先確認才撤銷', async ({ browser }) => {
    const mac = await settings(browser, 'mockUrl');
    const folders = mac.getByRole('region', { name: '授權資料夾' });
    await expect(folders.getByRole('list', { name: '已授權的資料夾' })).toContainText('讀寫 · 資料等級「內部」 · 只給幕僚');
    await folders.screenshot({ path: test.info().outputPath('s6p-38a-folders.png') });

    // 1st pick: an ordinary folder; defaults are read-only, public, staff only.
    await folders.getByRole('button', { name: '加入資料夾…' }).click();
    const form = folders.getByRole('form', { name: '授權這個資料夾' });
    await expect(form.getByRole('radio', { name: '唯讀' })).toBeChecked();
    await expect(form.getByRole('radio', { name: '只給幕僚' })).toBeChecked();
    await expect(form.getByText('更高等級的內容寫進來，不會擋，也不會提醒；Agent 讀裡面的檔案時，也不會看這個等級。')).toBeVisible();
    await pictures(form, 'folder-form');
    await form.getByRole('radio', { name: '讀寫' }).check();
    await form.getByRole('button', { name: '授權', exact: true }).click();
    await expect(folders.getByRole('status')).toHaveText('已授權。');
    await expect(folders.getByRole('list', { name: '已授權的資料夾' }).getByRole('listitem')).toHaveCount(2);

    // 2nd pick: a synced iCloud folder warns before granting.
    await folders.getByRole('button', { name: '加入資料夾…' }).click();
    await expect(form.getByRole('note')).toContainText('會上傳到雲端');
    await form.getByRole('button', { name: '取消' }).click();
    // 3rd and 4th: the home folder and ~/.ssh are refused with the reason.
    for (const reason of [folderRefusalText.home, folderRefusalText.credentials]) {
      await folders.getByRole('button', { name: '加入資料夾…' }).click();
      const refused = folders.getByRole('alert', { name: '不能授權' });
      await expect(refused).toContainText(reason);
      await expect(refused.getByRole('button', { name: '授權' })).toHaveCount(0);
      await refused.getByRole('button', { name: '知道了' }).click();
    }

    await folders.getByRole('button', { name: '全部讀寫紀錄' }).click();
    const log = folders.getByRole('region', { name: '全部讀寫紀錄' });
    await expect(log.getByRole('row', { name: /擋下/ })).toContainText('登入資料的位置，一律不能讀寫');
    await expect(log.getByRole('row')).toHaveCount(3);
    await pictures(log, 'folder-log');
    await log.getByRole('button', { name: '關閉紀錄' }).click();

    const clients = folders.getByRole('listitem').filter({ hasText: '客戶提案（假資料）' });
    await clients.getByRole('button', { name: '撤銷' }).click();
    const confirm = folders.getByRole('alertdialog', { name: '撤銷確認' });
    await expect(confirm).toContainText('撤銷後會要求它們停下來');
    await confirm.getByRole('button', { name: '要求停下並撤銷' }).click();
    await expect(folders.getByRole('status')).toContainText('已要求 1 件正在使用的工作停下來');
    await expect(clients).toHaveCount(0);

    // None left: the page also asks a person who allowed folders before to allow them again.
    // This one was added with write access: the FAKE Mac has a task in it, which does not end when it is asked to.
    await folders.getByRole('listitem').getByRole('button', { name: '撤銷' }).click();
    await expect(confirm).toContainText('正在使用「報價」');
    await confirm.getByRole('button', { name: '要求停下並撤銷' }).click();
    await expect(folders.getByRole('alert')).toContainText('「報價」已經撤銷，新的工作不能再用。但還有工作沒有停下來');
    await expect(folders.locator('.empty')).toHaveText('還沒有授權資料夾。現在每件工作只能用它自己的暫存資料夾。以前選過資料夾的話，請再選一次。之後每次重新連接這台電腦，也要重選。');
    await folders.screenshot({ path: test.info().outputPath('folders-empty.png') });
    const page = folders.page();
    // Taller than a real phone, so the bars at the top and the bottom cover nothing of the section.
    await page.setViewportSize({ width: 390, height: 1300 });
    // The pictures above may have closed the second column; the check below finds one that still lies over the text.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    const empty = folders.locator('.empty');
    await empty.scrollIntoViewIfNeeded();
    // Visible is not enough: the menu may lie over the sentences.
    await expect.poll(() => empty.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    await expect.poll(() => empty.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await folders.screenshot({ path: test.info().outputPath('folders-empty-narrow.png') });
  });

  for (const [size, width] of [['wide', 1280], ['narrow', 390]] as const) {
    test(`授權資料夾：身分不能用本機工作時、上次沒有正常結束時各說什麼（${size}）`, async ({ browser }) => {
      const mac = await settings(browser, 'mockUrl');
      const folders = mac.getByRole('region', { name: '授權資料夾' });
      const page = folders.page();
      // Taller than a real screen, so that the bars at the top and the bottom cover nothing of the section.
      await page.setViewportSize({ width, height: 1600 });
      if (size === 'narrow') await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
      const said = folders.getByRole('alert');
      const noEffect = folders.getByText('這些授權和工具現在沒有作用。身分改回來以後會再生效，不想留的可以先撤銷或關掉。', { exact: true });
      /** Opens the folders again with this said about earlier tasks (FAKE), and takes the picture once the page tells it. */
      const tells = async (name: string, fake: FakeLocalWork, text: string) => {
        await page.evaluate(value => { window.__fakeLocalWork = value; }, fake);
        await tab(mac, '長時間工作').click();
        await expect(folders).toHaveCount(0);
        await tab(mac, '授權資料夾').click();
        await expect(said).toHaveText(text);
        const off = fake.withdrawn !== undefined && !fake.given_back;
        await expect(noEffect).toHaveCount(off ? 1 : 0);
        // The folders stay on the list and can be revoked.
        const revoke = folders.getByRole('button', { name: '撤銷', exact: true });
        await expect(revoke).toBeEnabled();
        await said.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
        // The whole text fits the width of the window.
        expect(await said.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
        await picture(page, `${name}-${size}`, off ? [said, noEffect, revoke] : [said, revoke]);
      };

      await tells('folder-withdrawn-stopping', { withdrawn: 'stopping' },
        '你現在的身分不能用這台 Mac 上的資料夾，但還有本機工作沒有停下來，現在可能還在讀寫。我們會繼續停止它。');
      await tells('folder-withdrawn-stopped', { withdrawn: 'stopped' },
        '你現在的身分不能用這台 Mac 上的資料夾，本機工作已經停止。已寫出的檔案不會收回。如果工作在背景留下程式，重新開機可以確定停止。');
      await tells('folder-withdrawn-restart', { withdrawn: 'restart_needed' },
        '你現在的身分不能用這台 Mac 上的資料夾。沒辦法確認之前的本機工作都停了，請把這台 Mac 重新開機。');
      await tells('folder-given-back-stopping', { withdrawn: 'stopping', given_back: true },
        '之前的本機工作還沒停下來，現在可能還在讀寫。我們會繼續停止它。');
      await tells('folder-not-ended-cleanly', {
        stopping: [{ id: 'fld_mock_before', name: '去年的提案（假資料）', change: 'revoked', since: new Date().toISOString(), restart_needed: true, not_ended_cleanly: true }],
      }, '「去年的提案（假資料）」已經撤銷，新的工作不能再用。Brain Ripple 上次沒有正常結束，沒辦法確認之前的工作都停了。請把這台 Mac 重新開機。');
    });

    test(`授權資料夾：撤銷使用中的資料夾，先問、回答、還沒停、要重新開機（${size}）`, async ({ browser }) => {
      const mac = await settings(browser, 'mockUrl');
      const folders = mac.getByRole('region', { name: '授權資料夾' });
      const page = folders.page();
      // Taller than a real screen, so that the bars at the top and the bottom cover nothing of the section.
      await page.setViewportSize({ width, height: 1600 });
      if (size === 'narrow') await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
      const show = async (name: string, shown: Locator) => {
        await shown.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
        // The whole text fits the width of the window.
        expect(await shown.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
        await picture(page, `${name}-${size}`, [shown]);
      };

      // Both are added with write access: this FAKE Mac then has a task in each, and neither ends when it is asked to.
      const form = folders.getByRole('form', { name: '授權這個資料夾' });
      const rows = folders.getByRole('list', { name: '已授權的資料夾' }).getByRole('listitem');
      for (const count of [2, 3]) {
        await folders.getByRole('button', { name: '加入資料夾…' }).click();
        await form.getByRole('radio', { name: '讀寫' }).check();
        await form.getByRole('button', { name: '授權', exact: true }).click();
        await expect(rows).toHaveCount(count);
      }

      const question = folders.getByRole('alertdialog', { name: '撤銷確認' });
      const revoke = async (name: string) => {
        await rows.filter({ hasText: name }).getByRole('button', { name: '撤銷', exact: true }).click();
        await expect(question.getByRole('paragraph')).toHaveText(`有工作，或之前的工作留下的程式，正在使用「${name}」。撤銷後會要求它們停下來，`
          + '已寫出的檔案不會收回。如果工作在背景留下程式，重新開機可以確定停止。');
      };
      const stopAndRevoke = question.getByRole('button', { name: '要求停下並撤銷', exact: true });

      await revoke('客戶提案（假資料）');
      await show('folder-revoke-question', question);
      await stopAndRevoke.click();
      const answer = folders.getByRole('status');
      await expect(answer).toHaveText('已撤銷，新的工作不能再用。已要求 1 件正在使用的工作停下來。已寫出的檔案不會收回。'
        + '如果工作在背景留下程式，重新開機可以確定停止。');
      await expect(rows).toHaveCount(2);
      await show('folder-revoke-answer', answer);

      await revoke('報價');
      await stopAndRevoke.click();
      const goesOn = folders.getByRole('alert').filter({ hasText: '「報價」' });
      await expect(goesOn).toHaveText('「報價」已經撤銷，新的工作不能再用。但還有工作沒有停下來，現在可能還在讀寫這個資料夾。'
        + '這一頁開著時會自己重新檢查。如果工作在背景留下程式，重新開機可以確定停止。');
      await expect(answer).toHaveCount(0);
      await expect(rows).toHaveCount(1);
      await show('folder-still-stopping', goesOn);

      await revoke('會議紀錄');
      await stopAndRevoke.click();
      const restart = folders.getByRole('alert').filter({ hasText: '「會議紀錄」' });
      await expect(restart).toHaveText('「會議紀錄」已經撤銷，新的工作不能再用。但無法確認之前的工作是否停下來了，可能還在讀寫這個資料夾。'
        + '要確定停下來，請把這台 Mac 重新開機。');
      await expect(rows).toHaveCount(0);
      await show('folder-restart-now', restart);
    });
  }

  test('Computer Use：兩項權限都開才能打開總開關；放寬要按確認鈕、不是真人的點擊不生效；密碼 App 固定不開放；我的瀏覽器要警告；收回「這次對話都允許」', async ({ browser }) => {
    const mac = await settings(browser, 'mockUrl');
    await tab(mac, '讓 AI 操作電腦').click();
    const cu = mac.getByRole('region', { name: '讓 AI 操作電腦和瀏覽器' });
    const main = cu.getByRole('switch', { name: /允許 AI 操作電腦/ });
    await expect(main).toBeDisabled();
    // The page scrolls inside .main, so a section taller than the window is pictured at the wrong place. Make room for all of it.
    await mac.page().setViewportSize({ width: 1280, height: 1600 });
    await cu.scrollIntoViewIfNeeded();
    await expect(cu).toBeInViewport({ ratio: 0.99 });
    await cu.screenshot({ path: test.info().outputPath('s6p-38a-computer-use.png') });
    await cu.getByRole('list', { name: 'macOS 權限' }).getByRole('button', { name: '打開系統設定' }).click();
    await expect(main).toBeEnabled();
    const widen = cu.getByRole('alertdialog', { name: '確認放寬' });
    const refused = cu.getByRole('alert').filter({ hasText: '這個點擊不是真人操作，已拒絕。' });
    await main.click();
    await expect(widen).toContainText('允許 AI 操作電腦？');
    await expect(main).not.toBeChecked();
    await widen.getByRole('button', { name: '確定打開' }).dispatchEvent('click');
    await expect(refused).toBeVisible();
    await expect(main).not.toBeChecked();
    await main.click();
    await widen.getByRole('button', { name: '確定打開' }).click();
    await expect(main).toBeChecked();
    await expect(refused).toHaveCount(0);

    const apps = cu.getByRole('list', { name: 'App 清單' });
    const mail = apps.getByRole('combobox', { name: '郵件 的設定' });
    await expect(apps.getByRole('listitem').filter({ hasText: '密碼' })).toContainText('不開放');
    await expect(apps.getByRole('combobox', { name: '密碼 的設定' })).toHaveCount(0);
    await mail.selectOption({ label: '允許' });
    await expect(widen).toContainText('允許 Agent 操作「郵件」？');
    await widen.getByRole('button', { name: '確定允許' }).dispatchEvent('click');
    await expect(refused).toBeVisible();
    await expect(mail).not.toHaveValue('allow');
    await mail.selectOption({ label: '允許' });
    await widen.getByRole('button', { name: '確定允許' }).click();
    await expect(mail).toHaveValue('allow');
    // Narrowing goes out at once, with no confirm.
    await mail.selectOption({ label: '不允許' });
    await expect(mail).toHaveValue('deny');
    await expect(widen).toHaveCount(0);

    const mine = cu.getByRole('radio', { name: '我平常用的瀏覽器' });
    await mine.click();
    await widen.getByRole('button', { name: '確定改用' }).dispatchEvent('click');
    await expect(refused).toBeVisible();
    await expect(mine).not.toBeChecked();
    await expect(cu.getByRole('note')).toHaveCount(0);
    await mine.click();
    await widen.getByRole('button', { name: '確定改用' }).click();
    await expect(mine).toBeChecked();
    await expect(cu.getByRole('note')).toContainText('已登入的帳號');
    await main.click();
    await expect(main).not.toBeChecked();
    await expect(widen).toHaveCount(0);

    const grants = cu.getByRole('list', { name: '這次對話都允許' });
    await grants.getByRole('listitem').filter({ hasText: '研究助理（假資料） · Safari' }).getByRole('button', { name: '收回' }).click();
    await expect(grants.getByRole('listitem')).toHaveCount(1);
    await expect(grants).toContainText('研究助理（假資料） · 擴充工具 search_docs');
    await expect(grants).toContainText('擴充工具代號 0a1b0a1b。');
    await grants.getByRole('button', { name: '收回' }).click();
    await expect(cu).toContainText('目前沒有。');
  });

  test('Skills 與 MCP：逐項打開；MCP 工具清單變動要先確認', async ({ browser }) => {
    const mac = await settings(browser, 'mockUrl');
    await tab(mac, '擴充工具（進階）').click();
    const ext = mac.getByRole('region', { name: '我的擴充工具' });
    const claudeMd = ext.getByRole('switch', { name: /載入我的 CLAUDE.md/ });
    await expect(claudeMd).not.toBeChecked();
    await ext.screenshot({ path: test.info().outputPath('s6p-38a-extensions.png') });
    await claudeMd.check();
    await expect(claudeMd).toBeChecked();
    const files = ext.getByRole('list', { name: 'MCP' }).getByRole('listitem').filter({ hasText: 'local-files' });
    await expect(files).toContainText('確認前不會使用');
    await files.getByRole('button', { name: '確認新的工具清單' }).click();
    await expect(files).toContainText('已啟用');
    await expect(files.getByRole('button', { name: '確認新的工具清單' })).toHaveCount(0);
  });

  test('長時間工作：預設不限，設上限後儲存', async ({ browser }) => {
    const mac = await settings(browser, 'mockUrl');
    await tab(mac, '長時間工作').click();
    const limits = mac.getByRole('form', { name: '長時間工作' });
    const turns = limits.getByRole('group', { name: '每件工作最多回合' });
    await expect(turns.getByRole('checkbox', { name: '不限' })).toBeChecked();
    const note = limits.getByText('調小保存天數，或把上限調高、改成不限時，桌面 App 會先跳出視窗問你一次。', { exact: true });
    await expect(note).toBeVisible();
    await limits.screenshot({ path: test.info().outputPath('s6p-38a-work-limits.png') });
    const page = limits.page();
    const wide = page.viewportSize() ?? { width: 1280, height: 720 };
    // Taller than a real phone, so the bars at the top and the bottom cover nothing of the form.
    await page.setViewportSize({ width: 390, height: 1300 });
    await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
    await note.scrollIntoViewIfNeeded();
    // Visible is not enough: the menu may lie over the sentence.
    await expect.poll(() => note.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    // The whole sentence and the form fit the width of a phone.
    for (const part of [note, limits]) {
      expect(await part.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      const box = await part.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
    }
    await limits.screenshot({ path: test.info().outputPath('s6p-38a-work-limits-phone.png') });
    await page.setViewportSize(wide);
    await turns.getByRole('checkbox', { name: '不限' }).uncheck();
    await turns.getByRole('spinbutton', { name: '每件工作最多回合' }).fill('40');
    await expect(limits.getByRole('spinbutton', { name: '對話紀錄保存天數' })).toHaveValue('90');
    await limits.getByRole('button', { name: '儲存' }).click();
    await expect(limits.getByRole('status')).toHaveText('已儲存，下一件工作開始生效。');
  });
});
