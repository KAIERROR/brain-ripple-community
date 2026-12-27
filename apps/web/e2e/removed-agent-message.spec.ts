import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Message } from '@brain-ripple/contracts/chat';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { closeContexts } from './close-contexts.ts';
import { changeLiveMessages } from './live-messages.ts';
import { rail } from './nav.ts';
import { readSynced } from './synced-read.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function signIn(browser: Browser, who: string, before?: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await before?.(page);
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}
const slow = { timeout: 10_000 };

/** Alice's page shows a channel with an Agent message and an Agent reply to it. */
async function agentMessages(browser: Browser) {
  // No Agent posts by itself in this fixture, so Bob's messages stand in for two of his Agents'. Their kind is always
  // agent_message; the Agent fields are there until a message is removed and absent afterwards, as the server answers
  // (a2a-dispatch.integration.ts, 'a removed Agent message is a tombstone with none of its Agent fields').
  // Everything else is the server's own answer, the removal too.
  const agents = new Map<string, Partial<Message>>();
  const asAgent = (message: Message): Message => !agents.has(message.id) ? message : {
    ...message, kind: 'agent_message', ...(message.deleted_at === null && agents.get(message.id)),
  };
  const link: { live?: Awaited<ReturnType<typeof changeLiveMessages>> } = {};
  const [alice, bob] = await Promise.all([
    signIn(browser, 'alice', async page => { link.live = await changeLiveMessages(page, asAgent); }), signIn(browser, 'bob'),
  ]);
  const { live } = link;
  if (!live) throw new Error('the live events of Alice are not changed');
  const bobId = meView.parse(await readSynced(bob, '/api/me')).user_id;
  const tag = Math.random().toString(36).slice(2, 8);
  const created = await alice.request.post('/api/channels', { data: { name: '回報 ' + tag, visibility: 'private', member_ids: [bobId] } });
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json()).id;
  const post = async (body: string, topic = 'general') => {
    const posted = await bob.request.post('/api/channels/' + channel + '/messages', { data: { topic, body } });
    expect(posted.status()).toBe(201);
    return messageRecord.parse(await posted.json()).id;
  };
  const topicNow = async (messageId: string) => {
    const { items } = messagePage.parse(await readSynced(bob, '/api/channels/' + channel + '/messages'));
    const found = items.find(item => item.id === messageId);
    if (!found) throw new Error('the channel does not list the message');
    return found.topic;
  };
  const question = await post('FAKE question ' + tag);
  const reply = await post('FAKE reply ' + tag);

  // The page does not show the channel yet, so an event that came before this is not on it.
  agents.set(question, { agent_id: 'agt_fake_asker', agent_owner_id: bobId, agent_name: '小研', agent_kind: 'personal', depth: 1 });
  agents.set(reply, { agent_id: 'agt_fake_helper', agent_owner_id: bobId, agent_name: '小助', agent_kind: 'personal', depth: 2, reply_to: question });
  await alice.route('**/api/channels/' + channel + '/messages**', async route => {
    const response = await route.fetch();
    if (route.request().method() !== 'GET' || !response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const answer = messagePage.parse(await response.json());
    await route.fulfill({ response, json: { ...answer, items: answer.items.map(asAgent) } });
  });

  await alice.goto('/#/channel/' + channel + '/general');
  const row = alice.locator(`li[data-id="${question}"]`);
  const replyLink = alice.locator(`li[data-id="${reply}"]`).getByRole('button', { name: /^↩ 回覆/ });
  await expect(row).toContainText('FAKE question ' + tag, slow);
  await expect(row.locator('.meta')).toContainText('小研');
  await expect(row.locator('.meta')).toContainText('Bob 的個人 Agent');
  await expect(replyLink).toHaveText('↩ 回覆 小研 的訊息');
  return { alice, bob, question, reply, row, link: replyLink, live, post, topicNow, remove: () => removeAsAdmin(alice, row) };
}

async function openRemovalForm(alice: Page, row: Locator) {
  await row.getByRole('button', { name: '更多：小研 的訊息' }).click();
  await alice.getByRole('menuitem', { name: `以${defaultTierLabels.core}身分移除` }).click();
  return alice.getByRole('form', { name: `以${defaultTierLabels.core}身分移除` });
}

