// the line to the signed helper, over a real unix socket with a fake helper behind it (FAKE DATA only). The
// wire format is the helper's own (apps/desktop/vault-helper/AgentServer.swift); the real one is the check.
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { HelperGone } from '../src/agent-browser.ts';
import { helperLimits, helperLink } from '../src/helper-link.ts';

const token = 'c3'.repeat(32);
const secret = 'Fake-Pa55word-測試';
type Request = { op: string } & Record<string, unknown>;

let dir = '';
let path = '';
let server: Server;
let connections: Socket[] = [];
/** The lines the fake helper got, the token first. */
let lines: string[] = [];
/** What the fake helper writes for one request. */
let respond: (request: Request, id: number, to: Socket) => void = () => undefined;
const answer = (to: Socket, id: number, result: object) => { to.write(JSON.stringify({ id, result }) + '\n'); };
const requests = () => lines.slice(1).map(line => (JSON.parse(line) as { request: Request }).request);

beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'br-helper-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  connections = [];
  lines = [];
  respond = (_request, id, to) => { answer(to, id, {}); };
  path = join(dir, String(Math.random()).slice(2, 8) + '.sock');
  server = createServer(socket => {
    connections.push(socket);
    socket.on('error', () => undefined);
    let text = '';
    let named = false; // Each connection says the token first.
    socket.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk;
      for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n')) {
        const line = text.slice(0, at);
        text = text.slice(at + 1);
        lines.push(line);
        if (!named) { named = true; continue; }
        const { id, request } = JSON.parse(line) as { id: number; request: Request };
        respond(request, id, socket);
      }
    });
  });
  await new Promise<void>(resolve => { server.listen(path, resolve); });
});
afterEach(async () => {
  for (const socket of connections) socket.destroy();
  await new Promise(resolve => { server.close(resolve); });
});
const link = (limits = helperLimits) => helperLink({ socket: path, token }, undefined, limits);

