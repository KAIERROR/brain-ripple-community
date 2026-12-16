#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

const lock = JSON.parse(await readFile(new URL('../models.lock.json', import.meta.url), 'utf8'));
const root = process.env.BRAIN_RIPPLE_MODELS_DIR || join(homedir(), '.cache', 'brain-ripple', 'models');
const wanted = process.argv.slice(2);
for (const id of wanted) if (!lock[id]) fail('unknown model ' + JSON.stringify(id) + '; known: ' + Object.keys(lock).join(', '));

function fail(message) {
  console.error('[fetch-models] ' + message);
  process.exit(1);
}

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
for (const [id, model] of Object.entries(lock)) {
  const problem = lockProblem(id, model);
  if (problem) fail('models.lock.json: unsafe ' + problem);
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

/** One file: up to 4 tries, 15 minutes each, no progress for 60 s aborts the try. */
async function download(url, path, file) {
  const part = path + '.part-' + String(process.pid) + '-' + randomBytes(4).toString('hex');
  for (let attempt = 1; attempt <= 4; attempt++) {
    const stalled = new AbortController();
    let timer = setTimeout(() => { stalled.abort(new Error('no data for 60 s')); }, 60_000);
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.any([stalled.signal, AbortSignal.timeout(15 * 60_000)]) });
      if (!response.ok || !response.body) throw new Error('HTTP ' + String(response.status));
      const body = Readable.fromWeb(response.body);
      body.on('data', () => { clearTimeout(timer); timer = setTimeout(() => { stalled.abort(new Error('no data for 60 s')); }, 60_000); });
      await pipeline(body, createWriteStream(part));
      clearTimeout(timer);
      if (!await matches(part, file)) throw new Error('size or sha256 differs from models.lock.json');
      await rename(part, path);
      return;
    } catch (error) {
      clearTimeout(timer);
      await rm(part, { force: true });
      const reason = error instanceof Error ? error.message : String(error);
      if (attempt === 4) fail('could not download ' + url + ' (' + reason + '). Check the network and run this again.');
      console.warn('[fetch-models] try ' + String(attempt) + ' failed (' + reason + '); retrying');
      await delay(2000 * attempt);
    }
  }
}

for (const [id, model] of Object.entries(lock)) {
  if (wanted.length > 0 && !wanted.includes(id)) continue;
  for (const [name, file] of Object.entries(model.files)) {
    const path = join(root, id, model.revision, name);
    if (await matches(path, file)) continue;
    await mkdir(dirname(path), { recursive: true });
    const url = 'https://huggingface.co/' + model.repo + '/resolve/' + model.revision + '/' + name;
    console.log('[fetch-models] ' + id + ': ' + name + ' (' + (file.bytes / 1048576).toFixed(1) + ' MiB)');
    await download(url, path, file);
  }
  console.log('[fetch-models] ' + id + ' ready in ' + join(root, id, model.revision));
}
