import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { serverEvent } from '@brain-ripple/contracts/realtime';

import { closeContexts, cuttable, post, room, signIn, slow, tagged } from './s6p-95-shared.ts';

// Nothing is held back here. Alice writes to a channel right after she and Bob signed in, and each run notes when the
// live connections opened, when the server's hello came, when each message was sent and when its event came.

test.afterEach(closeContexts);

/** Alice may write 20 messages per 10 s and other tests share her: a run is expected to take about 2 s and sends 2. */
const runs = 24;

interface Connection { opened: number; hello: number | undefined; closed: number | undefined }

/** Notes the page's realtime connections and the new messages that come through them. Call it before the page opens. */
function watch(page: Page) {
  const connections: Connection[] = [];
  const came = new Map<string, number>();
  page.on('websocket', socket => {
    if (!socket.url().endsWith('/api/realtime')) return;
    const connection: Connection = { opened: Date.now(), hello: undefined, closed: undefined };
    connections.push(connection);
    socket.on('close', () => { connection.closed = Date.now(); });
    socket.on('framereceived', frame => {
      const now = Date.now();
      let payload: unknown;
      try { payload = JSON.parse(String(frame.payload)); } catch { return; }
      const event = serverEvent.safeParse(payload);
      if (!event.success) return;
      if (event.data.type === 'hello') connection.hello ??= now;
      if (event.data.type === 'message.created') came.set(event.data.message.id, now);
    });
  });
  return { connections, came };
}

for (let run = 1; run <= runs; run += 1) {
  test(`channel messages sent right after sign-in come as live events, run ${String(run)}`, async ({ browser }) => {
    const watched: { sender?: ReturnType<typeof watch>; reader?: ReturnType<typeof watch> } = {};
    const [alice, bob] = await Promise.all([
      signIn(browser, 'alice', page => { watched.sender = watch(page); return Promise.resolve(); }),
      signIn(browser, 'bob', async page => { watched.reader = watch(page); await cuttable(page); }),
    ]);
    const { sender, reader } = watched;
    if (!sender || !reader) throw new Error('a page was not watched');
    const channel = await room(alice, bob);
    const topic = 'timing ' + tagged();
    const sent: { id: string; asked: number; answered: number }[] = [];
    for (const body of ['first', 'second']) {
      const asked = Date.now();
      const { id } = await post(alice, channel.id, topic, body);
      sent.push({ id, asked, answered: Date.now() });
    }
    await expect.poll(() => sent.every(({ id }) => reader.came.has(id)), slow).toBe(true).catch(() => undefined);

    // Milliseconds from the moment the first message was sent; null: it did not happen.
    const start = sent[0]?.asked ?? 0;
    const after = (time: number | undefined) => (time === undefined ? null : time - start);
    const side = ({ connections, came }: ReturnType<typeof watch>) => ({
      connections: connections.map(({ opened, hello, closed }) => [after(opened), after(hello), after(closed)]),
      came: sent.map(({ id }) => after(came.get(id))),
    });
    // One short line: some reports keep only the start of a failure.
    const times = JSON.stringify({ sent: sent.map(({ asked, answered }) => [after(asked), after(answered)]), reader: side(reader), sender: side(sender) });
    console.log('EVENT TIMES', run, times);
    expect(sent.filter(({ id }) => !reader.came.has(id)).length, times).toBe(0);
  });
}
