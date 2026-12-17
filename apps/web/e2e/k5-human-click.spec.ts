import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { category } from './nav.ts';
import { DESKTOP_PROTOCOL } from '../src/desktop-ipc.tsx';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const slow = { timeout: 15_000 };

interface Call { cmd: string; args: Record<string, unknown> }
interface FakeDesktop { calls: Call[]; click: string; touchId: boolean }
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
  const k5: FakeDesktop = { calls: [], click: 'ok', touchId: true };
  window.__k5 = k5;
  Object.assign(window, {
    isTauri: true,
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args: Record<string, unknown>) => {
        // The page checks the command version first (desktop-ipc.tsx) and calls nothing else when it differs.
        if (cmd === 'desktop_protocol') return Promise.resolve(protocol);
        k5.calls.push({ cmd, args: JSON.parse(JSON.stringify(args)) as Record<string, unknown> });
        if (cmd === 'confirm_human_click') {
          // Tauri rejects with the command's error value: here the app's {code, message}.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return k5.click === 'ok' ? Promise.resolve(null) : Promise.reject({ code: k5.click, message: messages[k5.click] ?? '拒絕' });
        }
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
const calls = (page: Page, cmd: string) => page.evaluate(name => window.__k5.calls.filter(call => call.cmd === name), cmd);

async function openDm(page: Page, name: string) {
  await category(page, '訊息');
  await page.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: name + '（Agent）' }).click();
  await expect(page.getByRole('heading', { name: '私訊：' + name })).toBeVisible();
  return page.getByRole('textbox', { name: '給 Agent 的訊息' });
}

test('核准卡、表情、放寬卡、停止：桌面 App 不認這次點擊就送不出去；認了才送，並送出點擊的位置和按鈕範圍', async ({ page }) => {
  await openMock(page);
  const input = await openDm(page, '研究助理');
  await input.fill('[A3] 寄驗收摘要給客戶');
  await input.press('Enter');
  const card = page.getByRole('region', { name: '核准卡：對外寄出郵件（假資料）' });
  await expect(card).toBeVisible(slow);

  await setClick(page, 'not_human');
  await card.getByRole('button', { name: '核准這一次' }).click();
  await expect(card.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await card.getByRole('button', { name: '按 ✅（同意）' }).click();
  await expect(card.getByRole('alert')).toHaveText('這個點擊不是真人操作，已拒絕。');
  await card.getByRole('button', { name: '拒絕', exact: true }).click();
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: '核准這一次' })).toBeEnabled();
  const asked = await calls(page, 'confirm_human_click');
  expect(asked.map(call => call.args['action'])).toEqual(['approve', 'approve', 'reject']);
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
  await expect(raise).toBeVisible();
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

test('成員頁：公司 Agent 變更的確認和拒絕，不認這次點擊就不送', async ({ page }) => {
  await openMock(page);
  await page.goto(configUrl('mockUrl') + '/#/members');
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

test('成員頁：升為核心圈、移除成員、交出管理員，不認這次點擊就不送（管理員直接改）', async ({ page }) => {
  await openMock(page);
  await page.goto(configUrl('mockUrl') + '/#/members');
  const table = page.getByRole('table', { name: '成員與職等' });
  // The page error shows at the top and again in the company-Agent changes panel.
  const refused = page.locator('p.error').filter({ hasText: '這個點擊不是真人操作，已拒絕。' }).first();
  const actions = async () => (await calls(page, 'confirm_human_click')).map(call => call.args['action']);
  const bob = table.getByRole('combobox', { name: 'Bob 的職等' });
  await expect(bob).toHaveValue('inner', slow);

  // Promote Bob to core: refused, Bob stays inner; confirmed, the (fake) server makes him core.
  await bob.selectOption('core');
  const promote = page.getByRole('alertdialog', { name: `確認升為${defaultTierLabels.core}` });
  await setClick(page, 'not_human');
  await promote.getByRole('button', { name: `確定升為${defaultTierLabels.core}` }).click();
  await expect(refused).toBeVisible();
  await expect(bob).toHaveValue('inner');
  await setClick(page, 'ok');
  await promote.getByRole('button', { name: `確定升為${defaultTierLabels.core}` }).click();
  await expect(promote).toHaveCount(0);
  await expect(bob).toHaveValue('core');

  // Remove Carol.
  const carol = table.locator('tr').filter({ hasText: 'Carol' });
  await carol.getByRole('button', { name: '移除' }).click();
  const remove = page.getByRole('alertdialog', { name: '確認移除成員' });
  await setClick(page, 'not_human');
  await remove.getByRole('button', { name: '確定移除' }).click();
  await expect(refused).toBeVisible();
  await expect(carol).toHaveCount(1);
  await setClick(page, 'ok');
  await remove.getByRole('button', { name: '確定移除' }).click();
  await expect(carol).toHaveCount(0);

  // Hand the admin over to Alice.
  const meRow = table.locator('tr').filter({ hasText: '（你）' });
  const alice = table.locator('tr').filter({ hasText: 'Alice' });
  await expect(meRow).toContainText('主要管理員');
  await page.getByRole('combobox', { name: /^接手的人/ }).selectOption({ label: 'Alice' });
  const handOver = async () => {
    await page.getByRole('button', { name: '交給他' }).click();
    await page.getByRole('alertdialog', { name: '確認交出主要管理員' }).getByRole('button', { name: '確定交出' }).click();
  };
  await setClick(page, 'not_human');
  await handOver();
  await expect(refused).toBeVisible();
  await expect(meRow).toContainText('主要管理員');
  await expect(alice).not.toContainText('主要管理員');
  expect(await actions()).toEqual(['approve', 'approve', 'approve', 'approve', 'approve']);
  await setClick(page, 'ok');
  await handOver();
  await expect(alice).toContainText('主要管理員');
  await expect(meRow).not.toContainText('主要管理員');
  expect(await actions()).toHaveLength(6);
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
