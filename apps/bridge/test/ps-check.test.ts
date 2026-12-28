// The line that says whether this Bridge can read what runs on this computer. The real command writes it from the real ps;
// everything else is asked of the function itself, with a ps of the test's own.
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService } from '../../bridge-mock/test/fake-service.ts';
import { noteProcessesReadable } from '../src/ps-check.ts';
import { alive, bridgeToken, newPlace, pidsOf, removePlace, runBridge, shellProgram, until, type Place } from './bridge-place.ts';

let place: Place;
let file = '';
const close: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  place = await newPlace();
  file = join(place.home, '.brain-ripple', 'ps-check.txt');
});
afterEach(async () => {
  for (const each of close.splice(0).reverse()) await each();
  await removePlace(place);
});

const there = (path: string) => stat(path).then(() => true, () => false);
/** The whole file is this one line. */
const line = (text: string, { pid = process.pid, kind = '開發版' }: { pid?: number | undefined; kind?: string } = {}) =>
  new RegExp('^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}[+-]\\d{2}:\\d{2} Bridge ' + String(pid) + ' ' + kind + ' '
    + text.replace(/[()]/g, '\\$&') + '\\n$');
const other = '2026-01-01T00:00:00+08:00 Bridge 1 開發版 讀得到\n';

const started = 'Mon Dec 28 01:02:03 2026';
const user = String(process.getuid?.() ?? 0);
const row = (...columns: (string | number)[]) => columns.join(' ') + '\n';
const own = row(process.pid, process.ppid, process.pid, user, started);
const app = row(process.ppid, 1, process.ppid, user, started);

/** A ps that prints this. */
async function shows(text: string, more = '') {
  await writeFile(join(place.dir, 'rows'), text);
  return shellProgram(place, 'shown-programs', `cat '${join(place.dir, 'rows')}'\n${more}`);
}
/** A ps that does not answer in time, and that SIGTERM does not end. */
const silent = (first = '') => shellProgram(place, 'silent-programs', `trap '' TERM\n${first}\nready\nexec sleep 60`);

/** Calls it. `over` waits until it has written its last. */
function note(bin: string) {
  let over = false;
  const call: (...args: Parameters<typeof noteProcessesReadable>) => unknown = noteProcessesReadable;
  const given = call(false, { home: place.home, bin, done: () => { over = true; } });
  return { given, over: () => until('the last write', () => over, 5000) };
}
async function noted(bin: string) {
  await note(bin).over();
  return readFile(file, 'utf8');
}

describe('the real command', () => {
  async function written(args: readonly string[]) {
    const service = await startFakeService(bridgeToken);
    close.push(() => service.close());
    const bridge = runBridge(place, service.url, ['--desktop-status', ...args]);
    close.push(() => bridge.close());
    await until('the line', async () => /讀得到|讀不到/.test(await readFile(file, 'utf8').catch(() => '')));
    return { text: await readFile(file, 'utf8'), pid: bridge.child.pid };
  }

  it('started by the App: it can read its own row and the one of the App', async () => {
    const { text, pid } = await written([]);
    expect(text).toMatch(line('讀得到', { pid }));
  }, 60_000);

  it('started by the App that is given to people: the line says so', async () => {
    const { text, pid } = await written(['--trusted-executables']);
    expect(text).toMatch(line('讀得到', { pid, kind: '打包版' }));
  }, 60_000);

  /** It ends by itself, two seconds after its first request. */
  async function refused(args: readonly string[]) {
    const server: Server = createServer((request, response) => {
      request.resume();
      setTimeout(() => {
        response.writeHead(401, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'x', retryable: false } }));
      }, 2000);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    close.push(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    const bridge = runBridge(place, 'http://127.0.0.1:' + String((server.address() as AddressInfo).port), args);
    close.push(() => bridge.close());
    expect((await bridge.ended).code).toBe(1);
  }

  it('not started by the App: it writes nothing', async () => {
    await refused([]);
    expect(await there(file)).toBe(false);
  }, 60_000);

  it('started by the App and refused soon after: the line is there', async () => {
    await refused(['--desktop-status']);
    expect(await there(file)).toBe(true);
  }, 60_000);
});

