import { expect, test } from '@playwright/test';
import { messagePage } from '@brain-ripple/contracts/chat';
import type { Locator } from '@playwright/test';
import type { Link } from './s6p-95-shared.ts';
import { sidebar } from './nav.ts';
import { signIn, slow, received, arrived, cuttable, missed, missedRename, reconnect, thread, opened, tagged, hold, firstOnly, acted, go, shortPages, inNoBox, room, post, edit, remove, dmWith, postDm, editDm, deleteDm, closeContexts } from './s6p-95-shared.ts';

test.afterEach(closeContexts);

test('頻道：第一頁還在載入時訊息被編輯，載入後顯示新內容，看不到原文', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '編輯-' + tag;
  const message = await post(alice, channel.id, topic, '舊內容 ' + tag);
  await post(alice, channel.id, topic, '沒有改的 ' + tag);

  const read = await hold(bob, '/api/channels/' + channel.id + '/messages');
  await go(bob, '#/channel/' + channel.id + '/' + encodeURIComponent(topic));
  await read.inFlight;
  await edit(alice, message.id, '新內容 ' + tag);
  await received(bob, 'message.edited', message.id);
  read.release();

  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  await expect(thread(bob).getByText('沒有改的 ' + tag)).toBeVisible();
  const line = thread(bob).getByRole('listitem').filter({ hasText: '新內容 ' + tag });
  await expect(line).toBeVisible();
  await expect(line.getByText('已編輯')).toBeVisible();
  await expect(bob.getByText('舊內容 ' + tag)).toHaveCount(0);
  await bob.screenshot({ path: test.info().outputPath('s6p-95-channel-edit.png') });
});

const removals = [
  { view: '主題', which: '主題裡的回覆', opener: false },
  { view: '主題', which: '開主題的那一則', opener: true },
  { view: '全部主題', which: '開主題的那一則', opener: true },
] as const;
for (const { view, which, opener } of removals) {
  test(`頻道（${view}，${which}）：第一頁還在載入時訊息被管理員移除，載入後只看到墓碑，原文和舊主題名都不在畫面上`, async ({ browser }) => {
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
    const channel = await room(alice, bob);
    const tag = tagged();
    const topic = opener ? '誤貼金鑰 sk-' + tag : '一般-' + tag;
    if (!opener) await post(alice, channel.id, topic, '開頭 ' + tag);
    const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
    await post(alice, channel.id, topic, '後面的回覆 ' + tag);

    const read = await hold(bob, '/api/channels/' + channel.id + '/messages');
    await go(bob, '#/channel/' + channel.id + (view === '主題' ? '/' + encodeURIComponent(topic) : ''));
    await read.inFlight;
    await remove(alice, secret.id);
    await received(bob, 'message.deleted', secret.id);
    read.release();

    await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
    await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible(slow);
    await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除');
    await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
    const stored = messagePage.parse(await (await bob.request.get('/api/channels/' + channel.id + '/messages')).json()).items;
    const now = stored.find(item => item.id === secret.id)?.topic;
    if (opener) {
      expect(now).toBeTruthy();
      expect(now).not.toContain(tag);
      await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
      if (view === '主題') expect(decodeURIComponent(new URL(bob.url()).hash)).not.toContain(tag);
    } else {
      expect(now).toBe(topic);
    }
    await bob.screenshot({ path: test.info().outputPath('s6p-95-channel-removal.png') });
  });
}

test('頻道（全部主題）：第一頁還在載入時同主題的回覆先被編輯、開主題的那一則再被管理員移除，載入後舊主題名不在畫面上', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  const reply = await post(alice, channel.id, topic, '回覆舊文 ' + tag);

  const read = await hold(bob, '/api/channels/' + channel.id + '/messages');
  await go(bob, '#/channel/' + channel.id);
  await read.inFlight;
  await edit(alice, reply.id, '回覆新文 ' + tag);
  await remove(alice, secret.id);
  await received(bob, 'message.edited', reply.id);
  await received(bob, 'message.deleted', secret.id);
  read.release();

  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
  await expect(thread(bob).locator(`li[data-id="${reply.id}"]`)).toContainText('回覆新文 ' + tag, slow);
  await expect(bob.getByText('回覆舊文 ' + tag)).toHaveCount(0);
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  await inNoBox(bob, 'sk-' + tag);
  await bob.screenshot({ path: test.info().outputPath('s6p-95-reply-then-opener.png') });
});

