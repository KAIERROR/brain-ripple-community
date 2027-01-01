import { expect, test } from '@playwright/test';
import type { Browser, Locator } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelMemberList, channelRecord } from '@brain-ripple/contracts/chat';
import { category, channelMore, messageAdd, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';

async function signIn(browser: Browser, who: string) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  await category(page, '訊息');
  return page;
}

test('頻道標題旁的人數：別人加入後，再打開頻道看到新的人數', async ({ browser }) => {
  const name = '人數 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  await expect(alice.getByText('1 人', { exact: true })).toBeVisible();

  const bob = await signIn(browser, 'bob');
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + name }).click();
  await expect(bob.getByText('2 人', { exact: true })).toBeVisible();

  // 首頁 does not read the channel list, so only opening the channel again can bring the new count.
  await category(alice, '首頁');
  await expect(alice.getByRole('heading', { name: '# ' + name })).toHaveCount(0);
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: '# ' + name }).click();
  await expect(alice.getByText('2 人', { exact: true })).toBeVisible();
  await alice.context().close();
  await bob.context().close();
});

test('已封存的專案頻道：標題旁有人數，「⋯」裡沒有「邀同事」', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  const headers = { origin: new URL(page.url()).origin };
  const made = await page.request.post('/api/org-units', { headers,
    data: { kind: 'project', name: '封存 ' + Math.random().toString(36).slice(2, 8) } });
  expect(made.ok()).toBe(true);
  const unit = await made.json() as { id: string; channel_id: string };
  const open = async () => {
    await page.goto('/#/channel/' + encodeURIComponent(unit.channel_id));
    await page.reload();
    await expect(page.getByText(/^\d+ 人$/)).toBeVisible();
  };
  const invite = page.getByRole('group', { name: '頻道的更多選項' }).getByRole('button', { name: '邀同事' });
  await open();
  await expect((await channelMore(page)).getByRole('button', { name: '邀同事' })).toBeVisible();
  const closed = await page.request.patch('/api/org-units/' + encodeURIComponent(unit.id), { headers, data: { archived: true } });
  expect(closed.ok()).toBe(true);
  await open();
  await expect(page.getByText('這個專案已封存，不能再發訊息。')).toBeVisible();
  await channelMore(page);
  await expect(invite).toHaveCount(0);
  await page.context().close();
});

test('「邀同事」只給有邀請權的人：同一個公開頻道，內圈在「⋯」裡看得到，外圈只看到人數', async ({ browser }) => {
  const name = '誰能邀 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  const join = async (who: string) => {
    const page = await signIn(browser, who);
    const invites = meView.parse(await readSynced(page, agentApiPaths.me)).permissions?.invite;
    await (await messageAdd(page)).getByRole('button', { name: '瀏覽公開頻道' }).click();
    await page.getByRole('button', { name: '加入 ' + name }).click();
    await expect(page.getByText(/^\d+ 人$/)).toBeVisible();
    // The 「⋯」 is open before either check, so a missing 邀同事 is missing from the open list, not hidden in a closed one.
    return { page, invites, button: (await channelMore(page)).getByRole('button', { name: '邀同事' }) };
  };
  const bob = await join('bob');
  expect(bob.invites).toContain('outer');
  await expect(bob.button).toBeVisible();
  const carol = await join('carol');
  expect(carol.invites).toEqual([]);
  await expect(carol.button).toHaveCount(0);
  await Promise.all([alice, bob.page, carol.page].map(page => page.context().close()));
});