/** Keeps the removal request of this page for three seconds before it goes to the server, and counts what it kept. */
async function holdRemoval(page: Page) {
  const seen = { held: 0, sent: 0 };
  await page.route('**/api/messages/*/removal', async route => {
    seen.held += 1;
    await new Promise(resolve => { setTimeout(resolve, 3_000); });
    seen.sent += 1;
    await route.continue();
  });
  return seen;
}

async function removeAsAdmin(alice: Page, row: Locator) {
  const seen = await holdRemoval(alice);
  const form = await openRemovalForm(alice, row);
  await form.getByRole('radio', { name: '其他' }).check();
  await form.getByRole('button', { name: '確認移除' }).click();
  // The form is in this row and says the same words. The line that takes the place of the text comes with the answer.
  await expect(row.locator('p.removed')).toHaveText('已由管理員移除', slow);
  await expect.poll(() => seen.held, 'removal requests held').toBe(1);
  return seen;
}

/** Alice removes the Agent message that has a reply, and loads the page again. */
async function removeAndReload(browser: Browser) {
  const { alice, row, link, remove } = await agentMessages(browser);
  const seen = await remove();
  const before = `held ${seen.held}, sent ${seen.sent}`;
  await alice.reload();
  await expect(row).toBeVisible(slow);
  const text = (await row.innerText()).includes('FAKE question') ? 'there' : 'not there';
  await expect(row, `after the reload (requests before it: ${before}; first text: ${text})`).toContainText('已由管理員移除', slow);
  expect(seen, 'removal requests').toEqual({ held: 1, sent: 1 });
  return { alice, row, link };
}

test('the removal form for an Agent message names the Agent', async ({ browser }) => {
  const { alice, row } = await agentMessages(browser);
  const form = await openRemovalForm(alice, row);
  await expect(form).toBeVisible();
  // The pictures come before the check, so a run that fails still has them.
  await alice.screenshot({ path: test.info().outputPath('removal-form-agent-wide.png') });
  await alice.setViewportSize({ width: 390, height: 844 });
  await expect(form).toBeVisible();
  await form.scrollIntoViewIfNeeded();
  await alice.screenshot({ path: test.info().outputPath('removal-form-agent-narrow.png') });
  await expect(form).toContainText('移除 小研 的這則訊息？');
});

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

test('a removed Agent message still names an Agent when its removal comes live after the reload', async ({ browser }) => {
  const { alice, bob, question, reply, row, link, live, post, topicNow, remove } = await agentMessages(browser);
  const between = 'FAKE before the connection';
  live.keep(event => event.message.body === between || (event.type === 'message.deleted' && event.message.id === question));
  // Only a connection that is there gets the events of the removal; they are not sent again.
  await expect(alice.locator('.connection')).toHaveCount(0, slow);
  await remove();
  await live.hasKept('message.deleted', question);
  // The removed message was the first of its topic, so the server gave the topic a new name, and the page goes there.
  const topic = await topicNow(reply);
  expect(topic).not.toBe('general');
  await expect.poll(() => alice.evaluate(() => decodeURIComponent(location.hash)), slow).toContain(topic);
  const connect = live.holdNextConnection();
  await alice.reload();
  await expect(row).toContainText('已由管理員移除', slow);

  // The page reads the messages again once it is connected. Only that read brings this one: with it there, the read is over.
  await post(between, topic);
  connect();
  await expect(alice.locator('li.message', { hasText: between })).toBeVisible(slow);
  await expect(link).toHaveText('↩ 回覆 Agent 的訊息');

  // The event takes the place of what was read: as the fixture's server sends it, the message is Bob's own.
  live.sendKept(message => message);
  await expect(link).toHaveText('↩ 回覆 Bob 的訊息');
  // As it is sent for an Agent's message, both name an Agent.
  live.sendKept();
  await expect(link).toHaveText('↩ 回覆 Agent 的訊息');
  const words = await row.locator('.meta').innerText();
  expect(words, 'the words above the removed text').toContain('Agent');
  expect(words, 'the words above the removed text').not.toContain('Bob');

  // An event that is not kept is changed on its way too: Bob edits the reply, which stands in for his Agent's.
  const edited = 'FAKE reply, edited';
  expect((await bob.request.patch('/api/messages/' + reply, { data: { body: edited } })).status()).toBe(200);
  const answer = alice.locator(`li[data-id="${reply}"]`);
  await expect(answer).toContainText(edited, slow);
  await expect(answer.locator('.meta')).toContainText('小助');
});