test('頻道（主題）：較早的一頁還在載入時一則被編輯、一則被管理員移除，載入後看到新內容和墓碑，看不到原文', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '較早的一頁-' + tag;
  await post(alice, channel.id, topic, '開頭 ' + tag);
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  const old = await post(alice, channel.id, topic, '舊內容 ' + tag);
  await post(alice, channel.id, topic, '後面一 ' + tag);
  await post(alice, channel.id, topic, '後面二 ' + tag);
  const read = await shortPages(bob, '/api/channels/' + channel.id + '/messages', true);

  await go(bob, '#/channel/' + channel.id + '/' + encodeURIComponent(topic));
  await expect(thread(bob).getByText('後面二 ' + tag)).toBeVisible(slow);
  await thread(bob).getByRole('button', { name: '載入更早的訊息' }).click();
  await read.inFlight;
  await edit(alice, old.id, '新內容 ' + tag);
  await remove(alice, secret.id);
  await received(bob, 'message.edited', old.id);
  await received(bob, 'message.deleted', secret.id);
  read.release();

  const line = thread(bob).getByRole('listitem').filter({ hasText: '新內容 ' + tag });
  await expect(line).toBeVisible(slow);
  await expect(line.getByText('已編輯')).toBeVisible();
  await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
  await expect(bob.getByText('舊內容 ' + tag)).toHaveCount(0);
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
});

test('私訊：第一頁還在載入時一則被編輯、一則被作者刪除，載入後顯示新內容和「已刪除」，看不到原文', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const dmId = await dmWith(alice, bob);
  const tag = tagged();
  const edited = await postDm(alice, dmId, '私訊舊內容 ' + tag);
  const deleted = await postDm(alice, dmId, '要刪掉的私訊 ' + tag);
  await postDm(alice, dmId, '沒有改的私訊 ' + tag);

  const read = await hold(bob, '/api/dms/' + dmId + '/messages');
  await go(bob, '#/dm/' + dmId);
  await read.inFlight;
  await editDm(alice, edited.id, '私訊新內容 ' + tag);
  await deleteDm(alice, deleted.id);
  await received(bob, 'dm_message.edited', edited.id);
  await received(bob, 'dm_message.deleted', deleted.id);
  read.release();

  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  await expect(thread(bob).getByText('沒有改的私訊 ' + tag)).toBeVisible();
  const line = thread(bob).getByRole('listitem').filter({ hasText: '私訊新內容 ' + tag });
  await expect(line).toBeVisible();
  await expect(line.getByText('已編輯')).toBeVisible();
  await expect(thread(bob).locator(`li[data-id="${deleted.id}"]`)).toContainText('已刪除');
  await expect(bob.getByText('私訊舊內容 ' + tag)).toHaveCount(0);
  await expect(bob.getByText('要刪掉的私訊 ' + tag)).toHaveCount(0);
  await bob.screenshot({ path: test.info().outputPath('s6p-95-dm.png') });
});

