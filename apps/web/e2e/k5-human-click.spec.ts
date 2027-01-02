import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { category, openAgent, questionAtBothWidths } from './nav.ts';
import { picture } from './picture.ts';
import { DESKTOP_PROTOCOL } from '../src/desktop-ipc.tsx';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const slow = { timeout: 15_000 };

interface Call { cmd: string; args: Record<string, unknown> }
interface FakeDesktop { calls: Call[]; click: string; touchId: boolean; signing: string; bridge: string | null }
declare global {
  interface Window { __k5: FakeDesktop }
}

// The fake desktop app, only on the mock page (sign-in stays a plain browser page).
function fakeDesktop({ mockOrigin, protocol }: { mockOrigin: string; protocol: number }) {
  if (location.origin !== mockOrigin) return;
  const messages: Record<string, string> = {
    not_human: '這個點擊不是真人操作，已拒絕。',
    not_mouse: '請直接用滑鼠或觸控板按這個按鈕。',
  };
  const k5: FakeDesktop = { calls: [], click: 'ok', touchId: true, signing: 'not_paired', bridge: null };
  window.__k5 = k5;
  Object.assign(window, {
    isTauri: true,
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args: Record<string, unknown>) => {
        // The page checks the command version first (desktop-ipc.tsx) and calls nothing else when it differs.
        if (cmd === 'desktop_protocol') return Promise.resolve(protocol);
        k5.calls.push({ cmd, args: JSON.parse(JSON.stringify(args)) as Record<string, unknown> });
        if (cmd === 'confirm_human_click') {
          // Like the app (notch.rs check_press): a stop the page saw the person's own key on needs no mouse.
          const keyed = args['action'] === 'stop' && (args['click'] as { keyboard?: boolean }).keyboard === true;
          // Tauri rejects with the command's error value: here the app's {code, message}.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return k5.click === 'ok' || keyed ? Promise.resolve(null) : Promise.reject({ code: k5.click, message: messages[k5.click] ?? '拒絕' });
        }
        if (cmd === 'this_bridge') return Promise.resolve({ bridge_id: k5.bridge, repair_needed: false });
        if (cmd === 'desktop_confirm' && k5.signing === 'signed') return Promise.resolve({ proof: 'P'.repeat(86), bridge_id: k5.bridge });
        // Otherwise it does not sign. 'not_paired' (unless a test says otherwise): the page confirms the same click the old way.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        if (cmd === 'desktop_confirm') return Promise.reject(k5.signing);
        if (cmd === 'confirm_with_touch_id') return Promise.resolve(k5.touchId);
        return Promise.reject(new Error('not in this fake: ' + cmd));
      },
      transformCallback: () => 0,
    },
  });
}

async function openMock(page: Page) {
  await page.addInitScript(fakeDesktop, { mockOrigin: new URL(configUrl('mockUrl')).origin, protocol: DESKTOP_PROTOCOL });
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByRole('navigation', { name: '工作區' })).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  await expect(page.getByRole('navigation', { name: '工作區' })).toBeVisible();
  expect(await page.evaluate(() => typeof window.__k5)).toBe('object');
}

const setClick = (page: Page, click: string, touchId = true) =>
  page.evaluate(([value, passed]) => { window.__k5.click = value as string; window.__k5.touchId = passed as boolean; }, [click, touchId]);
/** How the app refuses to sign from now on. */
const refuseToSign = (page: Page, answer: string) => page.evaluate(value => { window.__k5.signing = value; }, answer);
const calls = (page: Page, cmd: string) => page.evaluate(name => window.__k5.calls.filter(call => call.cmd === name), cmd);

async function openDm(page: Page, name: string) {
  await openAgent(page, name);
  await expect(page.getByRole('heading', { name: '私訊：' + name })).toBeVisible();
  return page.getByRole('textbox', { name: '給 Agent 的訊息' });
}

