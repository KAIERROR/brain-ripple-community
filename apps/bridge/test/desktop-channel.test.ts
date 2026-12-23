import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  answerLine, channelLines, endsWithApp, endsWithinMs, folderRunner, maxLineBytes, memberGate, readStdinStart, replyPrefix, serveDesktop, tokenFromLine,
  type ChannelLine,
  type DesktopChannel,
} from '../src/desktop-channel.ts';

const token = 'fake_pairing_token_0123456789abcdef';
const keyA = 'lk_' + 'a'.repeat(32);
const keyB = 'lk_' + 'b'.repeat(32);

async function* chunks(...parts: (string | Buffer)[]) {
  for (const part of parts) yield await Promise.resolve(part);
}
async function collect(lines: AsyncIterable<ChannelLine>) {
  const out: ChannelLine[] = [];
  for await (const line of lines) out.push(line);
  return out;
}
function channel(run: DesktopChannel['run'] = () => Promise.resolve({ ok: true, output: { items: [] } })) {
  const written: string[] = [];
  const spy = vi.fn(run);
  const logged: string[] = [];
  const vault = { hold: vi.fn<DesktopChannel['vault']['hold']>(() => Promise.resolve(null)), release: vi.fn<() => void>() };
  const gone = vi.fn<() => void>();
  const value: DesktopChannel = {
    run: spy, vault, gone, write: line => { written.push(line); }, secrets: () => [token, keyA], log: line => { logged.push(line); },
  };
  const replies = () => written.map(line => {
    expect(line.startsWith(replyPrefix) && line.endsWith('\n')).toBe(true);
    return JSON.parse(line.slice(replyPrefix.length)) as unknown;
  });
  return { value, spy, vault, gone, written, logged, replies };
}

describe('channelLines', () => {
  it('splits lines across chunks and drops a trailing carriage return', async () => {
    expect(await collect(channelLines(chunks('to', 'ken\r\n{"id":"1"', '}\n', Buffer.from('中文\n'))))).toEqual(['token', '{"id":"1"}', '中文']);
  });

  it('a line over 64 KiB is marked once and dropped; the next line still arrives', async () => {
    const long = 'x'.repeat(maxLineBytes + 1);
    expect(await collect(channelLines(chunks(long.slice(0, 40_000), long.slice(40_000) + '\nnext\n')))).toEqual([{ oversize: true }, 'next']);
    // Exactly 64 KiB is still a line.
    expect(await collect(channelLines(chunks('y'.repeat(maxLineBytes) + '\n')))).toEqual(['y'.repeat(maxLineBytes)]);
  });
});

describe('tokenFromLine', () => {
  it('takes the pairing token from the first line', () => {
    expect(tokenFromLine(token + ' ')).toBe(token);
  });

  it('refuses a request sent before the token: nothing runs and the Bridge does not start', async () => {
    const lines = channelLines(chunks(JSON.stringify({ id: '1', command: 'folders_list', input: {} }) + '\n' + token + '\n'))[Symbol.asyncIterator]();
    expect(() => tokenFromLine(undefined)).toThrow();
    expect(() => tokenFromLine({ oversize: true })).toThrow();
    const first = await lines.next();
    expect(() => tokenFromLine(first.value as ChannelLine)).toThrow('stdin 沒有收到配對權杖。');
  });
});