test('搜尋結果頁開著時：被移除或刪除的訊息從結果拿掉，編輯過的換成新片段，舊主題名不留；重新搜尋也找不到', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const dmId = await dmWith(alice, bob);
  const tag = tagged();
  const word = '季度盤點' + tag;
  const only = '金庫口令' + tag; // only the removed message has it
  const topic = '誤貼金鑰 sk-' + tag;
  const removed = await post(alice, channel.id, topic, `${word} ${only} 密碼是 hunter2-${tag}`);
  const kept = await post(alice, channel.id, topic, `${word} 同一個主題的回覆`);
  const changed = await post(alice, channel.id, '其他-' + tag, `${word} 舊片段 token-${tag}`);
  const dm = await postDm(alice, dmId, `${word} 私訊裡的舊片段`);
  const search = (text: string) => '#/search/' + encodeURIComponent('q=' + encodeURIComponent(text));
  const results = bob.getByRole('list', { name: '搜尋結果' });
  const count = (total: number) => bob.getByRole('status').filter({ hasText: `共 ${String(total)} 則符合。` });

  // Before: the server finds the secret by a word only it has.
  await go(bob, search(only));
  await expect(results.getByRole('listitem')).toHaveCount(1, slow);
  await go(bob, search(word));
  await expect(results.getByRole('listitem')).toHaveCount(4, slow);
  await expect(results).toContainText('hunter2-' + tag);
  await expect(results).toContainText('sk-' + tag);

  // Admin removal: the hit leaves, and the other hit of that topic shows the topic's new name.
  await remove(alice, removed.id);
  await expect(results.getByRole('listitem')).toHaveCount(3, slow);
  await expect(count(3)).toBeVisible();
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  const stored = messagePage.parse(await (await bob.request.get('/api/channels/' + channel.id + '/messages')).json()).items;
  const renamed = stored.find(item => item.id === kept.id)?.topic ?? '';
  expect(renamed).not.toContain(tag);
  await expect(results.getByRole('button').filter({ hasText: '同一個主題的回覆' })).toContainText('# ' + channel.name + ' · ' + renamed);

  // Edit: the new snippet, not the old one.
  await edit(alice, changed.id, `${word} 新片段`);
  await expect(results.getByText('新片段')).toBeVisible(slow);
  await expect(bob.getByText('token-' + tag)).toHaveCount(0);
  await expect(results.getByRole('listitem')).toHaveCount(3);

  // An edit that takes the searched word out: the hit leaves.
  await edit(alice, kept.id, '不再提到那個詞');
  await expect(results.getByRole('listitem')).toHaveCount(2, slow);

  // The author deletes the DM message.
  await deleteDm(alice, dm.id);
  await expect(results.getByRole('listitem')).toHaveCount(1, slow);
  await expect(count(1)).toBeVisible();
  await expect(bob.getByText('私訊裡的舊片段')).toHaveCount(0);
  await bob.screenshot({ path: test.info().outputPath('s6p-95-search.png') });

  // Searching again: the server agrees, and no longer finds the removed message by the word only it had.
  await bob.reload();
  await expect(results.getByRole('listitem')).toHaveCount(1, slow);
  await expect(count(1)).toBeVisible();
  await expect(results).toContainText('新片段');
  await go(bob, search(only));
  await expect(bob.getByText('找不到符合的訊息。')).toBeVisible(slow);
  await expect(count(0)).toBeVisible();
  await go(bob, search('hunter2-' + tag));
  await expect(bob.getByText('找不到符合的訊息。')).toBeVisible(slow);
});