test('核准卡、放寬卡、停止：桌面 App 不認這次點擊就送不出去；認了才送，並送出點擊的位置和按鈕範圍', async ({ page }) => {
  await openMock(page);
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);

  await setClick(page, 'not_human');
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(card.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await card.getByRole('button', { name: '拒絕', exact: true }).click();
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: '核准這一次' })).toBeEnabled();
  const asked = await calls(page, 'confirm_human_click');
  expect(asked.map(call => call.args['action'])).toEqual(['approve', 'reject']);
  const first = asked[0]?.args['click'] as { detail: number; x: number; y: number; rect: { left: number; top: number; width: number; height: number } };
  expect(first.detail).toBe(1);
  expect(first.x).toBeGreaterThanOrEqual(first.rect.left);
  expect(first.x).toBeLessThanOrEqual(first.rect.left + first.rect.width);
  expect(first.y).toBeGreaterThanOrEqual(first.rect.top);
  expect(first.y).toBeLessThanOrEqual(first.rect.top + first.rect.height);

  await setClick(page, 'ok');
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(page.getByRole('status', { name: '核准卡：對外寄出郵件（假資料）' })).toContainText('已同意');

  await input.fill('[放寬] 發到頻道');
  await input.press('Enter');
  const raise = page.getByRole('region', { name: /^放寬卡：/ });
  await expect(raise).toBeVisible(slow);
  await setClick(page, 'not_human');
  await raise.getByRole('button', { name: '只放寬這件工作' }).click();
  await expect(raise.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await raise.getByRole('button', { name: '不放寬' }).click();
  await expect(raise.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await expect(raise).toBeVisible();
  expect((await calls(page, 'confirm_human_click')).slice(-2).map(call => call.args['action'])).toEqual(['approve', 'reject']);
  await setClick(page, 'ok');
  await raise.getByRole('button', { name: '只放寬這件工作' }).click();
  await expect(page.getByRole('status', { name: /^放寬卡：/ })).toContainText('已同意');

  await input.fill('[慢] 長時間的工作');
  await input.press('Enter');
  const turn = page.getByRole('list', { name: 'Agent 私訊' }).locator('.turn').last();
  await expect(turn.getByRole('list', { name: '步驟' })).toContainText('慢工作 1/30', slow);
  await setClick(page, 'not_human');
  const stop = page.getByRole('button', { name: '停止', exact: true });
  await stop.click();
  await expect(page.getByRole('alert').filter({ hasText: '這個點擊不是真人操作，已拒絕。' })).toBeVisible();
  await expect(stop).toBeVisible();
  await expect(turn).not.toContainText('你停止了這項工作。');
  await setClick(page, 'ok');
  await stop.click();
  await expect(turn).toContainText('你停止了這項工作。');
  expect((await calls(page, 'confirm_human_click')).slice(-2).map(call => call.args['action'])).toEqual(['stop', 'stop']);
});

test('只用鍵盤：改用 Touch ID，提示是固定的一句、不含 Agent 寫的內容；沒通過就不送', async ({ page }) => {
  await openMock(page);
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);

  await setClick(page, 'not_mouse', false);
  await card.getByRole('button', { name: '核准這一次' }).focus();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('alert')).toHaveText('沒有通過 Touch ID 或密碼確認，沒有送出。');
  await expect(card).toBeVisible();

  await setClick(page, 'not_mouse', true);
  await card.getByRole('button', { name: '核准這一次' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status', { name: '核准卡：對外寄出郵件（假資料）' })).toContainText('已同意');
  const prompts = await calls(page, 'confirm_with_touch_id');
  expect(prompts.map(call => call.args)).toEqual([{ action: 'approve', subject: '' }, { action: 'approve', subject: '' }]);
});

test('用鍵盤停自己的工作不問 Touch ID：Return 和 Space 都是；停全公司照樣問，沒通過就不停', async ({ page }) => {
  await openMock(page);
  const input = await openDm(page, '研究助理');
  await input.fill('[慢] 長時間的工作');
  await input.press('Enter');
  const turn = page.getByRole('list', { name: 'Agent 私訊' }).locator('.turn').last();
  await expect(turn.getByRole('list', { name: '步驟' })).toContainText('慢工作 1/30', slow);
  // No mouse, and Touch ID would fail: only the keyboard way lets a press through.
  await setClick(page, 'not_mouse', false);

  await page.getByRole('button', { name: '停止', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(turn).toContainText('你停止了這項工作。');

  const stop = page.getByRole('button', { name: '停止 Agent 工作' });
  const menu = page.getByRole('dialog', { name: '要停哪些 Agent 工作？' });
  await stop.click();
  await menu.getByRole('button', { name: /^停全公司/ }).click();
  const question = page.getByRole('alertdialog', { name: /^確定停止全公司/ });
  await expect(question).toBeVisible();
  // A press in the first half second of the question does not count.
  await page.waitForTimeout(700);
  await question.getByRole('button', { name: '確定停全公司' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: '沒有通過 Touch ID 或密碼確認，沒有送出。' })).toBeVisible();

  await stop.click();
  await menu.getByRole('button', { name: /^停我的/ }).focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('status').filter({ hasText: /^已停止 \d+ 件$/ })).toBeVisible();

  const asked = (await calls(page, 'confirm_human_click')).map(call => [call.args['action'], (call.args['click'] as { keyboard?: boolean }).keyboard]);
  expect(asked).toEqual([['stop', true], ['stop_all', undefined], ['stop', true]]);
  expect((await calls(page, 'confirm_with_touch_id')).map(call => call.args)).toEqual([{ action: 'stop_all', subject: '' }]);
});