describe('the line to the helper', () => {
  it('connects on the first request, says the token first, and asks in the helper\'s own words', async () => {
    const to = link();
    await new Promise(resolve => { setTimeout(resolve, 20); });
    expect(connections).toHaveLength(0);
    respond = ({ op }, id, socket) => {
      answer(socket, id, { status: { pid: null }, open: { pid: 900 }, newTab: { tabId: 'T1' }, fill: { outcome: 'filled' }, items: { items: [] }, secretField: { secret: true } }[op] ?? {});
    };
    expect(await to.status()).toEqual({ pid: null });
    expect(await to.open()).toEqual({ pid: 900 });
    expect(await to.newTab('https://shop.example.test/')).toEqual({ tabId: 'T1' });
    await to.click('T1', 3, 105);
    await to.cdp('Page.getFrameTree', {}, 'T1');
    await to.cdp('Input.insertText', { text: 'a' }, 'T1', 3);
    expect(await to.items('T1')).toEqual({ items: [] });
    expect(await to.secretField('T1', 3, 105)).toEqual({ secret: true });
    expect(JSON.parse(await to.fill(JSON.stringify({ op: 'fill', tabId: 'T1' })))).toEqual({ outcome: 'filled' });
    await to.closeTab('T1');
    expect(lines[0]).toBe(token);
    expect(requests()).toEqual([
      { op: 'status' }, { op: 'open' }, { op: 'newTab', url: 'https://shop.example.test/' },
      { op: 'click', tabId: 'T1', docId: 3, backendNodeId: 105 },
      // Reading names no document: the helper refuses the field there.
      { op: 'cdp', method: 'Page.getFrameTree', params: {}, tabId: 'T1' },
      { op: 'cdp', method: 'Input.insertText', params: { text: 'a' }, tabId: 'T1', docId: 3 },
      { op: 'items', tabId: 'T1' }, { op: 'secretField', tabId: 'T1', docId: 3, backendNodeId: 105 }, { op: 'fill', tabId: 'T1' }, { op: 'closeTab', tabId: 'T1' },
    ]);
    expect(connections).toHaveLength(1);
  });

  it('keeps the helper\'s order: what waits for an answer goes on before the event after it', async () => {
    const to = link();
    const order: string[] = [];
    to.onEvent(event => { order.push((event as { event: string }).event); });
    respond = (_request, id, socket) => {
      socket.write('{"event":"tab"}\n' + JSON.stringify({ id, result: { outcome: 'filled' } }) + '\n{"event":"document"}\n{"event":"gone"}\n');
    };
    await to.fill('{"op":"fill"}').then(() => { order.push('answer'); });
    await expect.poll(() => order).toEqual(['tab', 'answer', 'document', 'gone']);
  });

  it('puts a line together from many pieces', async () => {
    const to = link();
    respond = (_request, id, socket) => {
      const bytes = Buffer.from(JSON.stringify({ id, result: { text: '登入頁' } }) + '\n');
      void (async () => {
        for (const byte of bytes) { socket.write(Buffer.of(byte)); await new Promise(resolve => { setImmediate(resolve); }); }
      })();
    };
    expect(await to.items('T1')).toEqual({ text: '登入頁' });
  });

  it('a refusal says nothing of what the helper wrote', async () => {
    const to = link();
    respond = (_request, id, socket) => { socket.write(JSON.stringify({ id, error: 'the page says ' + secret }) + '\n'); };
    const problem = await to.click('T1', 1, 2).catch((error: unknown) => error as Error);
    expect(problem).toBeInstanceOf(Error);
    expect(problem).not.toBeInstanceOf(HelperGone);
    expect((problem as Error).message).not.toContain(secret);
    expect(to.gone).toBe(false);
  });

  it('a helper that ended is gone for good: what waited is told, and no second connection is made', async () => {
    let tried = 0;
    const to = helperLink({ socket: path, token }, at => { tried += 1; return connect(at); });
    let closed = 0;
    to.onClose(() => { closed += 1; });
    respond = (_request, _id, socket) => { socket.destroy(); };
    await expect(to.open()).rejects.toBeInstanceOf(HelperGone);
    expect(to.gone).toBe(true);
    const later = Promise.allSettled([to.status(), to.open()]);
    expect(tried).toBe(1); // Before their answers: on a second connection they would wait for one.
    const gone = { status: 'rejected', reason: expect.any(HelperGone) as unknown };
    expect(await later).toEqual([gone, gone]);
    expect([closed, connections.length]).toEqual([1, 1]);
  });

  it('a helper that cannot be reached is asked once', async () => {
    let tried = 0;
    const to = helperLink({ socket: join(dir, 'nothing.sock'), token }, at => { tried += 1; return connect(at); });
    await expect(to.status()).rejects.toBeInstanceOf(HelperGone);
    await expect(to.open()).rejects.toBeInstanceOf(HelperGone);
    expect([tried, to.gone]).toEqual([1, true]);
  });

  it('a line that cannot be read ends the connection: it may have been a lock', async () => {
    for (const bad of ['not json', '{"id":1}', '{"id":99,"result":{}}', 'x'.repeat(5000)]) {
      const to = link({ ...helperLimits, lineBytes: 4096 });
      respond = (_request, _id, socket) => { socket.write(bad + (bad.length > 4096 ? '' : '\n')); };
      await expect(to.status()).rejects.toBeInstanceOf(HelperGone);
      expect(to.gone).toBe(true);
      lines = [];
    }
  });

  it('a step the helper does not answer fails after the limit, and its late answer is dropped', async () => {
    const to = link({ ...helperLimits, answerMs: 50 });
    let late: () => void = () => undefined;
    respond = ({ op }, id, socket) => { if (op === 'open') late = () => { answer(socket, id, { pid: 900 }); }; else answer(socket, id, { pid: 7 }); };
    await expect(to.open()).rejects.toThrow('did not answer in time');
    late();
    expect(await to.status()).toEqual({ pid: 7 });
    expect(to.gone).toBe(false);
  });
});
