import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';

/** Everything the page keeps: both Web Storages, cookies it can read, every IndexedDB record and cache entry. */
const stored = (page: Page) => page.evaluate(async () => {
  const entries = (storage: Storage) => JSON.stringify(Array.from({ length: storage.length },
    (_, i) => [storage.key(i), storage.getItem(storage.key(i) ?? '')]));
  const kept: string[] = [entries(window.localStorage), entries(window.sessionStorage), document.cookie];
  const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => { resolve(request.result); };
    request.onerror = () => { reject(request.error ?? new Error('IndexedDB')); };
  });
  for (const { name } of await window.indexedDB.databases()) {
    const db = await done(window.indexedDB.open(name ?? ''));
    for (const store of db.objectStoreNames) kept.push(JSON.stringify(await done(db.transaction(store).objectStore(store).getAll())));
    db.close();
  }
  for (const key of await window.caches.keys()) {
    const cache = await window.caches.open(key);
    for (const request of await cache.keys()) kept.push(request.url, await (await cache.match(request))?.text() ?? '');
  }
  return kept.join('\n');
});

/** Moves inside the loaded app: page.goto would load it anew and empty the memory by itself. */
const open = (page: Page, hash: string) => page.evaluate((next) => { window.location.hash = next; }, hash);

async function signIn(page: Page) {
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
}

test('草稿和排入的指示只在記憶體：不寫進瀏覽器儲存；401 後重新登入也不回來', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/?as=alice');
  await signIn(page);
  const tag = Math.random().toString(36).slice(2, 8);
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: '草稿測試 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  const channel = channelRecord.parse(await (await page.request.post('/api/channels',
    { data: channelCreate.parse({ name: 'draft-' + tag }) })).json());
  await page.reload();

  const words = { channel: 'FAKE頻道草稿' + tag, queued: 'FAKE排入指示' + tag, half: 'FAKE打到一半' + tag };
  await open(page, '#/channel/' + channel.id);
  const channelBox = page.getByRole('textbox', { name: '訊息' });
  await channelBox.fill(words.channel);

  await open(page, '#/agent-dm/' + agent.id);
  const box = page.getByRole('textbox', { name: '給 Agent 的訊息' });
  await box.fill('第一件事 ' + tag);
  await box.press('Enter');
  await expect(page.getByText('第一件事 ' + tag).first()).toBeVisible();
  await expect(box).toHaveText('');
  // The Agent has not finished, so Enter now queues the line instead of sending it.
  await box.fill(words.queued);
  await box.press('Enter');
  await expect(page.getByRole('list', { name: '排入的指示' })).toContainText(words.queued);
  await box.fill(words.half);
  const clean = async (when: string) => {
    const all = await stored(page);
    for (const word of Object.values(words)) expect(all, when).not.toContain(word);
  };
  await open(page, '#/channel/' + channel.id);
  await expect(channelBox, 'control: moving around keeps drafts').toHaveText(words.channel);
  await open(page, '#/agent-dm/' + agent.id);
  await expect(box).toHaveText(words.half);
  await clean('while typed');

  // The session ends elsewhere; the next request answers 401.
  await context.clearCookies();
  await open(page, '#/members');
  await expect(page.getByRole('alert')).toHaveText('登入已失效，請重新登入。');
  await clean('after the 401');

  // The fixture picks the person from the page address, which the first sign-in dropped.
  await page.goto('/?as=alice');
  await signIn(page);
  await open(page, '#/agent-dm/' + agent.id);
  await expect(page.getByText('第一件事 ' + tag).first()).toBeVisible();
  await expect(box).toHaveText('');
  await expect(page.getByRole('list', { name: '排入的指示' })).toHaveCount(0);
  await open(page, '#/channel/' + channel.id);
  await expect(channelBox).toHaveText('');
  await clean('after signing in again');
  await context.close();
});