// Ticket item 4: the reader's connection is down when the change is made. 「主題裡的回覆」 also shows that a topic view
// whose topic was not renamed stays where it is.
for (const { view, which, opener } of removals) {
  test(`頻道（${view}，${which}）：斷線期間一則被編輯、一則被管理員移除，重連後看到新內容和墓碑，原文和舊主題名都不在畫面上`, async ({ browser }) => {
    const links: Link[] = [];
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
      signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
    const link = links[0];
    if (!link) throw new Error('the reader has no realtime connection');
    const channel = await room(alice, bob);
    const tag = tagged();
    const topic = opener ? '誤貼金鑰 sk-' + tag : '一般-' + tag;
    if (!opener) await post(alice, channel.id, topic, '開頭 ' + tag);
    const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
    const changed = await post(alice, channel.id, topic, '舊內容 ' + tag);
    await post(alice, channel.id, topic, '後面的回覆 ' + tag);

    await go(bob, '#/channel/' + channel.id + (view === '主題' ? '/' + encodeURIComponent(topic) : ''));
    await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible(slow);
    await expect(thread(bob).getByText('密碼是 hunter2-' + tag)).toBeVisible();
    await opened(bob);

    link.away = true;
    await edit(alice, changed.id, '新內容 ' + tag);
    await remove(alice, secret.id);
    await missed(link, 'message.edited', changed.id);
    await missed(link, 'message.deleted', secret.id);
    if (opener) await missedRename(link, secret.id);
    // Nothing told the page: it still shows what it had.
    await expect(thread(bob).getByText('密碼是 hunter2-' + tag)).toBeVisible();
    await expect(thread(bob).getByText('舊內容 ' + tag)).toBeVisible();
    await reconnect(link);

    await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
    await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
    const line = thread(bob).getByRole('listitem').filter({ hasText: '新內容 ' + tag });
    await expect(line).toBeVisible(slow);
    await expect(line.getByText('已編輯')).toBeVisible();
    await expect(bob.getByText('舊內容 ' + tag)).toHaveCount(0);
    await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible();
    if (opener) {
      await expect(bob.getByText('sk-' + tag)).toHaveCount(0, slow);
      if (view === '主題') {
        // The view moved to the topic's new name, as it does for topic.renamed.
        const stored = messagePage.parse(await (await bob.request.get('/api/channels/' + channel.id + '/messages')).json()).items;
        const now = stored.find(item => item.id === secret.id)?.topic ?? '';
        expect(now).not.toContain(tag);
        await expect.poll(() => decodeURIComponent(new URL(bob.url()).hash), slow).toContain(now);
      }
    } else {
      // The one case without an opener is a topic view: its topic was not renamed, and it stays there.
      expect(decodeURIComponent(new URL(bob.url()).hash)).toContain(topic);
    }
    await bob.screenshot({ path: test.info().outputPath('s6p-95-channel-reconnect.png') });
  });
}

// The view can only ask where its lines went from the channel's newest page. Here the reader gets pages of 2 lines
// (the API's `limit`; 50 otherwise), so two later messages of another topic push the renamed topic off that page.
test('頻道（主題）：斷線期間開主題的那一則被管理員移除，改名後的主題不在頻道最新一頁時，重連後回到全部主題，原文和舊主題名都不在畫面上', async ({ browser }) => {
  const links: Link[] = [];
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
    signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
  const link = links[0];
  if (!link) throw new Error('the reader has no realtime connection');
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  await shortPages(bob, '/api/channels/' + channel.id + '/messages');

  await go(bob, '#/channel/' + channel.id + '/' + encodeURIComponent(topic));
  await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible(slow);
  await expect(thread(bob).getByText('密碼是 hunter2-' + tag)).toBeVisible();
  await opened(bob);

  link.away = true;
  await remove(alice, secret.id);
  await post(alice, channel.id, '後來-' + tag, '別的主題一 ' + tag);
  await post(alice, channel.id, '後來-' + tag, '別的主題二 ' + tag);
  await missed(link, 'message.deleted', secret.id);
  await missedRename(link, secret.id);
  await expect(thread(bob).getByText('密碼是 hunter2-' + tag)).toBeVisible();
  await reconnect(link);

  await expect.poll(() => new URL(bob.url()).hash, slow).toBe('#/channel/' + channel.id);
  await expect(thread(bob).getByText('別的主題二 ' + tag)).toBeVisible(slow);
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
});

