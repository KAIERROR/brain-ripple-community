// HelperLink (agent-browser.ts) over the unix socket the desktop app names on stdin line 3 (contract
// bridgeStdinCua.agent_browser). The other end is the signed vault helper (apps/desktop/vault-helper/
// AgentServer.swift).
// - The token is the first line; then one JSON message per line: {id, request} → {id, result} or {id, error}, and
//   {event, …} unasked. The helper's order is kept: an answer is handled before the next line is read, because a fill's
//   answer comes before the 「document」 it caused (helperEvent).
// - One connection for the Bridge's life, made on the first request; the helper takes no second one, and closes its
//   browser with it. A connection that failed or ended is never made again: every request then rejects with HelperGone
//   until the Bridge restarts. The same after a line that cannot be read: what it said may have been a lock.
// - An error's text is dropped: it could quote the page. Nothing here is ever logged.
import { connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';
import type { BridgeStdinAgentBrowser } from '@brain-ripple/contracts/desktop';
import { z } from 'zod';

import { HelperGone } from './agent-browser.ts';
import type { HelperLink } from './agent-browser.ts';

/** The helper's own limits are 20 to 45 s for one step in the browser. */
export const helperLimits = { answerMs: 90_000, lineBytes: 32 * 1024 * 1024 };

const answer = z.strictObject({ id: z.number().int().positive(), result: z.record(z.string(), z.unknown()) });
const failed = z.strictObject({ id: z.number().int().positive(), error: z.string() });
const unasked = z.looseObject({ event: z.string() });
const message = z.union([answer, failed, unasked]);

const started = z.object({ pid: z.number().int().positive() });
const running = z.object({ pid: z.number().int().positive().nullable() });
const opened = z.object({ tabId: z.string().min(1).max(200) });

interface Waiting { resolve: (result: Record<string, unknown>) => void; reject: (problem: Error) => void }

export function helperLink(line: BridgeStdinAgentBrowser, connect: (path: string) => Socket = netConnect, limits = helperLimits): HelperLink {
  const waiting = new Map<number, Waiting>();
  let events: (event: unknown) => void = () => undefined;
  let closed: () => void = () => undefined;
  let socket: Socket | undefined;
  let last = 0;
  let gone = false;

  const end = () => {
    if (gone) return;
    gone = true;
    socket?.destroy();
    const left = [...waiting.values()];
    waiting.clear();
    for (const one of left) one.reject(new HelperGone());
    closed();
  };

  const read = (text: string) => {
    const parsed = message.parse(JSON.parse(text));
    if ('event' in parsed) { events(parsed); return; }
    const id = parsed.id;
    if (id > last) throw new Error('an answer to nothing');
    const one = waiting.get(id);
    waiting.delete(id);
    if ('result' in parsed) one?.resolve(parsed.result);
    else one?.reject(new Error('The helper refused.'));
  };

  /** Every line in order. What waits for an answer goes on before the next line is read. */
  async function listen(from: Socket) {
    let pieces: Buffer[] = [];
    let size = 0;
    for await (const chunk of from as AsyncIterable<Buffer>) {
      let rest = chunk;
      for (let at = rest.indexOf(10); at >= 0; at = rest.indexOf(10)) {
        const text = Buffer.concat([...pieces, rest.subarray(0, at)]).toString('utf8');
        pieces = [];
        size = 0;
        rest = rest.subarray(at + 1);
        read(text);
        await new Promise<void>(resolve => { setImmediate(resolve); });
        if (gone) return;
      }
      pieces.push(rest);
      size += rest.length;
      if (size > limits.lineBytes) return;
    }
  }

  const connected = () => {
    if (socket) return socket;
    socket = connect(line.socket);
    socket.on('error', end);
    socket.write(line.token + '\n');
    listen(socket).catch(() => undefined).finally(end);
    return socket;
  };

  const ask = (request: object) => new Promise<Record<string, unknown>>((resolve, reject) => {
    if (gone) { reject(new HelperGone()); return; }
    const to = connected();
    last += 1;
    const id = last;
    const timer = setTimeout(() => {
      waiting.delete(id); // Its answer may still come; then it is dropped.
      reject(new Error('The helper did not answer in time.'));
    }, limits.answerMs);
    waiting.set(id, {
      resolve: result => { clearTimeout(timer); resolve(result); },
      reject: problem => { clearTimeout(timer); reject(problem); },
    });
    to.write(JSON.stringify({ id, request }) + '\n');
  });

  return {
    get gone() { return gone; },
    status: async () => running.parse(await ask({ op: 'status' })),
    open: async () => started.parse(await ask({ op: 'open' })),
    newTab: async url => opened.parse(await ask({ op: 'newTab', url })),
    closeTab: async tabId => { await ask({ op: 'closeTab', tabId }); },
    click: async (tabId, docId, backendNodeId) => { await ask({ op: 'click', tabId, docId, backendNodeId }); },
    // Only a step on what was read carries the document it was read in; for any other the helper refuses the field.
    cdp: (method, params, tabId, docId) => ask({ op: 'cdp', method, params, tabId, ...(docId !== undefined && { docId }) }),
    items: tabId => ask({ op: 'items', tabId }),
    secretField: (tabId, docId, backendNodeId) => ask({ op: 'secretField', tabId, docId, backendNodeId }),
    fill: async request => JSON.stringify(await ask(JSON.parse(request) as object)),
    onEvent: listener => { events = listener; },
    onClose: listener => { closed = listener; },
  };
}
