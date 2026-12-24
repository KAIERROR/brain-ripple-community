import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

import { arrived, closeContexts, post, room, signIn, slow, tagged } from './s6p-95-shared.ts';

// The server sends a person events from the hello of their connection on. Both tests keep the reader's connection
// waiting until `connect()`: one sends the first message before that, the other after it.

test.afterEach(closeContexts);

/** The page's realtime connection waits until `connect()`, which returns when the server's hello has come. */
async function holdConnection(page: Page) {
  const waiting: (() => void)[] = [];
  let hellos = 0;
  await page.routeWebSocket('**/api/realtime', async socket => {
    await new Promise<void>(resolve => { waiting.push(resolve); });
    socket.connectToServer().onMessage(message => {
      socket.send(message);
      if (String(message).includes('"type":"hello"')) hellos += 1;
    });
  });
  return {
    connect: async () => {
      await expect.poll(() => waiting.length, slow).toBeGreaterThan(0);
      for (const go of waiting.splice(0)) go();
      await expect.poll(() => hellos, slow).toBeGreaterThan(0);
    },
  };
}

/** Alice, and Bob whose realtime connection is held, in one channel. */
async function heldReader(browser: Browser) {
  const links: Awaited<ReturnType<typeof holdConnection>>[] = [];
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'),
    signIn(browser, 'bob', async page => { links.push(await holdConnection(page)); })]);
  const link = links[0];
  if (!link) throw new Error('the reader has no realtime connection');
  return { alice, bob, link, channel: await room(alice, bob), topic: 'first message ' + tagged() };
}

test('a channel message sent before the reader\'s live connection is there comes as a live event', async ({ browser }) => {
  const { alice, bob, link, channel, topic } = await heldReader(browser);
  const early = await post(alice, channel.id, topic, 'before the connection');
  await link.connect();
  // The connection works: a message sent now comes.
  const next = await post(alice, channel.id, topic, 'after the connection');
  await arrived(bob, next.id);
  await arrived(bob, early.id);
});

test('a channel message sent after the reader\'s live connection is there comes as a live event', async ({ browser }) => {
  const { alice, bob, link, channel, topic } = await heldReader(browser);
  await link.connect();
  const first = await post(alice, channel.id, topic, 'after the connection');
  await arrived(bob, first.id);
});
