import { expect } from '@playwright/test';
import { serverEvent } from '@brain-ripple/contracts/realtime';
import type { Message } from '@brain-ripple/contracts/chat';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import type { Page, WebSocketRoute } from '@playwright/test';

const slow = { timeout: 10_000 };
type MessageChange = Extract<ServerEvent, { type: 'message.created' | 'message.edited' | 'message.deleted' }>;

/**
 * For a test that changes the messages a page reads: the page's live events carry the same messages, so they get the
 * same `change`. A live message that comes after a read can take its place on the page. Call it before the page connects.
 */
export async function changeLiveMessages(page: Page, change: (message: Message) => Message) {
  let socket: WebSocketRoute | undefined;
  let keep: (event: MessageChange) => boolean = () => false;
  const kept: MessageChange[] = [];
  let gate: Promise<void> | undefined;
  await page.routeWebSocket('**/api/realtime', async opened => {
    await gate;
    socket = opened;
    opened.connectToServer().onMessage(frame => {
      let payload: unknown;
      try { payload = JSON.parse(String(frame)); } catch { payload = undefined; }
      const event = serverEvent.safeParse(payload).data;
      if (event?.type !== 'message.created' && event?.type !== 'message.edited' && event?.type !== 'message.deleted') {
        opened.send(frame);
        return;
      }
      if (keep(event)) kept.push(event);
      else opened.send(JSON.stringify({ ...event, message: change(event.message) }));
    });
  });
  return {
    /** From now on the page does not get these events. */
    keep: (which: (event: MessageChange) => boolean) => { keep = which; },
    /** The server has sent this event, and the page did not get it. */
    hasKept: (type: MessageChange['type'], messageId: string) =>
      expect.poll(() => kept.some(event => event.type === type && event.message.id === messageId), slow).toBe(true),
    /** The page's next connection waits for the returned function. */
    holdNextConnection: () => {
      let connect = () => { /* set below */ };
      gate = new Promise<void>(resolve => { connect = resolve; });
      return () => { connect(); };
    },
    /** The page gets the kept events on the connection it has now, with `change` or with another one. May be called again. */
    sendKept: (as = change) => {
      if (!socket) throw new Error('the page has no connection');
      for (const event of kept) socket.send(JSON.stringify({ ...event, message: as(event.message) }));
    },
  };
}