describe('answerLine', () => {
  it('answers a folder command with its id, behind the prefix', async () => {
    const { value, spy, replies } = channel();
    await answerLine(JSON.stringify({ id: 'r-1', command: 'folders_list', input: {} }), value);
    expect(spy).toHaveBeenCalledWith('folders_list', {});
    expect(replies()).toEqual([{ id: 'r-1', ok: true, output: { items: [] } }]);
  });

  it('refuses an unknown command and never passes it on', async () => {
    const { value, spy, replies } = channel();
    for (const command of ['run_task', 'folder_pick', '__proto__', 'folders_list ']) {
      await answerLine(JSON.stringify({ id: command, command, input: {} }), value);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(replies()).toEqual(['run_task', 'folder_pick', '__proto__', 'folders_list '].map(id => ({ id, ok: false, error: 'invalid' })));
  });

  it('refuses a line over 64 KiB, not JSON, or the wrong shape, without running anything', async () => {
    const { value, spy, replies } = channel();
    await answerLine({ oversize: true }, value);
    await answerLine('not json', value);
    await answerLine('null', value);
    await answerLine(JSON.stringify({ id: 'r-2', command: 'folders_list', input: {}, token }), value);
    await answerLine(JSON.stringify({ id: 'z'.repeat(129), command: 'folders_list' }), value);
    expect(spy).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      { id: null, ok: false, error: 'invalid' },
      { id: null, ok: false, error: 'invalid' },
      { id: null, ok: false, error: 'invalid' },
      { id: 'r-2', ok: false, error: 'invalid' },
      { id: null, ok: false, error: 'invalid' },
    ]);
  });

  it('never writes the token or the local_key: such an answer becomes invalid', async () => {
    for (const secret of [token, keyA]) {
      const { value, written } = channel(() => Promise.resolve({ ok: true, output: { items: [{ name: 'x' + secret }] } }));
      await answerLine(JSON.stringify({ id: 'r-3', command: 'folders_list' }), value);
      expect(written).toEqual([replyPrefix + JSON.stringify({ id: 'r-3', ok: false, error: 'invalid' }) + '\n']);
    }
  });

  it('a request id that holds a secret is not repeated in the answer', async () => {
    const { value, written } = channel();
    await answerLine(JSON.stringify({ id: 'x' + token, command: 'folders_list' }), value);
    expect(written).toEqual([replyPrefix + JSON.stringify({ id: null, ok: false, error: 'invalid' }) + '\n']);
  });

  it('a command that throws answers invalid and logs only the error kind', async () => {
    const { value, replies, logged } = channel(() => Promise.reject(new TypeError('/Users/someone/secret path')));
    await answerLine(JSON.stringify({ id: 'r-4', command: 'folder_log', input: {} }), value);
    expect(replies()).toEqual([{ id: 'r-4', ok: false, error: 'invalid' }]);
    expect(logged.join('\n')).not.toContain('/Users/someone');
  });
});

describe('folderRunner', () => {
  let home = '';
  beforeAll(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-channel-')));
    await mkdir(join(home, 'Projects', 'notes'), { recursive: true });
  });
  afterAll(async () => { await rm(home, { recursive: true, force: true }); });

  it('bridge_offline before any heartbeat, local_not_allowed when the heartbeat brought no key', async () => {
    const heartbeat: { key?: string | null } = {};
    const run = folderRunner(() => heartbeat.key, { dataRoot: join(home, '.brain-ripple') }, { home });
    expect(await run('folders_list', {})).toEqual({ ok: false, error: 'bridge_offline' });
    heartbeat.key = null;
    expect(await run('folders_list', {})).toEqual({ ok: false, error: 'local_not_allowed' });
  });

  it("each key has its own list; a new key wins and never sees the old key's folders", async () => {
    let key: string | null | undefined = keyA;
    const run = folderRunner(() => key, { dataRoot: join(home, '.brain-ripple') }, { home });
    const notes = join(home, 'Projects', 'notes');
    expect(await run('folder_add', { path: notes })).toMatchObject({ ok: true, output: { path: notes } });
    expect(await run('folders_list', {})).toMatchObject({ ok: true, output: { items: [{ path: notes }] } });
    key = keyB;
    expect(await run('folders_list', {})).toEqual({ ok: true, output: { items: [] } });
    key = keyA;
    expect(await run('folders_list', {})).toMatchObject({ ok: true, output: { items: [{ path: notes }] } });
  });
});

