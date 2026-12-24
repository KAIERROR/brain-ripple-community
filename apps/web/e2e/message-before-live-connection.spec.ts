import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

import { arrived, closeContexts, post, room, signIn, slow, tagged } from './s6p-95-shared.ts';

// The server sends the event of a new message to the people who are connected when it handles that message. Both tests
// keep the reader's connection waiting until `connect()`. In one the first message is sent before that, and the sender
// has its event before the reader connects; in the other the first message is sent after it.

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

/** Somebody signed in whose realtime connection is held, and the link that lets that connection go. */
async function heldSignIn(browser: Browser, who: 'alice' | 'bob') {
  const held: { link?: Awaited<ReturnType<typeof holdConnection>> } = {};
  const person = await signIn(browser, who, async page => { held.link = await holdConnection(page); });
  if (!held.link) throw new Error(who + ' has no realtime connection');
  return { page: person, link: held.link };
}

/** Alice, whose realtime connection is there, and Bob, whose connection waits for `link.connect()`, in one channel. */
async function heldReader(browser: Browser) {
  const [sender, reader] = await Promise.all([heldSignIn(browser, 'alice'), heldSignIn(browser, 'bob')]);
  await sender.link.connect();
  const [alice, bob] = [sender.page, reader.page];
  return { alice, bob, link: reader.link, channel: await room(alice, bob), topic: 'first message ' + tagged() };
}

test('a channel message sent before the reader\'s live connection is there comes as a live event', async ({ browser }) => {
  const { alice, bob, link, channel, topic } = await heldReader(browser);
  const early = await post(alice, channel.id, topic, 'before the connection');
  // The server has handled that message: Alice has its event. Bob is not connected yet.
  await arrived(alice, early.id);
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