describe('what counts as read', () => {
  it('its own row and the one of the App', async () => {
    expect(await noted(await shows(own + app))).toMatch(line('讀得到'));
  });

  it.each([
    ['there is no row of its own', app],
    ['its own row has another parent', row(process.pid, process.ppid + 1, process.pid, user, started) + app],
    ['its own row has another user', row(process.pid, process.ppid, process.pid, Number(user) + 1, started) + app],
    ['its own row has no start time', row(process.pid, process.ppid, process.pid, user, '-') + app],
    ['its own row has no group', row(process.pid, process.ppid, '-', user, started) + app],
  ])('%s', async (_, text) => {
    expect(await noted(await shows(text))).toMatch(line('讀不到（沒有自己那一列，或對不上）'));
  });

  it.each([
    ['there is no row of the App', own],
    ['the row of the App has no group', own + row(process.ppid, 1, '-', user, started)],
  ])('%s', async (_, text) => {
    expect(await noted(await shows(text))).toMatch(line('讀不到（沒有 App 那一列，或對不上）'));
  });

  it('another row that it cannot read: that is not enough either', async () => {
    expect(await noted(await shows(own + app + 'what is this\n'))).toMatch(line('讀不到（有看不懂的列）'));
  });
});

describe('a ps that does not answer', () => {
  it('the line of an earlier start is gone before it is even asked', async () => {
    await mkdir(join(place.home, '.brain-ripple'));
    await writeFile(file, other);
    const copy = join(place.dir, 'copy');
    await noted(await silent(`cp '${file}' '${copy}'`));
    expect(await readFile(copy, 'utf8')).toMatch(line('還沒讀完'));
  });

  it('it is stopped, and the line says that it took too long', async () => {
    expect(await noted(await silent())).toMatch(line('讀不到（逾時）'));
    const [pid = 0] = await pidsOf(place);
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
  });

  it('nobody waits for it: the call gives nothing back, and is over while it still runs', async () => {
    const { given, over } = note(await silent());
    expect(given).toBeUndefined();
    await until('the fake ps', async () => (await pidsOf(place)).length > 0);
    expect((await pidsOf(place)).map(alive)).toEqual([true]);
    await over();
  });
});

describe('something goes wrong', () => {
  it('there is no ps: the line says that it failed', async () => {
    expect(await noted(join(place.bin, 'nothing-here'))).toMatch(line('讀不到（執行失敗）'));
  });

  it('it cannot write there: nothing is thrown, and ps is not even started', async () => {
    await writeFile(join(place.home, '.brain-ripple'), 'a file');
    const { over } = note(await shellProgram(place, 'shown-programs', 'ready'));
    await over();
    expect(await pidsOf(place)).toEqual([]);
  });
});

describe('only this one line is ever written', () => {
  it('nothing of what ps printed when it succeeds', async () => {
    const text = row(process.pid, process.ppid, process.pid, user, started, 'private words') + app;
    expect(await noted(await shows(text, "echo 'private words' >&2"))).toMatch(line('讀得到'));
  });

  it('nothing of what ps printed when it fails', async () => {
    expect(await noted(await shows('private words\n', "echo 'private words' >&2\nexit 1"))).toMatch(line('讀不到（執行失敗）'));
  });
});

describe('another Bridge started meanwhile', () => {
  /** A ps that answers once it may. */
  async function slow() {
    const go = join(place.dir, 'go');
    const bin = await shows(own + app).then(shown => shellProgram(place, 'slow-programs', `ready\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\nexec '${shown}'`));
    const { over } = note(bin);
    await until('the fake ps', async () => (await pidsOf(place)).length > 0);
    return async () => {
      await writeFile(go, '');
      await over();
    };
  }

  it('its line stays', async () => {
    const answer = await slow();
    await writeFile(file, other);
    await answer();
    expect(await readFile(file, 'utf8')).toBe(other);
  });

  it('a line that somebody deleted does not come back', async () => {
    const answer = await slow();
    await rm(file);
    await answer();
    expect(await there(file)).toBe(false);
  });
});