for (const kind of ['頻道', '私訊'] as const) {
  test(`${kind}：重連後重讀的那一頁還在路上時訊息被編輯，載入後顯示新內容，看不到原文`, async ({ browser }) => {
    const links: Link[] = [];
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
      signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
    const link = links[0];
    if (!link) throw new Error('the reader has no realtime connection');
    const tag = tagged();
    const topic = '重連-' + tag;
    const place = {
      頻道: async () => {
        const channel = await room(alice, bob);
        return {
          path: '/api/channels/' + channel.id + '/messages', hash: '#/channel/' + channel.id + '/' + encodeURIComponent(topic),
          say: (body: string) => post(alice, channel.id, topic, body), change: edit, changed: 'message.edited',
        } as const;
      },
      私訊: async () => {
        const dmId = await dmWith(alice, bob);
        return {
          path: '/api/dms/' + dmId + '/messages', hash: '#/dm/' + dmId,
          say: (body: string) => postDm(alice, dmId, body), change: editDm, changed: 'dm_message.edited',
        } as const;
      },
    }[kind];
    const { path, hash, say, change, changed } = await place();
    await say('先有的 ' + tag);
    await go(bob, hash);
    await expect(thread(bob).getByText('先有的 ' + tag)).toBeVisible(slow);
    await opened(bob);

    link.away = true;
    const written = await say('離線時寫的舊內容 ' + tag);
    const read = await hold(bob, path);
    await reconnect(link);
    await read.inFlight;
    // The new connection is up (the page asked because of it): this event reaches the page, the held answer is older.
    await change(alice, written.id, '新內容 ' + tag);
    await received(bob, changed, written.id);
    read.release();

    const line = thread(bob).getByRole('listitem').filter({ hasText: '新內容 ' + tag });
    await expect(line).toBeVisible(slow);
    await expect(line.getByText('已編輯')).toBeVisible();
    await expect(bob.getByText('離線時寫的舊內容 ' + tag)).toHaveCount(0);
  });
}

for (const view of ['全部主題', '主題'] as const) {
  test(`頻道（${view}）：第一頁還在路上時斷線，期間開主題的那一則被管理員移除，重連後舊的第一頁才到，原文${view === '全部主題' ? '和舊主題名都' : ''}不在畫面上`, async ({ browser }) => {
    const links: Link[] = [];
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
      signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
    const link = links[0];
    if (!link) throw new Error('the reader has no realtime connection');
    const channel = await room(alice, bob);
    const tag = tagged();
    const topic = '誤貼金鑰 sk-' + tag;
    const path = '/api/channels/' + channel.id + '/messages';
    const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
    await post(alice, channel.id, topic, '後面的回覆 ' + tag);

    const read = await hold(bob, path, firstOnly());
    await go(bob, '#/channel/' + channel.id + (view === '主題' ? '/' + encodeURIComponent(topic) : ''));
    await read.inFlight;
    link.away = true;
    await remove(alice, secret.id);
    await missed(link, 'message.deleted', secret.id);
    await missedRename(link, secret.id);
    const again = bob.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'GET');
    await reconnect(link);
    // The page read because of the reconnect is back first (the held one has not reached the page yet).
    await (await again).finished();
    if (view === '全部主題') {
      await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
      await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible();
      await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
    }
    read.release();
    await acted(bob, read);

    await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
    if (view === '全部主題') {
      await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除');
      await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible();
      await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
      await expect(thread(bob)).toHaveAttribute('aria-busy', 'false');
      await bob.screenshot({ path: test.info().outputPath('s6p-95-first-page-after-reconnect.png') });
    }
  });
}

test('頻道（全部主題）：連續兩次重連，第一次重讀的那一頁比第二次的晚到，兩次之間被管理員移除的主題，舊主題名和原文都不在畫面上', async ({ browser }) => {
  const links: Link[] = [];
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
    signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
  const link = links[0];
  if (!link) throw new Error('the reader has no realtime connection');
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  await go(bob, '#/channel/' + channel.id);
  await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible(slow);
  await opened(bob);

  const read = await hold(bob, path, firstOnly());
  await reconnect(link);
  await read.inFlight;
  link.away = true;
  await remove(alice, secret.id);
  await missed(link, 'message.deleted', secret.id);
  await missedRename(link, secret.id);
  await reconnect(link);
  await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  read.release();
  await acted(bob, read);

  await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除');
  await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible();
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
});