test('頻道成員名單：「移出」要等問句出現後再按一次，連按兩下、按住 Enter、取消都不會把人移出；自己可以退出頻道', async ({ browser }) => {
  const name = '移出 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  const bob = await signIn(browser, 'bob');
  const join = async () => {
    await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
    await bob.getByRole('button', { name: '加入 ' + name }).click();
    await expect(bob.getByText('2 人', { exact: true })).toBeVisible();
  };
  await join();
  const channels = await alice.request.get('/api/channels');
  expect(channels.ok()).toBe(true);
  const channelId = ((await channels.json()) as { items: { id: string; name: string }[] }).items.find(item => item.name === name)?.id;
  expect(channelId).toBeTruthy();
  const members = async () => {
    const got = await alice.request.get('/api/channels/' + encodeURIComponent(channelId ?? '') + '/members');
    expect(got.status()).toBe(200);
    return ((await got.json()) as { items: unknown[] }).items.length;
  };

  await category(alice, '首頁');
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: '# ' + name }).click();
  await alice.getByRole('button', { name: '2 人', exact: true }).click();
  const list = alice.getByRole('region', { name: '頻道成員' }).getByRole('list', { name: '成員名單' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  const remove = list.getByRole('button', { name: /^移出 / });
  const confirm = list.getByRole('button', { name: /^確定移出 / });
  const cancel = list.getByRole('button', { name: /^取消移出 / });
  // alice is the only owner: alice's own 退出頻道 is still shown, and the server says why it cannot go through.
  await expect(list.getByRole('button', { name: '退出頻道', exact: true })).toBeVisible();

  await alice.screenshot({ path: test.info().outputPath('channel-members-owner-list.png') });

  // A double press opens the question and does not answer it; the red button stays where the pointer is.
  const before = await remove.boundingBox();
  await remove.dblclick();
  await expect(confirm).toBeVisible();
  await expect(confirm).toHaveClass(/danger/);
  expect((await confirm.boundingBox())?.x).toBe(before?.x);
  await alice.waitForTimeout(600);
  expect(await members()).toBe(2);
  await alice.screenshot({ path: test.info().outputPath('channel-members-remove-question.png') });

  // 取消 keeps the person and gives the keyboard back to 移出.
  await expect(cancel).toBeVisible();
  await cancel.click();
  await expect(confirm).toHaveCount(0);
  await expect(remove).toBeFocused();
  expect(await members()).toBe(2);

  // A held Enter: the first press asks, its repeats answer nothing, also after the half second.
  await alice.keyboard.down('Enter');
  await expect(confirm).toBeVisible();
  await alice.waitForTimeout(600);
  for (let repeat = 0; repeat < 3; repeat += 1) await alice.keyboard.down('Enter');
  await alice.keyboard.up('Enter');
  await alice.waitForTimeout(600);
  await expect(confirm).toBeVisible();
  expect(await members()).toBe(2);

  // Only a later, separate press takes the person out.
  await confirm.click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(alice.getByRole('button', { name: '1 人', exact: true })).toBeVisible();
  expect(await members()).toBe(1);

  // alice cannot leave as the only owner: the server's sentence shows whole in alice's row, and alice stays in the channel.
  await list.getByRole('button', { name: '退出頻道', exact: true }).click();
  await expect(list.getByRole('button', { name: '確定退出頻道' })).toHaveClass(/danger/);
  await alice.waitForTimeout(600);
  await list.getByRole('button', { name: '確定退出頻道' }).click();
  await expect(list.getByRole('alert')).toHaveText('你是這個頻道唯一的擁有者，不能直接退出。頻道要先有另一位擁有者，你才能退出。');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  expect(await members()).toBe(1);
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  await alice.screenshot({ path: test.info().outputPath('channel-members-only-owner-refused.png') });
  expect(await alice.getByRole('region', { name: '頻道成員' }).evaluate(node => node.scrollWidth - node.clientWidth),
    'the sentence runs past the list').toBeLessThanOrEqual(0);

  // A member of a public channel can join again: 退出頻道 takes one press, and leaving takes the screen out of the channel.
  await join();
  await bob.getByRole('button', { name: '2 人', exact: true }).click();
  const own = bob.getByRole('region', { name: '頻道成員' }).getByRole('list', { name: '成員名單' });
  await own.getByRole('button', { name: '退出頻道', exact: true }).click();
  await expect(bob.getByRole('heading', { name: '# ' + name })).toHaveCount(0);
  expect(await members()).toBe(1);
  await Promise.all([alice, bob].map(page => page.context().close()));
});

test('私人頻道：退出要再按一次「確定退出」，取消就留在頻道裡', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const bobId = meView.parse(await (await bob.request.get(agentApiPaths.me)).json()).user_id;
  const name = '私人退出 ' + Math.random().toString(36).slice(2, 8);
  const created = await alice.request.post('/api/channels', { data: channelCreate.parse({ name, visibility: 'private', member_ids: [bobId] }) });
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  await bob.goto('/#/channel/' + encodeURIComponent(channel.id));
  await bob.reload();
  await expect(bob.getByRole('heading', { name: '# ' + name })).toBeVisible();
  await bob.getByRole('button', { name: '2 人', exact: true }).click();
  const own = bob.getByRole('region', { name: '頻道成員' }).getByRole('list', { name: '成員名單' });
  const members = async () => channelMemberList.parse(await (await alice.request.get('/api/channels/' + channel.id + '/members')).json()).items.length;
  // Someone else would have to add them again, so the first press only asks.
  await own.getByRole('button', { name: '退出頻道', exact: true }).click();
  await expect(own.getByRole('button', { name: '確定退出頻道' })).toHaveClass(/danger/);
  await bob.screenshot({ path: test.info().outputPath('channel-members-leave-question.png') });
  await own.getByRole('button', { name: '取消退出頻道' }).click();
  await expect(own.getByRole('button', { name: '退出頻道', exact: true })).toBeFocused();
  expect(await members()).toBe(2);
  await own.getByRole('button', { name: '退出頻道', exact: true }).click();
  await bob.waitForTimeout(600);
  await own.getByRole('button', { name: '確定退出頻道' }).click();
  await expect(bob.getByRole('heading', { name: '# ' + name })).toHaveCount(0);
  await expect.poll(members).toBe(1);
  await Promise.all([alice, bob].map(page => page.context().close()));
});