describe('memberGate', () => {
  it('after the person left, folders_list answers bridge_offline and never reaches the folder runner', async () => {
    const inner = vi.fn<DesktopChannel['run']>(() => Promise.resolve({ ok: true, output: { items: [] } }));
    const gate = memberGate(inner);
    const { value, replies } = channel(gate.run);
    await answerLine(JSON.stringify({ id: 'before', command: 'folders_list', input: {} }), value);
    await gate.leave();
    await answerLine(JSON.stringify({ id: 'after', command: 'folders_list', input: {} }), value);
    expect(replies()).toEqual([
      { id: 'before', ok: true, output: { items: [] } },
      { id: 'after', ok: false, error: 'bridge_offline' },
    ]);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('leave waits for a command that already started (also one that fails) before the data may be deleted', async () => {
    const order: string[] = [];
    const finish: (() => void)[] = [];
    const gate = memberGate(command => new Promise((resolve, reject) => {
      finish.push(() => {
        order.push(command + ' ended');
        if (command === 'folder_add') reject(new Error('disk full'));
        else resolve({ ok: true, output: {} });
      });
    }));
    const add = gate.run('folder_add', {}).catch(() => undefined);
    const update = gate.run('folder_update', {});
    const left = gate.leave().then(() => { order.push('forget'); });
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    expect(order).toEqual([]);
    finish[0]?.();
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    expect(order).toEqual(['folder_add ended']);
    finish[1]?.();
    await Promise.all([add, update, left]);
    expect(order).toEqual(['folder_add ended', 'folder_update ended', 'forget']);
  });

  it('a command that comes while leave still waits answers bridge_offline and never reaches the folder runner', async () => {
    const finish: (() => void)[] = [];
    const inner = vi.fn<DesktopChannel['run']>(command => command === 'folder_update'
      ? new Promise((resolve) => { finish.push(() => { resolve({ ok: true, output: {} }); }); })
      : Promise.resolve({ ok: true, output: {} }));
    const gate = memberGate(inner);
    const first = gate.run('folder_update', {});
    let forgotten = false;
    const left = gate.leave().then(() => { forgotten = true; });
    await expect(gate.run('folder_add', {})).resolves.toEqual({ ok: false, error: 'bridge_offline' });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(forgotten).toBe(false);
    finish[0]?.();
    await Promise.all([first, left]);
    expect(forgotten).toBe(true);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('leave with nothing running resolves at once', async () => {
    await expect(memberGate(() => Promise.resolve({ ok: true, output: {} })).leave()).resolves.toBeUndefined();
  });
});

describe('the app\'s questions about the vault\'s window', () => {
  it('get a clear yes, or why not, and need nobody\'s key', async () => {
    const { value, spy, vault, replies } = channel();
    const ask = (command: string) => answerLine(JSON.stringify({ id: 'v', command, input: null }), value);
    await ask('vault_hold');
    for (const no of ['in_use', 'unsupported'] as const) {
      vault.hold.mockResolvedValueOnce(no);
      await ask('vault_hold');
    }
    expect(vault.release).not.toHaveBeenCalled();
    await ask('vault_release');
    expect(replies()).toEqual([{ id: 'v', ok: true, output: { held: true } }, { id: 'v', ok: false, error: 'in_use' },
      { id: 'v', ok: false, error: 'unsupported' }, { id: 'v', ok: true, output: { held: false } }]);
    expect([vault.hold.mock.calls.length, vault.release.mock.calls.length, spy.mock.calls.length]).toEqual([3, 1, 0]);
  });
});

describe('an app that is gone', () => {
  const ask = JSON.stringify({ id: 'v', command: 'vault_hold', input: null }) + '\n';

  it('is noticed when the channel ends or breaks, and nothing starts again for it', async () => {
    const { value, vault, gone } = channel();
    await serveDesktop(channelLines(chunks(ask))[Symbol.asyncIterator](), value);
    expect([vault.hold.mock.calls.length, gone.mock.calls.length]).toEqual([1, 1]);
    const broken = (async function* () { yield await Promise.resolve(ask.trim()); throw new Error('fake'); })();
    await expect(serveDesktop(broken, value)).rejects.toThrow('fake');
    expect([vault.hold.mock.calls.length, gone.mock.calls.length]).toEqual([2, 2]);
    expect(vault.release).not.toHaveBeenCalled();
  });

  it('is noticed while a command is still being answered', async () => {
    let finish: () => void = () => undefined;
    const { value, spy, gone, replies } = channel(() => new Promise(resolve => { finish = () => { resolve({ ok: true, output: {} }); }; }));
    const line = JSON.stringify({ id: 'a', command: 'folders_list', input: {} }) + '\n';
    const served = serveDesktop(channelLines(chunks(line))[Symbol.asyncIterator](), value);
    await vi.waitFor(() => { expect([spy.mock.calls.length, gone.mock.calls.length]).toEqual([1, 1]); });
    expect(replies()).toEqual([]);
    finish();
    await served;
    expect(replies()).toEqual([{ id: 'a', ok: true, output: {} }]);
  });

  it('ends its Bridge: the MCP servers are closed first, then the rest stops, and after ten seconds the process ends', () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const gone = endsWithApp({
        closeServers: () => { order.push('servers'); return Promise.reject(new Error('fake')); },
        stop: () => { order.push('stop'); },
        exit: () => { order.push('exit'); },
      });
      gone();
      gone();
      expect(order).toEqual(['servers', 'stop']);
      expect(endsWithinMs).toBe(10_000);
      vi.advanceTimersByTime(endsWithinMs - 1);
      expect(order).toEqual(['servers', 'stop']);
      vi.advanceTimersByTime(1);
      expect(order).toEqual(['servers', 'stop', 'exit']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('serveDesktop', () => {
  it('answers every line after the token in order, until stdin closes', async () => {
    const lines = channelLines(chunks(
      token + '\n',
      JSON.stringify({ id: 'a', command: 'folders_list', input: {} }) + '\n',
      'x'.repeat(maxLineBytes + 10) + '\n',
      JSON.stringify({ id: 'b', command: 'shell', input: { cmd: 'ls' } }) + '\n',
    ))[Symbol.asyncIterator]();
    expect(tokenFromLine((await lines.next()).value as ChannelLine)).toBe(token);
    const { value, spy, replies } = channel();
    await serveDesktop(lines, value);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(replies()).toEqual([
      { id: 'a', ok: true, output: { items: [] } },
      { id: null, ok: false, error: 'invalid' },
      { id: 'b', ok: false, error: 'invalid' },
    ]);
  });

  it('passes the three extension commands on, and no folder command waits while a server is opened', async () => {
    const commands = ['extension_set', 'folders_list', 'folder_log', 'mcp_accept_tools', 'extensions_list', 'extensions_forget'];
    const lines = channelLines(chunks(...commands.map(command => JSON.stringify({ id: command, command, input: {} }) + '\n')))[Symbol.asyncIterator]();
    let opened: () => void = () => undefined;
    const slow = new Promise<void>(resolve => { opened = resolve; });
    let folders = 0;
    const { value, spy, replies } = channel(async name => {
      if (name === 'extension_set') await slow;
      if (name.startsWith('folder')) {
        expect(folders += 1).toBe(1);
        await new Promise(resolve => { setTimeout(resolve, 5); });
        folders -= 1;
      }
      return { ok: true, output: name };
    });
    const served = serveDesktop(lines, value).then(() => true);
    const finished = await Promise.race([served, new Promise<false>(resolve => { setTimeout(() => { resolve(false); }, 2_000); })]);
    if (!finished) opened();
    expect(finished, 'the other commands waited for the server being opened').toBe(true);
    const done = commands.slice(1, 5).map(id => ({ id, ok: true, output: id }));
    expect(replies()).toEqual([...done, { id: 'extensions_forget', ok: false, error: 'invalid' }]);
    opened();
    await vi.waitFor(() => { expect(replies()).toContainEqual({ id: 'extension_set', ok: true, output: 'extension_set' }); });
    expect(spy.mock.calls.map(([name]) => name)).toEqual(commands.slice(0, 5));
  });
});

describe('readStdinStart (stdin protocol, ruling 2026-12-12)', () => {
  // Fake identity: a made-up 43-character key, not a real one.
  const identity = { desktop_public_key: 'k'.repeat(43), bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me' };
  // Fake socket and token.
  const cua = { socket: '/tmp/fake-cua.sock', token: 'ab'.repeat(32) };
  const listLine = JSON.stringify({ id: 'a', command: 'folders_list', input: {} });
  /** The lines of `text`, counting how many the reader pulled. */
  function pulled(text: string) {
    const inner = channelLines(chunks(text))[Symbol.asyncIterator]();
    let count = 0;
    const lines: AsyncIterator<ChannelLine> = { next: () => { count += 1; return inner.next(); } };
    return { lines, count: () => count };
  }
  const answered = { id: 'a', ok: true, output: { items: [] } };

  it('1: identity on line 2, the socket on line 3 and a folder command on line 4 all take effect', async () => {
    const { lines } = pulled([token, JSON.stringify(identity), JSON.stringify(cua), listLine, ''].join('\n'));
    const close = vi.fn();
    const start = await readStdinStart(lines, true, close);
    expect(start).toEqual({ token, desktop: identity, cua, channel: true });
    expect(close).not.toHaveBeenCalled();
    const { value, spy, replies } = channel();
    await serveDesktop(lines, value);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(replies()).toEqual([answered]);
  });

  it('2: empty lines 2 and 3 mean no Computer Use; the folder command on line 4 still works', async () => {
    const { lines } = pulled(token + '\n\n\n' + listLine + '\n');
    const start = await readStdinStart(lines, true, vi.fn());
    expect(start).toEqual({ token, desktop: undefined, cua: undefined, channel: true });
    const { value, spy, replies } = channel();
    await serveDesktop(lines, value);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(replies()).toEqual([answered]);
  });

  it('3: an identity or a socket after its own line never turns Computer Use on; it is refused like any bad line', async () => {
    // Line 3 and line 4 hold an identity (line 3 is not its line either), line 5 a socket.
    const { lines } = pulled([token, '', JSON.stringify(identity), JSON.stringify(identity), JSON.stringify(cua), ''].join('\n'));
    const start = await readStdinStart(lines, true, vi.fn());
    expect(start).toEqual({ token, desktop: undefined, cua: undefined, channel: true });
    const { value, spy, replies, logged } = channel();
    await serveDesktop(lines, value);
    expect(spy).not.toHaveBeenCalled();
    expect(replies()).toEqual([{ id: null, ok: false, error: 'invalid' }, { id: null, ok: false, error: 'invalid' }]);
    expect(logged.join('\n')).not.toContain(identity.desktop_public_key);
    expect(logged.join('\n')).not.toContain(cua.token);
  });

  it('3b: the identity and the socket do not count on each other\'s line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { lines } = pulled([token, JSON.stringify(cua), JSON.stringify(identity), ''].join('\n'));
    const start = await readStdinStart(lines, true, vi.fn());
    expect(start).toEqual({ token, desktop: undefined, cua: undefined, channel: true });
    expect(warn.mock.calls.flat().join(' ')).not.toContain(cua.token);
    warn.mockRestore();
  });

  it('4: without --desktop-status only line 1 is read, then stdin is closed', async () => {
    const { lines, count } = pulled(token + '\n' + JSON.stringify(identity) + '\n' + listLine + '\n');
    const close = vi.fn();
    const start = await readStdinStart(lines, false, close);
    expect(start).toEqual({ token, desktop: undefined, cua: undefined, channel: false });
    expect(close).toHaveBeenCalledTimes(1);
    expect(count()).toBe(1);
  });

  it('5: stdin ends before line 2: no identity, no folder channel, and the Bridge still starts', async () => {
    const { lines } = pulled(token + '\n');
    const start = await readStdinStart(lines, true, vi.fn());
    expect(start).toEqual({ token, desktop: undefined, cua: undefined, channel: false });
  });

  it('6: stdin ends after the identity: no socket, no folder channel, and the Bridge still starts', async () => {
    const { lines } = pulled(token + '\n' + JSON.stringify(identity) + '\n');
    const start = await readStdinStart(lines, true, vi.fn());
    expect(start).toEqual({ token, desktop: identity, cua: undefined, channel: false });
  });

  it('8: a good socket on line 3 is not used when line 2 is empty or malformed; line 4 still works', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const second of ['', '{"desktop_public_key":"short"}']) {
      const { lines } = pulled([token, second, JSON.stringify(cua), listLine, ''].join('\n'));
      const start = await readStdinStart(lines, true, vi.fn());
      expect(start).toEqual({ token, desktop: undefined, cua: undefined, channel: true });
      const { value, replies } = channel();
      await serveDesktop(lines, value);
      expect(replies()).toEqual([answered]);
    }
    expect(warn.mock.calls.flat().join(' ')).not.toContain(cua.token);
    warn.mockRestore();
  });

  it('9: a malformed line 3 gives no socket and is never logged; line 4 still works', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const third of [JSON.stringify({ ...cua, extra: 1 }), JSON.stringify(cua).slice(0, -1), cua.token]) {
      const { lines } = pulled([token, JSON.stringify(identity), third, listLine, ''].join('\n'));
      const start = await readStdinStart(lines, true, vi.fn());
      expect(start).toEqual({ token, desktop: identity, cua: undefined, channel: true });
      const { value, replies } = channel();
      await serveDesktop(lines, value);
      expect(replies()).toEqual([answered]);
    }
    expect(warn).toHaveBeenCalledTimes(3);
    const logged = warn.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain(cua.token);
    expect(logged).not.toContain(cua.socket);
    warn.mockRestore();
  });

  it('a malformed line 2 gives no identity and never logs the line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { lines } = pulled(token + '\n{"desktop_public_key":"secret-looking"}\n\n');
    const start = await readStdinStart(lines, true, vi.fn());
    expect(start).toEqual({ token, desktop: undefined, cua: undefined, channel: true });
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret-looking');
    warn.mockRestore();
  });
});
