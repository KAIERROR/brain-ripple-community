#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// 429 (too many requests) and 503 (unavailable): the server asks to come back later.
const busyAnswers = new Set([429, 503]);
const redirects = new Set([301, 302, 303, 307, 308]);
// Hugging Face counts requests over windows of 5 minutes (https://huggingface.co/docs/hub/rate-limits), so one wait may
// last a whole window. All busy waits of one run together stay under the 25 minutes of the shortest CI job that runs this.
const longestWait = 5 * 60_000;
const mostWaiting = 6 * 60_000;
// Without a Retry-After: 20, 40, 80 and 160 s, together one window.
const firstWait = 20_000;
const mostRedirects = 5;

function lockProblem(id, model) {
  const plain = /^[A-Za-z0-9._-]+$/;
  if (!plain.test(id) || id === '.' || id === '..') return 'model id ' + JSON.stringify(id);
  if (!/^[0-9a-f]{40}$/.test(model.revision)) return 'revision of ' + id + ' is not a 40-character commit sha';
  const repo = model.repo.split('/');
  if (repo.length !== 2 || repo.some((part) => !plain.test(part) || part === '.' || part === '..')) return 'repo of ' + id;
  for (const name of Object.keys(model.files)) {
    const parts = name.split('/');
    if (!/^[A-Za-z0-9._/-]+$/.test(name) || parts.some((part) => part === '' || part === '.' || part === '..')) {
      return 'file name ' + JSON.stringify(name) + ' of ' + id;
    }
  }
  return undefined;
}

/** The wait a Retry-After header asks for, in ms: a number of seconds or an HTTP date. Undefined when it is neither. */
function retryAfter(header) {
  const value = header?.trim() ?? '';
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function sha256(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function matches(path, file) {
  try {
    return (await stat(path)).size === file.bytes && await sha256(path) === file.sha256;
  } catch {
    return false;
  }
}

/**
 * One file. While the server is busy it is asked again after the wait it names, or a growing one, within the limits above;
 * `waiting.total` counts these waits over all files. Any other failure gets up to 4 tries. 15 minutes for each request, no
 * data for `quiet` ms aborts it. Messages name the server asked last, never its whole address: the one a download is sent on
 * to can hold a signature.
 */
async function download({ url, title, path, file }, waiting, { get, wait, quiet }) {
  const part = path + '.part-' + String(process.pid) + '-' + randomBytes(4).toString('hex');
  let failures = 0;
  let busy = 0;
  for (;;) {
    const stalled = new AbortController();
    let address = url;
    let received;
    const stop = () => {
      const progress = received === undefined ? 'no answer' : String(received) + ' bytes after the answer';
      stalled.abort(new Error('no data for ' + String(quiet / 1000) + ' s, ' + progress));
    };
    let timer = setTimeout(stop, quiet);
    let pause;
    try {
      const signal = AbortSignal.any([stalled.signal, AbortSignal.timeout(15 * 60_000)]);
      let response = await get(address, { redirect: 'manual', signal });
      for (let sent = 0; sent < mostRedirects && redirects.has(response.status) && response.headers.has('location'); sent += 1) {
        response.body?.cancel().catch(() => undefined);
        const next = new URL(response.headers.get('location'), address);
        // The message of fetch for an address with a user name or password holds the whole address.
        if (!/^https?:$/.test(next.protocol) || next.username || next.password) throw new Error('sent on to an address it does not ask');
        address = next.href;
        response = await get(address, { redirect: 'manual', signal });
      }
      if (busyAnswers.has(response.status)) {
        busy += 1;
        // Never sooner than after another failure, also for a Retry-After of 0 or a date that has passed.
        pause = Math.max(retryAfter(response.headers.get('retry-after')) ?? firstWait * 2 ** (busy - 1), 2000 * busy);
        response.body?.cancel().catch(() => undefined);
      }
      if (!response.ok || !response.body) throw new Error('HTTP ' + String(response.status));
      received = 0;
      const body = Readable.fromWeb(response.body);
      body.on('data', (chunk) => { received += chunk.length; clearTimeout(timer); timer = setTimeout(stop, quiet); });
      await pipeline(body, createWriteStream(part));
      clearTimeout(timer);
      if (!await matches(part, file)) throw new Error('size or sha256 differs from models.lock.json');
      await rename(part, path);
      return;
    } catch (error) {
      clearTimeout(timer);
      await rm(part, { force: true });
      const reason = error instanceof Error ? error.message : String(error);
      const server = new URL(address).hostname;
      if (pause !== undefined) {
        const seconds = String(Math.ceil(pause / 1000));
        if (pause > longestWait || waiting.total + pause > mostWaiting) {
          throw new Error('could not download ' + title + ' from ' + server + ' (' + reason + '; the next wait would be ' + seconds + ' s, after '
            + String(Math.ceil(waiting.total / 1000)) + ' s of waiting). Run this again later.', { cause: error });
        }
        waiting.total += pause;
        console.warn('[fetch-models] the server is busy (' + reason + '); asking again in ' + seconds + ' s');
      } else {
        failures += 1;
        if (failures === 4) throw new Error('could not download ' + title + ' from ' + server + ' (' + reason + '). Check the network and run this again.', { cause: error });
        console.warn('[fetch-models] try ' + String(failures) + ' at ' + server + ' failed (' + reason + '); retrying');
        pause = 2000 * failures;
      }
      await wait(pause);
    }
  }
}

/**
 * Puts the files of the models `wanted` names, or of all, into `root`. A file that is there and matches the lock stays.
 * Throws when a model is unknown, the lock is unsafe or a file cannot be had.
 */
export async function fetchModels(lock, wanted, root, { get = fetch, wait = delay, quiet = 60_000 } = {}) {
  for (const id of wanted) if (!lock[id]) throw new Error('unknown model ' + JSON.stringify(id) + '; known: ' + Object.keys(lock).join(', '));
  for (const [id, model] of Object.entries(lock)) {
    const problem = lockProblem(id, model);
    if (problem) throw new Error('models.lock.json: unsafe ' + problem);
  }
  const waiting = { total: 0 };
  for (const [id, model] of Object.entries(lock)) {
    if (wanted.length > 0 && !wanted.includes(id)) continue;
    for (const [name, file] of Object.entries(model.files)) {
      const path = join(root, id, model.revision, name);
      if (await matches(path, file)) continue;
      await mkdir(dirname(path), { recursive: true });
      const url = 'https://huggingface.co/' + model.repo + '/resolve/' + model.revision + '/' + name;
      console.log('[fetch-models] ' + id + ': ' + name + ' (' + (file.bytes / 1048576).toFixed(1) + ' MiB)');
      await download({ url, title: name + ' of ' + id, path, file }, waiting, { get, wait, quiet });
    }
    console.log('[fetch-models] ' + id + ' ready in ' + join(root, id, model.revision));
  }
}

// realpath: node gives the module's real path, the command line may name it through a link.
if (await realpath(process.argv[1] ?? '').catch(() => '') === fileURLToPath(import.meta.url)) {
  const lock = JSON.parse(await readFile(new URL('../models.lock.json', import.meta.url), 'utf8'));
  const root = process.env.BRAIN_RIPPLE_MODELS_DIR || join(homedir(), '.cache', 'brain-ripple', 'models');
  try {
    await fetchModels(lock, process.argv.slice(2), root);
  } catch (error) {
    console.error('[fetch-models] ' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}
