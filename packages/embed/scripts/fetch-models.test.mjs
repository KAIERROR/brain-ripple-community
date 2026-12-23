import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { fetchModels } from './fetch-models.mjs';

const revision = '0123456789abcdef0123456789abcdef01234567';
const content = 'the model file';
const locked = { bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
const lockOf = (...names) => ({ tiny: { repo: 'Example/tiny', revision, files: Object.fromEntries(names.map((name) => [name, locked])) } });
const urlOf = (name) => `https://huggingface.co/Example/tiny/resolve/${revision}/${name}`;

const busy = (retryAfter, status = 429) => () => new Response('busy', { status, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } });
const sends = (text) => () => new Response(text);
const sendsOn = (location) => () => new Response(null, { status: 302, headers: { location } });

/** Stands in for the server and the clock: gives the answers in order, the last one again and again, and never waits. */
function standIn(...answers) {
  const asked = [];
  const waits = [];
  return {
    asked, waits,
    get: (url) => { asked.push(url); return Promise.resolve(answers[Math.min(asked.length, answers.length) - 1]()); },
    wait: (ms) => { waits.push(ms); return Promise.resolve(); },
  };
}

const servers = [];
/**
 * A server on this machine in place of huggingface.co. It sends every request on to itself under the name localhost, with a
 * signature in the address; `answers` reply there in order, the last one again and again.
 */
async function localServer(...answers) {
  let asked = 0;
  const server = createServer((request, response) => {
    if (!request.url.startsWith('/held')) {
      response.writeHead(302, { location: `http://localhost:${server.address().port}/held?signature=secret` }).end();
      return;
    }
    asked += 1;
    answers[Math.min(asked, answers.length) - 1](response);
  });
  server.listen(0);
  await once(server, 'listening');
  servers.push(server);
  const from = (url) => (url.startsWith('https://huggingface.co/') ? `http://127.0.0.1:${server.address().port}/` : url);
  return { get: (url, options) => fetch(from(url), options), wait: () => Promise.resolve(), quiet: 1000 };
}

let root;
const inRoot = (...names) => join(root, 'tiny', revision, ...names);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fetch-models-test-'));
  vi.spyOn(console, 'log').mockReturnValue(undefined);
  vi.spyOn(console, 'warn').mockReturnValue(undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  await rm(root, { recursive: true, force: true });
});

test('a busy server is asked again after the seconds it names', async () => {
  const server = standIn(busy('45'), sends(content));
  await fetchModels(lockOf('config.json'), ['tiny'], root, server);
  expect(server.waits).toEqual([45_000]);
  expect(server.asked).toEqual([urlOf('config.json'), urlOf('config.json')]);
  expect(await readFile(inRoot('config.json'), 'utf8')).toBe(content);
});

test('a busy server is asked again at the date it names', async () => {
  vi.setSystemTime(new Date('2026-01-05T10:00:00Z'));
  const server = standIn(busy('Mon, 05 Jan 2026 10:01:30 GMT'), sends(content));
  await fetchModels(lockOf('config.json'), [], root, server);
  expect(server.waits).toEqual([90_000]);
});

test('an answer of 503 waits like one of 429', async () => {
  const server = standIn(busy('45', 503), sends(content));
  await fetchModels(lockOf('config.json'), [], root, server);
  expect(server.waits).toEqual([45_000]);
});

test('without a wait it can read, the waits grow over a window of 5 minutes', async () => {
  const server = standIn(busy(), busy('soon'), busy('-5'), busy('1.5'), sends(content));
  await fetchModels(lockOf('config.json'), [], root, server);
  expect(server.waits).toEqual([20_000, 40_000, 80_000, 160_000]);
  expect(await readFile(inRoot('config.json'), 'utf8')).toBe(content);
});

test('a named wait of 0 or a date that has passed still waits, a little longer each time', async () => {
  const server = standIn(busy('0'), busy('Mon, 05 Jan 2015 10:00:00 GMT'), busy('0'), sends(content));
  await fetchModels(lockOf('config.json'), [], root, server);
  expect(server.waits).toEqual([2000, 4000, 6000]);
});

test('a single wait of more than 5 minutes fails at once', async () => {
  const longest = standIn(busy('300'), sends(content));
  await fetchModels(lockOf('config.json'), [], root, longest);
  expect(longest.waits).toEqual([300_000]);

  const longer = standIn(busy('301'), sends(content));
  await expect(fetchModels(lockOf('tokenizer.json'), [], root, longer)).rejects.toThrow(/HTTP 429; the next wait would be 301 s, after 0 s/);
  expect(longer.waits).toEqual([]);
  expect(longer.asked).toHaveLength(1);
});

