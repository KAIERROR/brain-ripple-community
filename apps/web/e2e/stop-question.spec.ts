import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { category, signInHere } from './nav.ts';
import { pageSettled, questionSettled } from './waits.ts';

// A page left open keeps Alice's live connection, and the service allows each person five: the next tests would get none.
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=alice');
  await signInHere(page);
  return page;
}

/** 「停止」, 「停全公司」: the question is open. `/api/stop` is answered here, so no work of the other tests stops. */
async function askEveryone(page: Page) {
  const sent: string[] = [];
  await page.route('**/api/stop', async route => {
    sent.push(route.request().method());
    await route.fulfill({ json: { stopped_task_ids: [], deadline_at: new Date().toISOString(), complete: true } });
  });
  await page.getByRole('button', { name: '停止 Agent 工作' }).click();
  await page.getByRole('dialog', { name: '要停哪些 Agent 工作？' }).getByRole('button', { name: /^停全公司/ }).click();
  const question = page.getByRole('alertdialog', { name: /^確定停止全公司/ });
  return { question, confirm: question.getByRole('button', { name: '確定停全公司' }), sent };
}

test('停全公司的件數讀不到時照實說，不寫成 0 件，仍然可以停止', async ({ browser }) => {
  const alice = await signIn(browser);
  await alice.route('**' + agentApiPaths.stopCount, route => route.abort());
  const { question, confirm, sent } = await askEveryone(alice);
  await expect(question).toContainText('現在讀不到件數，仍然可以停止。');
  await expect(question).not.toContainText(/\d/);
  await questionSettled(alice);
  await confirm.click();
  await expect(alice.getByRole('status').filter({ hasText: '已停止 0 件' })).toBeVisible();
  expect(sent).toEqual(['POST']);
});

test('件數讀到、問句變長的那一刻按下去不算，等一下再按才算', async ({ browser }) => {
  const alice = await signIn(browser);
  let answer: () => void = () => undefined;
  const held = new Promise<void>(resolve => { answer = resolve; });
  await alice.route('**' + agentApiPaths.stopCount, async route => {
    await held;
    await route.fulfill({ json: { count: 4 } });
  });
  const { question, confirm, sent } = await askEveryone(alice);
  await expect(question).toContainText('正在讀取件數');
  await questionSettled(alice);
  // Presses the button in the moment the number appears, as a finger already on its way would.
  await question.evaluate(panel => {
    new MutationObserver((_, observer) => {
      if (!panel.textContent.includes('約 4 件')) return;
      observer.disconnect();
      const button = panel.querySelector('button');
      button?.click();
      document.body.dataset['pressed'] = button?.textContent ?? '';
    }).observe(panel, { subtree: true, childList: true, characterData: true });
  });
  answer();
  await expect(alice.locator('body')).toHaveAttribute('data-pressed', '確定停全公司');
  await pageSettled(alice);
  expect(sent).toEqual([]);
  // The longer question is a new one: its own half second.
  await questionSettled(alice);
  await confirm.click();
  await expect(alice.getByRole('status').filter({ hasText: '已停止 0 件' })).toBeVisible();
  expect(sent).toEqual(['POST']);
});

test('停止會說也暫停排程；停完寫出伺服器說暫停了幾個，要設定的人按恢復', async ({ browser }) => {
  const alice = await signIn(browser);
  const sent: string[] = [];
  // Answered here, so no work or schedule of the other tests stops.
  await alice.route('**/api/stop', async route => {
    sent.push(route.request().method());
    await route.fulfill({ json: { stopped_task_ids: [], deadline_at: new Date().toISOString(), paused_schedule_count: 2, complete: true } });
  });
  await alice.getByRole('button', { name: '停止 Agent 工作' }).click();
  const menu = alice.getByRole('dialog', { name: '要停哪些 Agent 工作？' });
  await expect(menu.getByRole('button', { name: /^停我的/ })).toContainText('也暫停我和我 Agent 的排程');
  await menu.getByRole('button', { name: /^停全公司/ }).click();
  await expect(alice.getByRole('alertdialog', { name: /^確定停止全公司/ })).toContainText('全公司的排程也會暫停，要由設定的人各自恢復。');
  await alice.getByRole('alertdialog', { name: /^確定停止全公司/ }).getByRole('button', { name: '取消' }).click();
  await alice.getByRole('button', { name: '停止 Agent 工作' }).click();
  await menu.getByRole('button', { name: /^停我的/ }).click();
  await expect(alice.getByRole('status').filter({ hasText: '已停止 0 件，也暫停了 2 個排程。設定的人要到「排程」頁按「恢復」。' })).toBeVisible();
  await alice.screenshot({ path: test.info().outputPath('stop-paused-schedules.png') });
  expect(sent).toEqual(['POST']);
});

const ring = (page: Page, says: string) => page.getByRole('button', { name: new RegExp('^你的執行中工作：' + says) });

test('我的執行中件數還在讀取時，件數環照樣顯示', async ({ browser }) => {
  const alice = await signIn(browser);
  await alice.route(url => url.pathname === agentApiPaths.tasks, () => undefined);
  await alice.reload();
  await expect(ring(alice, '件數讀取中')).toBeVisible();
});

test('我的執行中件數讀不到時，件數環照樣顯示', async ({ browser }) => {
  const alice = await signIn(browser);
  await alice.route(url => url.pathname === agentApiPaths.tasks, route => route.abort());
  await alice.reload();
  await expect(ring(alice, '件數讀不到')).toBeVisible();
});

test('對幕僚說的動作等級：調低直接套用，放寬要先按確認，確認前維持舊的', async ({ browser }) => {
  const alice = await signIn(browser);
  await category(alice, 'Agent');
  await alice.getByRole('button', { name: /^我的幕僚/ }).click();
  await alice.getByRole('button', { name: '自動判斷權限' }).click();
  const level = alice.getByRole('combobox', { name: '動作等級', includeHidden: true });
  const question = alice.getByRole('alertdialog', { name: '確認放寬動作上限' });
  await level.selectOption('A0');
  await expect(level).toHaveValue('A0');
  await expect(question).toHaveCount(0);
  // The automatic limit is the wider one here.
  await level.selectOption('');
  await expect(question).toBeVisible();
  await expect(level).toHaveValue('A0');
  // Either answer closes the menu, as every button in it does; its own button then says which limit applies.
  await question.getByRole('button', { name: '取消' }).click();
  await expect(question).toHaveCount(0);
  await expect(level).toHaveValue('A0');
  await alice.getByRole('button', { name: /^動作最高到 A0/ }).click();
  await level.selectOption('');
  await question.getByRole('button', { name: '確定放寬' }).click();
  await expect(level).toHaveValue('');
  await expect(alice.getByRole('button', { name: '自動判斷權限' })).toBeVisible();
});