test('首頁的決定卡和核准卡、幕僚裡的核准卡、停止：不認這次點擊就不送', async ({ page }) => {
  await openMock(page);
  const needsMe = page.getByRole('region', { name: /^要你處理/ });

  const decision = needsMe.getByRole('article', { name: '決定卡：報告要用哪個版本？' });
  await expect(decision).toBeVisible(slow);
  await decision.getByRole('radio', { name: /完整報告/ }).check();
  await setClick(page, 'not_human');
  await decision.getByRole('button', { name: /並送出$/ }).click();
  await expect(decision.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await expect(decision).toContainText('等你決定');
  await setClick(page, 'ok');
  await decision.getByRole('button', { name: /並送出$/ }).click();
  await expect(needsMe.getByRole('status', { name: '決定卡：報告要用哪個版本？' })).toContainText('已選「完整報告」');

  const approval = needsMe.getByRole('article', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(approval).toBeVisible(slow);
  await setClick(page, 'not_human');
  for (const name of ['核准', '拒絕', '保留草稿']) {
    await approval.getByRole('button', { name, exact: true }).click();
    await expect(approval.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  }
  await expect(approval).toContainText('等你');
  expect((await calls(page, 'confirm_human_click')).slice(-3).map(call => call.args['action'])).toEqual(['approve', 'reject', 'decide']);
  await setClick(page, 'ok');
  await approval.getByRole('button', { name: '核准', exact: true }).click();
  await expect(approval).toHaveCount(0);

  // 幕僚: @ an agent with [A3]; its approval card sits in the staff thread.
  await category(page, 'Agent');
  await page.getByRole('button', { name: /^我的幕僚/ }).click();
  const composer = page.getByRole('textbox', { name: '給幕僚的訊息' });
  await composer.fill('@寫作助理');
  await page.getByRole('option', { name: /^寫作助理/ }).click();
  await composer.pressSequentially(' [A3] 寄給客戶');
  await page.getByRole('button', { name: '送出', exact: true }).click();
  const staffCard = page.getByRole('article', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(staffCard).toBeVisible(slow);
  await setClick(page, 'not_human');
  await staffCard.getByRole('button', { name: '核准', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '這個點擊不是真人操作，已拒絕。' })).toBeVisible();
  await expect(staffCard).toContainText('待決定');

  // 「停止」: the first press only opens the menu; 停我的 is the one that sends.
  await page.getByRole('button', { name: '停止 Agent 工作' }).click();
  await page.getByRole('dialog', { name: '要停哪些 Agent 工作？' }).getByRole('button', { name: /^停我的/ }).click();
  await expect(page.getByRole('alert').filter({ hasText: '這個點擊不是真人操作，已拒絕。' }).first()).toBeVisible();
  await expect(staffCard).toContainText('待決定');
  await setClick(page, 'ok');
  await page.getByRole('button', { name: '停止 Agent 工作' }).click();
  await page.getByRole('dialog', { name: '要停哪些 Agent 工作？' }).getByRole('button', { name: /^停我的/ }).click();
  await expect(page.getByRole('status').filter({ hasText: /^已停止 \d+ 件$/ })).toBeVisible();
  expect((await calls(page, 'confirm_human_click')).slice(-2).map(call => call.args['action'])).toEqual(['stop', 'stop']);
});

test('人員與權限的進階：公司 Agent 變更的確認和拒絕，不認這次點擊就不送', async ({ page }) => {
  await openMock(page);
  await page.goto(configUrl('mockUrl') + '/#/people/advanced');
  const row = page.getByRole('list', { name: '待確認的公司 Agent 變更' }).locator('li').filter({ hasText: '產品經理' });
  await expect(row).toContainText(`Alice 提議將公司 Agent「產品經理」從 ${defaultTierLabels.outer} 升為 ${defaultTierLabels.inner}`);
  const refused = page.locator('p.error').filter({ hasText: '這個點擊不是真人操作，已拒絕。' }).first();

  await setClick(page, 'not_human');
  await row.getByRole('button', { name: '確認' }).click();
  await expect(refused).toBeVisible();
  await row.getByRole('button', { name: '拒絕' }).click();
  await expect(refused).toBeVisible();
  await expect(row).toContainText(`待另一位${defaultTierLabels.core}確認`);
  expect((await calls(page, 'confirm_human_click')).map(call => call.args['action'])).toEqual(['approve', 'reject']);

  // Confirmed by the app, it reaches the (fake) server, which does not keep confirmations and answers 404.
  await setClick(page, 'ok');
  await row.getByRole('button', { name: '確認' }).click();
  await expect(page.locator('p.error').filter({ hasText: '找不到這筆資料。請重新整理後再試。' }).first()).toBeVisible();
});

test('保留的草稿：取消工作不認這次點擊就不送', async ({ page }) => {
  await openMock(page);
  const needsMe = page.getByRole('region', { name: /^要你處理/ });
  const name = '對外寄出郵件（假資料）';
  const card = needsMe.getByRole('article', { name: '核准卡：' + name });
  await expect(card).toBeVisible(slow);
  await card.getByRole('button', { name: '保留草稿' }).click();
  const kept = needsMe.getByRole('article', { name: '保留的草稿：' + name });
  await expect(kept).toBeVisible();

  await setClick(page, 'not_human');
  await kept.getByRole('button', { name: '取消工作' }).click();
  await expect(kept.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await expect(kept).toContainText('工作暫停中');
  expect((await calls(page, 'confirm_human_click')).map(call => call.args['action'])).toEqual(['decide', 'stop']);
  await setClick(page, 'ok');
  await kept.getByRole('button', { name: '取消工作' }).click();
  await expect(kept).toHaveCount(0);
});

test('核准卡編輯：打開編輯不問桌面 App；送出編輯後版本就是核准，不認這次點擊就不送', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '核准卡編輯目前只在本機預覽的假資料提供。');
  await openMock(page);
  const needsMe = page.getByRole('region', { name: /^要你處理/ });
  const name = '對外寄出郵件（假資料）';
  const card = needsMe.getByRole('article', { name: '核准卡：' + name });
  await expect(card).toBeVisible(slow);

  await setClick(page, 'not_human');
  await card.getByRole('button', { name: '編輯', exact: true }).click();
  const editor = card.getByRole('region', { name: '編輯內文' });
  await expect(editor).toBeVisible();
  expect(await calls(page, 'confirm_human_click')).toEqual([]);
  const body = editor.getByRole('textbox', { name: '內文' });
  await body.fill((await body.inputValue()).replace('下週進行驗收', '下週三下午驗收'));
  await editor.getByRole('button', { name: '送出編輯後版本' }).click();
  await expect(card.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await expect(editor).toBeVisible();
  await expect(card).toContainText('等你');
  expect((await calls(page, 'confirm_human_click')).map(call => call.args['action'])).toEqual(['approve']);

  await setClick(page, 'ok');
  await editor.getByRole('button', { name: '送出編輯後版本' }).click();
  await expect(card).toHaveCount(0);
  await expect(needsMe.getByRole('article', { name: '已編輯後送出：' + name })).toBeVisible();
  expect((await calls(page, 'confirm_human_click')).map(call => call.args['action'])).toEqual(['approve', 'approve']);
});

test('人員與權限的進階：交接主要管理員，不認這次點擊就不送', async ({ page }) => {
  await openMock(page);
  await page.goto(configUrl('mockUrl') + '/#/people/advanced');
  const handover = page.getByRole('region', { name: '交接主要管理員' });
  await expect(handover).toContainText('現在是你', slow);
  const actions = async () => (await calls(page, 'confirm_human_click')).map(call => call.args['action']);
  await handover.getByRole('combobox', { name: /^接手的人/ }).selectOption({ label: 'Alice' });
  const dialog = page.getByRole('dialog', { name: '把主要管理員交給Alice？' });

  // Refused: the dialog closes, the card says why; nothing is handed over.
  await setClick(page, 'not_human');
  await handover.getByRole('button', { name: '交給他…' }).click();
  // The dialog starts on 取消: Enter right away hands nothing over.
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  await dialog.getByRole('button', { name: '確定交接' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(handover.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await expect(handover).toContainText('現在是你');
  expect(await actions()).toEqual(['approve']);

  // Taken as a person's own: the (fake) server hands it over; only the sentence stays.
  await setClick(page, 'ok');
  await handover.getByRole('button', { name: '交給他…' }).click();
  await dialog.getByRole('button', { name: '確定交接' }).click();
  await expect(handover).toContainText('主要管理員是Alice。只有Alice能交接。');
  await expect(handover.getByRole('button')).toHaveCount(0);
  expect(await actions()).toEqual(['approve', 'approve']);
  await page.getByRole('navigation', { name: '人員與權限的分頁' }).getByRole('button', { name: '人員', exact: true }).click();
  await expect(page.locator('li[data-member="usr_mock_alice"]')).toContainText('主要管理員');
});

test('人員與權限：改身分、移除成員，不認這次點擊就不送', async ({ page }) => {
  await openMock(page);
  await page.goto(configUrl('mockUrl') + '/#/people');
  const open = page.getByRole('button', { name: `Carol 的身分：${defaultTierLabels.outer}` });
  await expect(open).toBeVisible(slow);
  const dialog = page.getByRole('dialog', { name: 'Carol 的身分' });
  const carol = page.locator('li[data-member="usr_mock_carol"]');
  const actions = async () => (await calls(page, 'confirm_human_click')).map(call => call.args['action']);

  // Carol to inner: refused, the dialog stays and says why; she stays outer.
  await setClick(page, 'not_human');
  await open.click();
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  await dialog.getByRole('button', { name: `確定改成${defaultTierLabels.inner}` }).click();
  await expect(dialog.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeVisible();

  // Remove Carol: refused, she stays on the list.
  await open.click();
  await dialog.getByRole('button', { name: '移除 Carol…' }).click();
  const remove = page.getByRole('dialog', { name: '移除 Carol' });
  await remove.getByRole('button', { name: '確定移除' }).click();
  await expect(remove.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await remove.getByRole('button', { name: '返回' }).click();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(carol).toHaveCount(1);
  expect(await actions()).toEqual(['approve', 'approve']);

  // Taken as a person's own: the (fake) server changes her.
  await setClick(page, 'ok');
  await open.click();
  await dialog.getByRole('radio', { name: new RegExp(`^${defaultTierLabels.inner}`) }).check();
  await dialog.getByRole('button', { name: `確定改成${defaultTierLabels.inner}` }).click();
  await expect(dialog).toHaveCount(0);
  await expect(carol.getByRole('button', { name: `Carol 的身分：${defaultTierLabels.inner}` })).toBeVisible();
});

test('幕僚交辦的工作卡：停止和全部取消，不認這次點擊就不送', async ({ page }) => {
  await openMock(page);
  await category(page, 'Agent');
  await page.getByRole('button', { name: /^我的幕僚/ }).click();
  const composer = page.getByRole('textbox', { name: '給幕僚的訊息' });
  await composer.fill('@寫作助理');
  await page.getByRole('option', { name: /^寫作助理/ }).click();
  await composer.pressSequentially(' @研究助理');
  await page.getByRole('option', { name: /^研究助理/ }).click();
  await composer.pressSequentially(' [慢] 兩件長工作');
  await page.getByRole('button', { name: '送出', exact: true }).click();
  const group = page.getByRole('group', { name: '同一則請求的 2 項工作' });
  await expect(group).toContainText('2 項還沒結束', slow);
  const refused = group.getByRole('alert');
  const actions = async () => (await calls(page, 'confirm_human_click')).map(call => call.args['action']);

  // One task card: refused, both tasks stay open; confirmed, that one is cancelled.
  await setClick(page, 'not_human');
  await group.getByRole('button', { name: /^停止工作/ }).first().click();
  await expect(refused).toHaveText('這個點擊不是真人操作，已拒絕。');
  await expect(group).toContainText('2 項還沒結束');
  await setClick(page, 'ok');
  await group.getByRole('button', { name: /^停止工作/ }).first().click();
  await expect(group).toContainText('1 項還沒結束');

  // 全部取消: refused, the other task stays open; confirmed, the request ends.
  await setClick(page, 'not_human');
  await group.getByRole('button', { name: '全部取消' }).click();
  await expect(refused).toHaveText('這個點擊不是真人操作，已拒絕。');
  await expect(group).toContainText('1 項還沒結束');
  await setClick(page, 'ok');
  await group.getByRole('button', { name: '全部取消' }).click();
  await expect(group).toContainText('都已結束');
  expect(await actions()).toEqual(['stop', 'stop', 'stop', 'stop']);
});

const notSigned = '這台 Mac 沒有簽名，沒有送出。請重新整理頁面，再試一次。';
const noTouchId = '沒有通過 Touch ID 或密碼確認，沒有送出。';
// Tall enough for a whole card with its message in one picture.
const tall = { width: 1280, height: 1000 };
/** What the server answers when the page asks whether an approve needs the app's signature now. It says yes while the
 *  person's Computer Use may run; the API here has none, so the tests that sign say yes themselves. */
const proofNeeded = (page: Page, needed: boolean) =>
  page.route('**/api/computer-use/proof-needed', route => route.fulfill({ json: { needed } }));
/** What the app was asked to sign, in order. */
const toSign = async (page: Page) => (await calls(page, 'desktop_confirm'))
  .map(call => (call.args['input'] as { fields: Record<string, string> }).fields);

test('首頁的決定卡和核准卡：App 不簽就不送，卡片說原因、還在等你', async ({ page }) => {
  await page.setViewportSize(tall);
  await proofNeeded(page, true);
  await openMock(page);
  const needsMe = page.getByRole('region', { name: /^要你處理/ });
  const decision = needsMe.getByRole('article', { name: '決定卡：報告要用哪個版本？' });
  await expect(decision).toBeVisible(slow);
  await decision.getByRole('radio', { name: /完整報告/ }).check();
  await refuseToSign(page, 'refused');
  await decision.getByRole('button', { name: /並送出$/ }).click();
  await expect(decision.getByRole('alert')).toHaveText(notSigned);
  await expect(decision).toContainText('等你決定');
  await questionAtBothWidths(page, decision, test.info(), 'not-signed-decision');

  const approval = needsMe.getByRole('article', { name: '核准卡：對外寄出郵件（假資料）' });
  const approve = approval.getByRole('button', { name: '核准', exact: true });
  // The app's own sentence is shown as it is; an English error of the app's framework is not.
  for (const [answer, words] of [['Command desktop_confirm not found', notSigned],
    ['正在更新伺服器連線，請稍後再試。', '正在更新伺服器連線，請稍後再試。'], ['not_mouse', noTouchId]] as const) {
    await refuseToSign(page, answer);
    await approve.click();
    await expect(approval.getByRole('alert')).toHaveText(words);
  }
  await expect(approval).toContainText('等你');
  await questionAtBothWidths(page, approval, test.info(), 'not-signed-approval');
  // Asked once per press, for the person signed in; the old way is not tried after a refusal.
  const asked = await toSign(page);
  expect(asked.map(fields => fields['kind'])).toEqual(['decision', 'approval', 'approval', 'approval']);
  for (const fields of asked) {
    expect(fields).toMatchObject({ scope: 'once', user_id: expect.stringMatching(/^usr_/), tenant_id: expect.stringMatching(/^tnt_/) });
  }
  expect(await calls(page, 'confirm_human_click')).toEqual([]);
  expect(await calls(page, 'confirm_with_touch_id')).toEqual([]);

  // A Mac that is not paired sends it the old way.
  await refuseToSign(page, 'not_paired');
  await approve.click();
  await expect(approval).toHaveCount(0);
  expect(await calls(page, 'confirm_human_click')).toHaveLength(1);
});

test('對話裡的核准卡和放寬卡：App 不簽就不送，卡片說原因、還在等你', async ({ page }) => {
  await page.setViewportSize(tall);
  await proofNeeded(page, true);
  await openMock(page);
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  await refuseToSign(page, 'not_mouse');
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(card.getByRole('alert')).toHaveText(noTouchId);
  await expect(card).toContainText('等你核准');
  await questionAtBothWidths(page, card, test.info(), 'not-signed-conversation');
  await refuseToSign(page, 'not_paired');
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(page.getByRole('status', { name: '核准卡：對外寄出郵件（假資料）' })).toContainText('已同意');

  await input.fill('[放寬] 發到頻道');
  await input.press('Enter');
  const raise = page.getByRole('region', { name: /^放寬卡：/ });
  await expect(raise).toBeVisible(slow);
  await refuseToSign(page, 'refused');
  await raise.getByRole('button', { name: '只放寬這件工作' }).click();
  await expect(raise.getByRole('alert')).toHaveText(notSigned);
  await expect(raise).toContainText('等你');
  await questionAtBothWidths(page, raise, test.info(), 'not-signed-raise');
  expect((await toSign(page)).map(fields => fields['kind'])).toEqual(['approval', 'approval', 'approval']);
  expect(await calls(page, 'confirm_human_click')).toHaveLength(1);
});

const thisMac = (page: Page, bridge: string) => page.evaluate(value => { window.__k5.bridge = value; }, bridge);
const allowTool = '這次對話、這個工具都允許';
/** Pictures of a whole card with, or without, the button for the conversation: a card that differs is not found, at either width. */
const allowToolPictures = (page: Page, card: Locator, button: 'with' | 'without', name: string) => {
  const allow = page.getByRole('button', { name: allowTool });
  return questionAtBothWidths(page, card.filter(button === 'with' ? { has: allow } : { hasNot: allow }), test.info(), name);
};

test('MCP 核准卡：開卡的那台 Mac 才有整段對話的按鈕；App 不簽就不送，簽了才送', async ({ page }) => {
  await page.setViewportSize(tall);
  await openMock(page);
  await thisMac(page, 'brg_mock');
  const input = await openDm(page, '研究助理');
  await input.fill('[MCP] 找週報');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：mcp.mock.search' });
  await expect(card).toBeVisible(slow);
  const allow = card.getByRole('button', { name: allowTool });
  await expect(allow).toBeVisible();
  await expect(card).toContainText('24 小時內，這位 Agent 在這段對話裡用這個工具時，不管內容是什麼都不會再問。讀過機密資料或雲端硬碟的工作，仍然每次都問。要收回：到「設定 › 這台 Mac › 讓 AI 操作電腦」按「收回」，或回到交辦這件工作的那段對話，開新對話並送出第一則訊息。');
  await allowToolPictures(page, card, 'with', 'allow-tool');
  for (const [answer, words] of [['not_mouse', noTouchId], ['not_paired', notSigned]] as const) {
    await refuseToSign(page, answer);
    await allow.click();
    await expect(card.getByRole('alert')).toHaveText(words);
  }
  await expect(card).toContainText('等你核准');
  await refuseToSign(page, 'signed');
  await allow.click();
  await expect(page.getByRole('status', { name: '核准卡：mcp.mock.search' })).toContainText('已同意');
  expect((await toSign(page)).map(fields => [fields['kind'], fields['scope']])).toEqual(Array(3).fill(['approval', 'conversation_tool']));
  expect(await calls(page, 'confirm_human_click')).toEqual([]);
});

test('MCP 核准卡在首頁：開卡的那台 Mac 也有整段對話的按鈕', async ({ page }) => {
  await page.setViewportSize(tall);
  await openMock(page);
  await thisMac(page, 'brg_mock');
  const input = await openDm(page, '研究助理');
  await input.fill('[MCP] 找週報');
  await input.press('Enter');
  await expect(page.getByRole('region', { name: '核准卡：mcp.mock.search' }).getByRole('button', { name: allowTool })).toBeVisible(slow);
  await category(page, '首頁');
  const home = page.getByRole('article', { name: '核准卡：mcp.mock.search' });
  await expect(home.getByRole('button', { name: allowTool })).toBeVisible();
  await allowToolPictures(page, home, 'with', 'allow-tool-home');
});

test('MCP 核准卡在別台 Mac：首頁和對話裡都只有原本的按鈕', async ({ page }) => {
  await page.setViewportSize(tall);
  await openMock(page);
  await thisMac(page, 'brg_another');
  const input = await openDm(page, '研究助理');
  await input.fill('[MCP] 找週報');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：mcp.mock.search' });
  await expect(card.getByRole('button', { name: '核准這一次' })).toBeVisible(slow);
  // The page asked the app, and the answer was another Mac.
  await expect.poll(async () => (await calls(page, 'this_bridge')).length).toBeGreaterThan(0);
  await expect(card.getByRole('button', { name: allowTool })).toHaveCount(0);
  const asked = (await calls(page, 'this_bridge')).length;
  await category(page, '首頁');
  const home = page.getByRole('article', { name: '核准卡：mcp.mock.search' });
  await expect(home.getByRole('button', { name: '核准', exact: true })).toBeVisible();
  // The card on the home page asked too, and got the same answer.
  await expect.poll(async () => (await calls(page, 'this_bridge')).length).toBeGreaterThan(asked);
  await expect(home.getByRole('button', { name: allowTool })).toHaveCount(0);
  await allowToolPictures(page, home, 'without', 'allow-tool-other-mac-home');
});

const stepName = '核准卡：computer_use.click';
const allowApp = '這次對話、這個 App：看、捲動、打字都允許';
const allowAppPictures = (page: Page, card: Locator, name: string) =>
  questionAtBothWidths(page, card, test.info(), name, file => picture(page, file, [card]));

test('Agent 私訊的步驟卡：開卡的那台 Mac 才有整個 App 都允許的按鈕；App 不簽就不送，簽了才送', async ({ page }) => {
  await page.setViewportSize(tall);
  await openMock(page);
  await thisMac(page, 'brg_mock_mac');
  const input = await openDm(page, '研究助理');
  await input.fill('[操作App] 存檔');
  await input.press('Enter');
  const card = page.getByRole('region', { name: stepName });
  await expect(card).toBeVisible(slow);
  const allow = card.getByRole('button', { name: allowApp });
  await expect(allow).toBeVisible();
  await expect(card).toContainText('24 小時內，這位 Agent 在這段對話裡對這個 App 看畫面、捲動、在文字欄打字或填帳號名稱，不會再問。點按、按鍵、開網址、開 App、有換行的文字，以及從密碼庫填密碼和驗證碼，照樣每次問。'
    + '要收回：到「設定 › 這台 Mac › 讓 AI 操作電腦」按「收回」，或回到交辦這件工作的那段對話，開新對話並送出第一則訊息。');
  await expect(card).not.toContainText('每次都要你核准');
  await allowAppPictures(page, card.filter({ has: page.getByRole('button', { name: allowApp }) }), 'allow-app');
  for (const [answer, words] of [['not_mouse', noTouchId], ['not_paired', notSigned]] as const) {
    await refuseToSign(page, answer);
    await allow.click();
    await expect(card.getByRole('alert')).toHaveText(words);
  }
  await expect(card).toContainText('等你核准');
  await allowAppPictures(page, card, 'allow-app-not-signed');
  await refuseToSign(page, 'signed');
  await allow.click();
  await expect(page.getByRole('status', { name: stepName })).toContainText('已同意');
  expect((await toSign(page)).map(fields => [fields['kind'], fields['scope']])).toEqual(Array(3).fill(['computer_use_step', 'conversation_app']));
  expect(await calls(page, 'confirm_human_click')).toEqual([]);
});

test('Agent 私訊的步驟卡在別台 Mac：只有原本的按鈕，沒有整個 App 都允許', async ({ page }) => {
  await page.setViewportSize(tall);
  await openMock(page);
  await thisMac(page, 'brg_another');
  const input = await openDm(page, '研究助理');
  await input.fill('[操作App] 存檔');
  await input.press('Enter');
  const card = page.getByRole('region', { name: stepName });
  await expect(card.getByRole('button', { name: '核准這一次' })).toBeVisible(slow);
  // The page asked the app, and the answer was another Mac.
  await expect.poll(async () => (await calls(page, 'this_bridge')).length).toBeGreaterThan(0);
  await expect(card.getByRole('button', { name: allowApp })).toHaveCount(0);
  await allowAppPictures(page, card.filter({ hasNot: page.getByRole('button', { name: allowApp }) }), 'allow-app-other-mac');
});

test('公司 Agent 變更的確認：App 不簽就不送，畫面說原因、變更還在等', async ({ page }) => {
  await page.setViewportSize(tall);
  await proofNeeded(page, true);
  await openMock(page);
  await page.goto(configUrl('mockUrl') + '/#/people/advanced');
  const row = page.getByRole('list', { name: '待確認的公司 Agent 變更' }).locator('li').filter({ hasText: '產品經理' });
  await refuseToSign(page, 'refused');
  await row.getByRole('button', { name: '確認' }).click();
  const panel = page.locator('.waiting-changes');
  await expect(panel.getByRole('alert')).toHaveText(notSigned);
  await expect(row).toContainText(`待另一位${defaultTierLabels.core}確認`);
  await questionAtBothWidths(page, panel, test.info(), 'not-signed-tier-change');
  expect((await toSign(page)).map(fields => [fields['kind'], fields['answer']])).toEqual([['tier_change', 'confirm']]);
  expect(await calls(page, 'confirm_human_click')).toEqual([]);
});

test('首頁的核准卡：伺服器說現在不用證明，就不叫 App 簽；照舊確認這次點擊就送出', async ({ page }) => {
  await proofNeeded(page, false);
  await openMock(page);
  const approval = page.getByRole('region', { name: /^要你處理/ }).getByRole('article', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(approval).toBeVisible(slow);
  await refuseToSign(page, 'refused');
  await approval.getByRole('button', { name: '核准', exact: true }).click();
  await expect(approval).toHaveCount(0);
  expect(await toSign(page)).toEqual([]);
  expect((await calls(page, 'confirm_human_click')).map(call => call.args['action'])).toEqual(['approve']);
});

test('對話裡新出現的核准卡：頁面先前聽到不用證明，卡片出現時再問一次，第一次按就叫 App 簽', async ({ page }) => {
  await page.setViewportSize(tall);
  let needed = false;
  await page.route('**/api/computer-use/proof-needed', route => route.fulfill({ json: { needed } }));
  await openMock(page);
  const input = await openDm(page, '研究助理');
  // From here the server wants a proof, as it does once a run that uses Computer Use has started.
  needed = true;
  await input.fill('[A3] 寄驗收摘要給客戶');
  const askedAgain = page.waitForResponse('**/api/computer-use/proof-needed');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);
  await askedAgain;
  await refuseToSign(page, 'refused');
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(card.getByRole('alert')).toHaveText(notSigned);
  await expect(card).toContainText('等你核准');
  await questionAtBothWidths(page, card, test.info(), 'asked-again-card');
  expect((await toSign(page)).map(fields => [fields['kind'], fields['answer']])).toEqual([['approval', 'approve']]);
  expect(await calls(page, 'confirm_human_click')).toEqual([]);
});