test('頻道（全部主題）：第一頁還在路上時來了一則新訊息，接著斷線重連，重讀的那一頁到了以後，畫面停在最新的訊息，不是最上面', async ({ browser }) => {
  const links: Link[] = [];
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
    signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
  const link = links[0];
  if (!link) throw new Error('the reader has no realtime connection');
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '長長的一頁-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  // More lines than the list shows at once.
  for (let line = 0; line < 14; line += 1) await post(alice, channel.id, topic, '第 ' + String(line) + ' 則 ' + tag);
  // The reader has seen them: what is new is at the end.
  const seen = bob.waitForResponse(response => new URL(response.url()).pathname === '/api/channels/' + channel.id + '/read'
    && response.ok());
  await go(bob, '#/channel/' + channel.id);
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toBeVisible(slow);
  await seen;
  // The view puts its unread divider where this page's own unread count says when the view opens. That count moves a
  // little after the read is answered (with the answer, or with the event the server sends for it); opened again before
  // then, the divider sits above the old lines and the view opens up there.
  const row = sidebar(bob).getByRole('button', { name: new RegExp('# ' + channel.name) });
  await expect(row).toBeVisible();
  await expect(row.getByLabel(/ 則未讀$/)).toHaveCount(0, slow);
  await go(bob, '#/');
  await expect(thread(bob)).toHaveCount(0);

  const read = await hold(bob, path, firstOnly());
  await go(bob, '#/channel/' + channel.id);
  await read.inFlight;
  await post(alice, channel.id, topic, '路上來的 ' + tag);
  await expect(thread(bob).getByText('路上來的 ' + tag)).toBeVisible(slow);
  await expect(thread(bob).getByText('第 13 則 ' + tag)).toHaveCount(0);
  link.away = true;
  const again = bob.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'GET');
  await reconnect(link);
  await (await again).finished();
  await expect(thread(bob).getByText('第 0 則 ' + tag)).toBeVisible(slow);
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false');
  read.release();
  await acted(bob, read);

  await expect(thread(bob).getByText('路上來的 ' + tag)).toBeInViewport();
  await expect(thread(bob).getByText('第 0 則 ' + tag)).not.toBeInViewport();
});