test('the waits of all files together stop at 6 minutes', async () => {
  const server = standIn(busy('200'), sends(content), busy('160'), busy('2'), sends(content));
  await expect(fetchModels(lockOf('config.json', 'tokenizer.json'), [], root, server)).rejects.toThrow(/the next wait would be 4 s, after 360 s/);
  expect(server.waits).toEqual([200_000, 160_000]);
  expect(await readdir(inRoot())).toEqual(['config.json']);
});

test('a file whose sha256 differs is tried 4 times and never kept', async () => {
  const server = standIn(sends('another file!!'));
  await expect(fetchModels(lockOf('config.json'), [], root, server)).rejects.toThrow(/size or sha256 differs from models\.lock\.json/);
  expect(server.waits).toEqual([2000, 4000, 6000]);
  expect(server.asked).toHaveLength(4);
  expect(await readdir(inRoot())).toEqual([]);
});

test('another failure keeps its 4 tries, also after a busy answer', async () => {
  const server = standIn(busy('30'), () => new Response('', { status: 500 }));
  await expect(fetchModels(lockOf('config.json'), [], root, server)).rejects.toThrow(/\(HTTP 500\)\. Check the network/);
  expect(server.waits).toEqual([30_000, 2000, 4000, 6000]);
});

test('a download that stops says which server and how many bytes came, not the address', async () => {
  const server = await localServer(
    () => undefined,
    (response) => { response.writeHead(200).flushHeaders(); },
    (response) => { response.writeHead(200).write(content.slice(0, 5)); },
    (response) => { response.end(content); },
  );
  await fetchModels(lockOf('config.json'), [], root, server);
  expect(console.warn.mock.calls.map(([line]) => line)).toEqual([
    '[fetch-models] try 1 at localhost failed (no data for 1 s, no answer); retrying',
    '[fetch-models] try 2 at localhost failed (no data for 1 s, 0 bytes after the answer); retrying',
    '[fetch-models] try 3 at localhost failed (no data for 1 s, 5 bytes after the answer); retrying',
  ]);
  expect(await readFile(inRoot('config.json'), 'utf8')).toBe(content);
}, 20_000);

test('the last error names the file and the server, not the address', async () => {
  const held = 'https://files.example.test/held?signature=secret';
  const failed = () => new Response('', { status: 500 });
  const server = standIn(...Array.from({ length: 4 }, () => [sendsOn(held), failed]).flat());
  await expect(fetchModels(lockOf('config.json'), [], root, server)).rejects
    .toThrow(/^could not download config\.json of tiny from files\.example\.test \(HTTP 500\)\. Check the network and run this again\.$/);
  expect(server.asked.slice(0, 2)).toEqual([urlOf('config.json'), held]);
  expect(console.warn.mock.calls.join('\n')).not.toMatch(/secret|\/held/);
});

test('a download is sent on at most 5 times, also to an address on the same server', async () => {
  const server = standIn(sendsOn('/next'));
  await expect(fetchModels(lockOf('config.json'), [], root, server)).rejects.toThrow(/\(HTTP 302\)/);
  expect(server.asked.slice(0, 7)).toEqual([urlOf('config.json'), ...Array(5).fill('https://huggingface.co/next'), urlOf('config.json')]);
  expect(server.asked).toHaveLength(24);
});

test('a download is not sent on to an address with a user name or password, or without a server', async () => {
  for (const location of ['https://name@files.example.test/held', 'https://:secret@files.example.test/held', 'data:text/plain,secret']) {
    const server = standIn(sendsOn(location), sends(content));
    server.wait = () => Promise.reject(new Error('stopped after the first try'));
    await expect(fetchModels(lockOf('config.json'), [], root, server)).rejects.toThrow('stopped after the first try');
    expect(server.asked).toEqual([urlOf('config.json')]);
    expect(console.warn).toHaveBeenLastCalledWith('[fetch-models] try 1 at huggingface.co failed (sent on to an address it does not ask); retrying');
  }
});

test('the command ends with exit code 1 when the server asks for too long a wait', { timeout: 20_000 }, () => {
  // Replaces fetch before the script starts, so nothing goes over the network. A script that does wait is stopped after 10 s.
  const noNetwork = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async () => new Response('', { status: 429, headers: { 'retry-after': '3600' } });");
  const script = fileURLToPath(new URL('fetch-models.mjs', import.meta.url));
  const { status, stderr } = spawnSync(process.execPath, ['--import', noNetwork, script, 'multilingual-e5-small'],
    { encoding: 'utf8', timeout: 10_000, env: { ...process.env, BRAIN_RIPPLE_MODELS_DIR: root } });
  expect(stderr).toMatch(/^\[fetch-models\] could not download config\.json of multilingual-e5-small from huggingface\.co \(HTTP 429; the next wait would be 3600 s/m);
  expect(status).toBe(1);
});