/** Alice's own channel with Bob in it, at phone width with the member list open: all of it is on the screen, under the people count. */
async function listOnPhone(browser: Browser, autoSpeak: boolean) {
  const name = '手機名單 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  const bob = await signIn(browser, 'bob');
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + name }).click();
  await expect(bob.getByText('2 人', { exact: true })).toBeVisible();
  if (autoSpeak) {
    const { items } = await (await alice.request.get('/api/channels')).json() as { items: { id: string; name: string }[] };
    const id = items.find(item => item.name === name)?.id ?? '';
    const on = await alice.request.patch(agentApiPaths.channelAgentAutoSpeak(encodeURIComponent(id)), {
      headers: { origin: new URL(alice.url()).origin }, data: { enabled: true },
    });
    expect(on.status()).toBe(200);
  }

  // Picking the channel closes the second column, so at phone width nothing lies over the conversation.
  await category(alice, '首頁');
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: '# ' + name }).click();
  await alice.setViewportSize({ width: 390, height: 844 });
  // The words stand between the count and 「⋯」, so they push the count to the left.
  await expect(alice.getByText('自動發言（還沒開放）', { exact: true }).filter({ visible: true })).toHaveCount(autoSpeak ? 1 : 0);
  const count = alice.getByRole('button', { name: '2 人', exact: true });
  await count.click();
  const region = alice.getByRole('region', { name: '頻道成員' });
  const list = region.getByRole('list', { name: '成員名單' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await alice.screenshot({ path: test.info().outputPath(`channel-members-owner-list-phone${autoSpeak ? '-auto-speak' : ''}.png`) });
  const place = async (what: string, item: Locator) => {
    await expect(item).toBeVisible();
    const box = await item.boundingBox();
    if (!box) throw new Error(`${what} is not on the screen`);
    return box;
  };
  for (const [what, item] of [
    ['the list', region], ['the name', list.getByText('Bob', { exact: true })], ['移出', list.getByRole('button', { name: '移出 Bob', exact: true })],
  ] as const) {
    const box = await place(what, item);
    expect(box.x, `${what} starts left of the screen`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${what} ends right of the screen`).toBeLessThanOrEqual(390);
    expect(box.y + box.height, `${what} ends below the screen`).toBeLessThanOrEqual(844);
  }
  const button = await place('the people count', count);
  expect((await place('the list', region)).y, 'the list covers the people count').toBeGreaterThanOrEqual(button.y + button.height);
  await Promise.all([alice, bob].map(page => page.context().close()));
}

test('頻道成員名單：手機寬度（390）打開時，整個名單、成員的名字和「移出」都在畫面內', async ({ browser }) => {
  await listOnPhone(browser, false);
});

test('頻道成員名單：手機寬度（390）且標題列有「自動發言」時，整個名單、成員的名字和「移出」也都在畫面內', async ({ browser }) => {
  await listOnPhone(browser, true);
});

test('頻道成員名單：一般成員只看到自己的「退出頻道」，看不到別人的「移出」', async ({ browser }) => {
  const name = '誰能移出 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  const join = async (who: string) => {
    const page = await signIn(browser, who);
    await (await messageAdd(page)).getByRole('button', { name: '瀏覽公開頻道' }).click();
    await page.getByRole('button', { name: '加入 ' + name }).click();
    await expect(page.getByText(/^\d+ 人$/)).toBeVisible();
    return page;
  };
  const bob = await join('bob');
  const carol = await join('carol');
  // The list is read when it opens, so bob sees carol too.
  await bob.getByRole('button', { name: /^\d+ 人$/ }).click();
  const list = bob.getByRole('region', { name: '頻道成員' }).getByRole('list', { name: '成員名單' });
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await expect(list.getByRole('button', { name: '退出頻道', exact: true })).toHaveCount(1);
  await expect(list.getByRole('button', { name: /^移出 / })).toHaveCount(0);
  await Promise.all([alice, bob, carol].map(page => page.context().close()));
});