for (const kind of ['頻道', '私訊'] as const) {
  const how = { 頻道: '管理員移除', 私訊: '作者刪除' }[kind];
  test(`${kind}：往上載入過較舊的訊息後斷線，期間較舊的一則被編輯、一則被${how}，重連後只留最新一頁，再按「載入更早的訊息」才看到新內容，原文不在畫面上`, async ({ browser }) => {
    const links: Link[] = [];
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
      signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
    const link = links[0];
    if (!link) throw new Error('the reader has no realtime connection');
    const tag = tagged();
    const topic = '較舊-' + tag;
    const place = {
      頻道: async () => {
        const channel = await room(alice, bob);
        return {
          path: '/api/channels/' + channel.id + '/messages', hash: '#/channel/' + channel.id + '/' + encodeURIComponent(topic),
          say: (body: string) => post(alice, channel.id, topic, body), change: edit, drop: remove,
          changed: 'message.edited', dropped: 'message.deleted', gone: '已由管理員移除', whole: true,
        } as const;
      },
      私訊: async () => {
        const dmId = await dmWith(alice, bob);
        return {
          path: '/api/dms/' + dmId + '/messages', hash: '#/dm/' + dmId,
          say: (body: string) => postDm(alice, dmId, body), change: editDm, drop: deleteDm,
          // The two share one DM for the whole run: other tests' messages may be before these.
          changed: 'dm_message.edited', dropped: 'dm_message.deleted', gone: '已刪除', whole: false,
        } as const;
      },
    }[kind];
    const { path, hash, say, change, drop, changed, dropped, gone, whole } = await place();
    // Not the secret first: removing the message that opened a topic renames the topic, which the tests above cover.
    const opening = await say('開頭 ' + tag);
    const secret = await say('密碼是 hunter2-' + tag);
    const old = await say('舊內容 ' + tag);
    const later = await say('後面一 ' + tag);
    const newest = await say('後面二 ' + tag);
    await shortPages(bob, path);
    const older = thread(bob).getByRole('button', { name: '載入更早的訊息' });
    const shown = thread(bob).locator('li[data-id]');
    /** Older pages are loaded until that line is there (the DM also has the other tests' messages). */
    const back = async (line: Locator) => {
      await expect(async () => {
        if (await line.count() === 0) await older.click({ timeout: 2000 });
        await expect(line).toBeVisible({ timeout: 2000 });
      }).toPass({ timeout: 20_000 });
    };

    // The channel case waits for the five new-message events before it opens the channel.
    if (whole) for (const message of [opening, secret, old, later, newest]) await arrived(bob, message.id);
    await go(bob, hash);
    await opened(bob);
    if (whole) await expect(shown).toHaveCount(2, slow);
    await back(thread(bob).getByText('開頭 ' + tag));
    await expect(thread(bob).getByText('密碼是 hunter2-' + tag)).toBeVisible();
    await expect(thread(bob).getByText('舊內容 ' + tag)).toBeVisible();
    // The whole topic is loaded: nothing older to ask for.
    if (whole) await expect(older).toHaveCount(0);

    link.away = true;
    await change(alice, old.id, '新內容 ' + tag);
    await drop(alice, secret.id);
    await missed(link, changed, old.id);
    await missed(link, dropped, secret.id);
    await expect(thread(bob).getByText('密碼是 hunter2-' + tag)).toBeVisible();
    await reconnect(link);

    // The newest page only: the older lines are gone, with the text nobody told the page to take away.
    await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0, slow);
    await expect(bob.getByText('舊內容 ' + tag)).toHaveCount(0);
    await expect(thread(bob).getByText('開頭 ' + tag)).toHaveCount(0);
    if (whole) {
      await expect(shown).toHaveCount(2);
      await expect(thread(bob).getByText('後面二 ' + tag)).toBeVisible();
    }
    await expect(older).toBeVisible();
    await bob.screenshot({ path: test.info().outputPath('s6p-95-reconnect-newest-page.png') });
    // Loaded again, they are as the server has them now.
    await back(thread(bob).locator(`li[data-id="${secret.id}"]`));
    await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText(gone);
    const line = thread(bob).getByRole('listitem').filter({ hasText: '新內容 ' + tag });
    await back(line);
    await expect(line.getByText('已編輯')).toBeVisible();
    await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
    await expect(bob.getByText('舊內容 ' + tag)).toHaveCount(0);
  });
}

test('搜尋結果頁開著時斷線：期間被移除的訊息和編輯前的片段，重連後不留在結果裡', async ({ browser }) => {
  const links: Link[] = [];
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
    signIn(browser, 'bob', async page => { links.push(await cuttable(page)); })]);
  const link = links[0];
  if (!link) throw new Error('the reader has no realtime connection');
  const channel = await room(alice, bob);
  const tag = tagged();
  const word = '年度盤點' + tag;
  const removed = await post(alice, channel.id, '誤貼金鑰 sk-' + tag, `${word} 密碼是 hunter2-${tag}`);
  const changed = await post(alice, channel.id, '其他-' + tag, `${word} 舊片段 token-${tag}`);
  const results = bob.getByRole('list', { name: '搜尋結果' });

  await go(bob, '#/search/' + encodeURIComponent('q=' + encodeURIComponent(word)));
  await expect(results.getByRole('listitem')).toHaveCount(2, slow);
  await expect(results).toContainText('hunter2-' + tag);

  link.away = true;
  await remove(alice, removed.id);
  await edit(alice, changed.id, `${word} 新片段`);
  await missed(link, 'message.deleted', removed.id);
  await missed(link, 'message.edited', changed.id);
  await expect(results).toContainText('hunter2-' + tag);
  await reconnect(link);

  await expect(results.getByRole('listitem')).toHaveCount(1, slow);
  await expect(results.getByText('新片段')).toBeVisible();
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  await expect(bob.getByText('token-' + tag)).toHaveCount(0);
  await bob.screenshot({ path: test.info().outputPath('s6p-95-search-reconnect.png') });
});
