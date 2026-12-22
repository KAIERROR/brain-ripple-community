import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentCreate, agentDetail, agentList } from '@brain-ripple/contracts/agents';
import { changeDraftApiPaths, changeDraftApplied, changeDraftApply, changeDraftList } from '@brain-ripple/contracts/change-drafts';
import type { ChangeDraftList, ChangeDraftView } from '@brain-ripple/contracts/change-drafts';

import { picture, signIn, signOutAll } from './home-company-fixtures.ts';
import { readSynced } from './synced-read.ts';

// The cards of prepared changes in the conversation with my own 幕僚. The server under test has them switched off, so the
// answers of /api/change-drafts are FAKE (each parsed with the contract); what the real API prepares, refuses and applies
// is tested in apps/api/test/change-drafts.integration.ts.

test.afterEach(signOutAll);

const wide = { width: 1440, height: 1000 };
const narrow = { width: 390, height: 844 };
const id = (letter: string) => 'chd_' + letter.repeat(32);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function fakeCards(page: Page) {
  const agents = agentList.parse(await readSynced(page, '/api/agents'));
  const staff = agents.items.find(agent => agent.kind === 'staff');
  if (!staff) throw new Error('no staff agent');
  const base = { agent_id: staff.id, status: 'open' as const, expires_at: new Date(Date.now() + 23.5 * 3_600_000).toISOString() };
  const channel: ChangeDraftView = {
    ...base, id: id('b'), version: '1'.repeat(64), created_at: ago(2), kind: 'channel',
    subject: { id: 'usr_fake_pei', name: '佩君（假資料）', departments: ['客服部'], email: 'pei@example.test' },
    channel: { id: 'chn_fake', name: 'A 客戶專案', private: true, level: 'internal' },
    past_messages: true, past_files: true, folders: ['合約與報價（假資料）'], shared_docs: true,
  };
  const invite: ChangeDraftView = {
    ...base, id: id('c'), version: '1'.repeat(64), created_at: ago(1), kind: 'invite', email: 'a.very.long.address.for.a.new.partner@partner-company.example.test',
    tier: 'guest', channels: [{ id: 'chn_fake', name: 'A 客戶專案' }], valid_days: 7, outside_domain: true,
  };
  const state = { list: { items: [channel, invite], ended: [
    { id: id('d'), agent_id: staff.id, kind: 'tier', status: 'expired', created_at: ago(26 * 60), ended_at: ago(2 * 60) },
    { id: id('e'), agent_id: staff.id, kind: 'channel', status: 'void', created_at: ago(5 * 60), ended_at: ago(4 * 60) },
  ] } as ChangeDraftList, applied: [] as { path: string; version: string }[] };
  await page.route('**' + changeDraftApiPaths.list, route => route.fulfill({ json: changeDraftList.parse(state.list) }));
  await page.route('**' + changeDraftApiPaths.apply('*'), route => {
    const path = new URL(route.request().url()).pathname;
    const draftId = path.split('/').at(-2) ?? '';
    state.applied.push({ path, version: changeDraftApply.parse(route.request().postDataJSON()).version });
    state.list = { ...state.list, items: state.list.items.filter(item => item.id !== draftId) };
    return route.fulfill({ json: changeDraftApplied.parse({ id: draftId, status: 'applied',
      ...(draftId === invite.id && { invite_url: 'https://ripple.example.test/invite/inv_fake_link' }) }) });
  });
  return { state, channel, invite };
}
const chat = (page: Page) => page.getByRole('list', { name: '幕僚對話' });

test('幕僚準備好的變更畫成確認卡：先看到會多看到什麼，按了才生效；過期和作廢的看得出來，寬窄畫面都放得下', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  await page.setViewportSize(wide);
  const { state, channel, invite } = await fakeCards(page);
  await page.goto('/#/staff');
  const join = chat(page).getByRole('article', { name: '確認卡：把 佩君（假資料） 加進 # A 客戶專案' });
  await expect(join).toContainText('以前的訊息、以前的檔案、分享到這裡的文件、之後的新內容');
  await expect(join).toContainText('合約與報價（假資料）');
  await expect(chat(page)).toContainText('「改身分」確認卡已過期，沒有套用');
  await expect(chat(page)).toContainText('「加進頻道」確認卡已作廢');
  await expect(page.getByRole('note').filter({ hasText: '會送到你自己接的 AI 帳號' })).toBeVisible();
  const partner = chat(page).getByRole('article', { name: '確認卡：邀請 ' + invite.email });
  await expect(partner).toContainText('不是你公司網域的信箱');
  await join.scrollIntoViewIfNeeded();
  await picture(page, 'change-drafts-wide');

  await page.setViewportSize(narrow);
  for (const [card, name] of [[join, 'channel'], [partner, 'invite']] as const) {
    await card.getByRole('button', { name: '確認' }).scrollIntoViewIfNeeded();
    const inside = await card.evaluate(node => {
      const edge = node.getBoundingClientRect();
      return [...node.querySelectorAll('strong, dd, button')].every(part => {
        const box = part.getBoundingClientRect();
        return box.left >= edge.left && box.right <= edge.right && part.scrollWidth <= part.clientWidth + 1;
      });
    });
    expect(inside, name).toBe(true);
    await picture(page, `change-drafts-${name}-narrow`);
  }
  // The eye reads 確認 first, the keyboard reaches 取消 first.
  const [yes, no] = await Promise.all(['確認', '取消'].map(async label => (await join.getByRole('button', { name: label }).boundingBox())?.x ?? 0));
  expect(yes).toBeLessThan(no ?? 0);
  // 確認 opens a moment after the card is drawn; until then Tab passes over it.
  await expect(join.getByRole('button', { name: '確認' })).toBeEnabled();
  await join.getByRole('button', { name: '取消' }).focus();
  await page.keyboard.press('Tab');
  await expect(join.getByRole('button', { name: '確認' })).toBeFocused();

  // Nothing went out until now; two quick presses are one request.
  expect(state.applied).toEqual([]);
  await join.getByRole('button', { name: '確認' }).dblclick();
  await expect(join).toContainText('已生效');
  await expect(join.getByRole('button')).toHaveCount(0);
  expect(state.applied).toEqual([{ path: changeDraftApiPaths.apply(channel.id), version: channel.version }]);

  await partner.getByRole('button', { name: '確認' }).click();
  await expect(partner).toContainText('https://ripple.example.test/invite/inv_fake_link');
  await picture(page, 'change-drafts-link-narrow');
  await page.reload();
  await expect(chat(page)).toContainText('確認卡已過期');
  await expect(page.locator('body')).not.toContainText('inv_fake_link');
});

test('確認卡只在和自己幕僚的對話裡：別的 Agent 的私訊沒有，也不去讀', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  const { channel } = await fakeCards(page);
  await page.goto('/#/staff');
  await expect(chat(page).locator(`[data-change-draft="${channel.id}"]`)).toBeVisible();
  await page.goto('/');
  let asked = 0;
  page.on('request', request => { if (request.url().includes(changeDraftApiPaths.list)) asked += 1; });
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: '別的 Agent ' + Math.random().toString(36).slice(2, 8), kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  await page.goto('/#/agent-dm/' + agentDetail.parse(await created.json()).id);
  await page.reload();
  await expect(page.locator('.chat-header')).toBeVisible();
  await expect(page.locator('[data-change-draft]')).toHaveCount(0);
  expect(asked).toBe(0);
});
