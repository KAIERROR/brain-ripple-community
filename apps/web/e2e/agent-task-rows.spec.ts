import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { expectFormattedReply } from './formatted-reply.ts';
import { category, openAgent, openWork, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const slow = { timeout: 15_000 };

/** The conversation with 我的幕僚 on the page with made-up data, the second column out of the way. */
async function openStaff(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, 'Agent');
  await sidebar(page).getByRole('button', { name: /^我的幕僚/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的幕僚', exact: true })).toBeVisible();
  const close = sidebar(page).getByRole('button', { name: '收起' });
  if (await close.isVisible()) await close.click();
}

async function ask(page: Page, names: string[], text: string) {
  const input = page.getByRole('textbox', { name: '給幕僚的訊息' });
  await input.click();
  for (const name of names) {
    await input.pressSequentially('@' + name);
    await page.getByRole('option', { name: new RegExp('^' + name) }).click();
    await input.pressSequentially(' ');
  }
  await input.pressSequentially(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

/** Every line and button of the work is big enough to press, readable, and nothing is wider than the window. */
async function fits(page: Page) {
  const small = await page.locator('.task-card summary:visible, .task-card button:visible, .request-group > header button:visible').evaluateAll(
    found => found.map(element => ({ name: element.textContent, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width < 40 || box.height < 40 || box.left < 0 || box.right > window.innerWidth).map(({ name }) => name));
  expect(small).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const result = await new AxeBuilder({ page }).include('.staff-messages').withRules(['color-contrast', 'nested-interactive']).analyze();
  expect(result.violations.flatMap(violation => violation.nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`))).toEqual([]);
}

/** Every line of the groups on an Agent's page is high enough to press, readable, and nothing is wider than the window. */
async function groupsFit(page: Page) {
  const low = await page.locator('.agent-work-group > summary:visible, .agent-work-schedule:visible').evaluateAll(
    found => found.filter(element => element.getBoundingClientRect().height < 40).map(element => element.textContent));
  expect(low).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const result = await new AxeBuilder({ page }).include('.agent-work').withRules(['color-contrast', 'nested-interactive', 'summary-name', 'link-name']).analyze();
  expect(result.violations.flatMap(violation => violation.nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`))).toEqual([]);
}

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}-${size}.png`) });

  test(`work handed to two Agents: one line each, opened and stopped with the keyboard (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStaff(page);
    await ask(page, ['寫作助理', '研究助理'], '[慢] 整理本週進度');
    const group = page.getByRole('group', { name: '同一則請求的 2 項工作' });
    await expect(group).toContainText('2 項還沒結束', slow);
    await expect(group.getByRole('button', { name: '全部取消' })).toBeVisible();
    const rows = group.locator('.work-row > summary');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: '寫作助理・執行中' })).toHaveCount(1, slow);
    await expect(rows.filter({ hasText: '研究助理・執行中' })).toHaveCount(1, slow);
    await expect(group.getByText('目前進度：')).toHaveCount(2, slow);
    await expect(group.getByRole('button', { name: /^停止工作/ })).toHaveCount(2);
    await fits(page);
    await shot(page, '1-closed');

    const card = group.getByRole('article').filter({ hasText: '寫作助理・' });
    const row = card.locator('.work-row > summary');
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(card.getByText('實際模型')).toBeVisible();
    const stop = card.getByRole('button', { name: /^停止工作/ });
    // The step stays right under the title, above what was opened.
    const top = async (text: string) => (await card.getByText(text).boundingBox())?.y ?? NaN;
    expect(await top('目前進度：')).toBeLessThan(await top('來源'));
    await card.getByText('等級', { exact: true }).scrollIntoViewIfNeeded();
    await fits(page);
    await shot(page, '2-open');
    await page.keyboard.press('Tab');
    await expect(card.getByRole('button', { name: '展開步驟' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(stop).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(group).toContainText('1 項還沒結束');
    // The line stays open while its task changes.
    await expect(row).toContainText('寫作助理・已取消');
    await expect(card.getByText('實際模型')).toBeVisible();
    await row.focus();
    await page.keyboard.press('Space');
    await expect(card.getByText('實際模型')).toBeHidden();
  });

  test(`an approval is in the conversation itself: its buttons show without opening anything (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStaff(page);
    await ask(page, ['寫作助理'], '[A3] 寄出本週進度');
    const approval = page.getByRole('article', { name: /^核准卡：/ });
    await expect(approval.getByRole('button', { name: '核准', exact: true })).toBeVisible(slow);
    await expect(approval.getByRole('button', { name: '拒絕', exact: true })).toBeVisible();
    await expect(page.locator('details').filter({ has: page.getByRole('article', { name: /^核准卡：/ }) })).toHaveCount(0);
    const card = page.getByRole('article', { name: /^工作：/ });
    await expect(card.getByText('等待你核准 A3 動作。')).toBeVisible();
    await approval.scrollIntoViewIfNeeded();
    await fits(page);
    await shot(page, '3-approval');

    await approval.getByRole('button', { name: '核准', exact: true }).click();
    await expect(card.locator('.task-summary')).toHaveText('已完成（假資料）', slow);
    await expect(card.getByText('看完整結果')).toBeHidden();
    await shot(page, '4-finished');
    await card.locator('.work-row > summary').click();
    await card.getByText('看完整結果').click();
    await expect(card.locator('.task-result')).toHaveText('寫作助理 的結果（假資料）。');
    await card.scrollIntoViewIfNeeded();
    await fits(page);
    await shot(page, '5-result');
  });

  test(`a failure says why on the line itself (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStaff(page);
    await ask(page, ['研究助理'], '[失敗] 整理市場資料');
    const card = page.getByRole('article', { name: /^工作：/ });
    await expect(card.getByText('失敗：假引擎失敗（假資料）。')).toBeVisible(slow);
    await fits(page);
    await shot(page, '6-failed');
  });

  test(`a running task shows its start and last step across work views (${size})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openStaff(page);
    await ask(page, ['寫作助理'], '[慢] 整理本週進度');

    const checkTiming = async (place: string) => {
      await page.setViewportSize(viewport);
      const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
      if (await close.isVisible()) await close.click();
      if (place === 'settings') {
        await expect(page.getByRole('region', { name: '模型設定', exact: true })).toBeVisible();
        const exchanges = page.getByRole('region', { name: '和別人的 Agent 往來', exact: true });
        await expect(exchanges.getByText('我所有 Agent 合計', { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: /則待你確認$/ })).toBeVisible();
      }
      const card = page.getByRole('article', { name: /^工作：.*整理本週進度$/ });
      const row = card.locator('.task-times');
      await expect(row).toBeVisible(slow);
      const started = row.getByText(/^開始了 (12|13) 分鐘$/);
      const step = row.getByText(/^上次回報步驟 (3|4) 分鐘前$/);
      await expect(started).toBeVisible();
      await expect(step).toBeVisible();
      if (size === 'phone') {
        // Both lines are measured at the same moment: the page can move between two separate measurements.
        const top = await row.evaluate(element => {
          const topOf = (words: string) => {
            const line = Array.from(element.children).find(child => child.textContent.startsWith(words));
            const box = line?.getBoundingClientRect();
            if (!box?.height) throw new Error(`The line "${words}" is not on the page`);
            return box.top;
          };
          return { started: topOf('開始了'), step: topOf('上次回報步驟') };
        });
        expect(top.started).toBeLessThan(top.step);
      } else {
        const style = await card.evaluate(element => {
          const timing = element.querySelector('.task-times');
          const meta = element.querySelector('.work-row-meta');
          const title = element.querySelector('.work-row-title');
          if (!timing || !meta || !title) {
            throw new Error('The work card is missing its timing, status, or title row');
          }
          const [timingStyle, metaStyle] = [getComputedStyle(timing), getComputedStyle(meta)];
          return {
            below: timing.getBoundingClientRect().top >= Math.max(meta.getBoundingClientRect().bottom, title.getBoundingClientRect().bottom),
            sameSize: timingStyle.fontSize === metaStyle.fontSize,
            sameColor: timingStyle.color === metaStyle.color,
          };
        });
        expect(style).toEqual({ below: true, sameSize: true, sameColor: true });
      }
      if (place === 'settings') {
        await card.evaluate(element => { element.scrollIntoView({ block: 'center', inline: 'nearest' }); });
      } else {
        await card.scrollIntoViewIfNeeded();
      }
      await picture(page, `task-times-${place}-${size}`, [card]);
      await page.setViewportSize({ width: 1280, height: 800 });
    };

    await checkTiming('staff');
    await category(page, '首頁');
    if (size === 'phone') {
      await page.setViewportSize(viewport);
      await page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: /^進行中/ }).click();
    }
    await checkTiming('home');
    await openWork(page);
    await sidebar(page).getByRole('button', { name: '我在等的' }).click();
    await checkTiming('waiting');
    await openAgent(page, '寫作助理');
    await page.getByRole('button', { name: /^Agent 設定/ }).click();
    await expect(page.getByRole('heading', { name: '它幫我做的事' })).toBeVisible();
    await checkTiming('settings');
  });

  test(`an Agent's page lists the work I asked it for by who acts next, and the schedules I set for it (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStaff(page);
    const work = [
      ['[放寬] 發布本週公告', /・執行中/], ['[慢] 整理本週進度', /・執行中/], ['[失敗] 整理市場資料', /・失敗/], ['整理上週紀錄', /・完成/],
    ] as const;
    for (const [title, state] of work) {
      await ask(page, ['寫作助理'], title);
      await expect(page.getByRole('article', { name: /^工作：/ }).filter({ hasText: title }).filter({ hasText: state })).toHaveCount(1, slow);
    }
    if (size === 'phone') await page.setViewportSize({ width: 1280, height: 800 });
    await openAgent(page, '寫作助理');
    await page.getByRole('button', { name: /^Agent 設定/ }).click();
    await page.setViewportSize(viewport);
    const part = page.getByRole('region', { name: '它幫我做的事', exact: true });
    const line = (label: string) => part.locator('.agent-work-group > summary').filter({ hasText: label });
    await expect(part.locator('.agent-work-group > summary')).toHaveText(['要你處理（1）', '執行中（1）', '完成（1）', '失敗（1）']);
    const group = (label: string) => part.locator('.agent-work-group').filter({ has: page.getByRole('heading', { name: label }) });
    await expect(group('要你處理').getByRole('article')).toContainText('發布本週公告');
    await expect(group('執行中').getByRole('article')).toContainText('整理本週進度');
    // What is over is closed until it is asked for; the line opens it with the keyboard too.
    await expect(group('完成').getByRole('article')).toBeHidden();
    await line('完成').focus();
    await page.keyboard.press('Enter');
    await expect(group('完成').getByRole('article')).toContainText('整理上週紀錄');
    await line('失敗').click();
    await expect(group('失敗').getByRole('article')).toContainText('失敗：假引擎失敗（假資料）。');
    await part.evaluate(element => { element.scrollIntoView({ block: 'start' }); });
    await groupsFit(page);
    await picture(page, `agent-work-groups-${size}`, [line('要你處理'), group('要你處理').getByRole('article')]);
    await part.evaluate(element => { element.scrollIntoView({ block: 'end' }); });
    await shot(page, 'agent-work-groups-end');

    // The page with made-up data has its schedules on 我的幕僚.
    await page.evaluate(() => { window.location.hash = '#/agent/agt_mock_staff'; });
    await expect(part.locator('.agent-work-group > summary').filter({ hasText: '固定工作' })).toHaveText('固定工作（5）');
    await line('固定工作').click();
    const schedules = group('固定工作').getByRole('link');
    await expect(schedules).toHaveCount(5);
    await expect(schedules.filter({ hasText: '每週一整理週報' })).toContainText(/下次 .*12\/7/);
    await expect(schedules.filter({ hasText: '每月一號對帳' })).toContainText('已關閉：按停止時暫停，需要你按恢復');
    await group('固定工作').evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await groupsFit(page);
    await picture(page, `agent-work-schedules-${size}`, [line('固定工作'), schedules.first()]);
    await schedules.first().click();
    await expect(page.getByRole('heading', { level: 1, name: '排程' })).toBeVisible();
  });

  test(`Home says that work the staff handed on today waits for my answer to its raised limit (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStaff(page);
    // Work on the page with made-up data is always made on this day.
    await page.clock.setFixedTime('2026-12-04T03:00:00Z');
    await ask(page, ['寫作助理'], '[放寬] 發布本週公告');
    await expect(page.getByRole('article', { name: /^工作：/ }).filter({ hasText: '發布本週公告' }).filter({ hasText: /・執行中/ })).toHaveCount(1, slow);
    await category(page, '首頁');
    if (size === 'phone') await page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: /^等待中/ }).click();
    await page.getByRole('button', { name: /^幕僚今天替我做了/ }).click();
    const today = page.getByRole('region', { name: '幕僚今天替我做了', exact: true });
    const answer = today.getByRole('button', { name: '1 件等你決定', exact: true });
    await expect(answer).toBeVisible(slow);
    const row = today.getByRole('listitem').filter({ hasText: '發布本週公告' });
    await expect(row).toContainText('交給 寫作助理 · 等你決定');
    await today.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await picture(page, `staff-today-needs-me-${size}`, [answer, row]);
    // A press goes to where the card is.
    await answer.click();
    await expect(page.locator('[data-column="needs-me"]')).toBeInViewport();
  });

  test(`the staff reply is formatted and the person's input stays as typed (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStaff(page);
    const typed = '## [排版] 核對清單';
    await ask(page, [], typed);
    const conversation = page.getByRole('list', { name: '幕僚對話' });
    const user = conversation.locator('.staff-user').last();
    await expect(user).toContainText(typed);
    await expect(user.getByRole('heading')).toHaveCount(0);
    const reply = conversation.locator('.staff-staff .agent-reply').last();
    await expect(reply.getByRole('heading', { name: '整理結果（假資料）' })).toBeVisible(slow);
    await expectFormattedReply(reply);
    await reply.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await picture(page, `staff-reply-${size === 'desktop' ? 'wide' : 'narrow'}`, [user, reply]);
  });

  test(`a saved full result is formatted on the work card in the staff chat and on Home (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openStaff(page);
    await ask(page, ['寫作助理'], '[排版暫停] 整理清單');

    for (const where of ['staff', 'home'] as const) {
      if (where === 'home') {
        await category(page, '首頁');
        if (size === 'phone') {
          await page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: /^等待中/ }).click();
        }
      }
      const card = page.getByRole('article', { name: /^工作：.*\[排版暫停\] 整理清單/ });
      await expect(card.locator('.task-summary')).toHaveText('已保留草稿（假資料）', slow);
      await card.locator('.work-row > summary').click();
      const full = card.locator('details.task-full-result');
      const summary = full.getByText('看完整結果', { exact: true });
      await expect(full).not.toHaveAttribute('open');
      await summary.click();
      const result = full.locator('.task-result');
      await expectFormattedReply(result);
      await full.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
      await picture(page, `work-card-${where}-full-result-${size === 'desktop' ? 'wide' : 'narrow'}`, [summary, result]);
    }
  });
}
