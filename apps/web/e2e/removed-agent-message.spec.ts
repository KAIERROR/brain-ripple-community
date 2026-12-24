import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Browser, BrowserContext } from '@playwright/test';
import { closeContexts } from './close-contexts.ts';
import { rail } from './nav.ts';
import { readSynced } from './synced-read.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}
const slow = { timeout: 10_000 };

/** A channel with an Agent message and an Agent reply to it. Alice removes the first one and loads the page again. */
async function removeAndReload(browser: Browser) {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const bobId = meView.parse(await readSynced(bob, '/api/me')).user_id;
  const tag = Math.random().toString(36).slice(2, 8);
  const created = await alice.request.post('/api/channels', { data: { name: '回報 ' + tag, visibility: 'private', member_ids: [bobId] } });
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json()).id;
  const post = async (body: string) => {
    const posted = await bob.request.post('/api/channels/' + channel + '/messages', { data: { topic: 'general', body } });
    expect(posted.status()).toBe(201);
    return messageRecord.parse(await posted.json()).id;
  };
  const question = await post('FAKE question ' + tag);
  const reply = await post('FAKE reply ' + tag);

  // No Agent posts by itself in this fixture, so Bob's messages stand in for two of his Agents'. Their kind is always
  // agent_message; the Agent fields are there until a message is removed and absent afterwards, as the server answers
  // (a2a-dispatch.integration.ts, 'a removed Agent message is a tombstone with none of its Agent fields').
  // Everything else is the server's own answer, the removal too.
  const agents = new Map([
    [question, { agent_id: 'agt_fake_asker', agent_owner_id: bobId, agent_name: '小研', agent_kind: 'personal', depth: 1 }],
    [reply, { agent_id: 'agt_fake_helper', agent_owner_id: bobId, agent_name: '小助', agent_kind: 'personal', depth: 2, reply_to: question }],
  ]);
  await alice.route('**/api/channels/' + channel + '/messages**', async route => {
    const response = await route.fetch();
    if (route.request().method() !== 'GET' || !response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const answer = messagePage.parse(await response.json());
    await route.fulfill({ response, json: { ...answer, items: answer.items.map(item => !agents.has(item.id) ? item : {
      ...item, kind: 'agent_message', ...(item.deleted_at === null && agents.get(item.id)),
    }) } });
  });

  await alice.goto('/#/channel/' + channel + '/general');
  const row = alice.locator(`li[data-id="${question}"]`);
  const link = alice.locator(`li[data-id="${reply}"]`).getByRole('button', { name: /^↩ 回覆/ });
  await expect(row).toContainText('FAKE question ' + tag, slow);
  await expect(row.locator('.meta')).toContainText('小研');
  await expect(row.locator('.meta')).toContainText('Bob 的個人 Agent');
  await expect(link).toHaveText('↩ 回覆 小研 的訊息');

  await row.getByRole('button', { name: '更多：小研 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  const form = alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
  await form.getByRole('radio', { name: '其他' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();
  await expect(row).toContainText('已由管理員移除', slow);

  await alice.reload();
  await expect(row).toContainText('已由管理員移除', slow);
  return { alice, row, link };
}

test('an Agent message that was removed still reads as an Agent message after a reload', async ({ browser }) => {
  const { alice, row } = await removeAndReload(browser);
  // The pictures come before the check, so a run that fails still has them.
  await alice.screenshot({ path: test.info().outputPath('removed-agent-message-wide.png') });
  await alice.setViewportSize({ width: 390, height: 844 });
  await expect(row).toBeVisible();
  await alice.screenshot({ path: test.info().outputPath('removed-agent-message-narrow.png') });
  const words = await row.locator('.meta').innerText();
  expect(words, 'the words above the removed text').toContain('Agent');
  expect(words, 'the words above the removed text').not.toContain('Bob');
});

test('the reply link to a removed Agent message names an Agent, not a person', async ({ browser }) => {
  const { link } = await removeAndReload(browser);
  await expect(link).toHaveText('↩ 回覆 Agent 的訊息');
});
