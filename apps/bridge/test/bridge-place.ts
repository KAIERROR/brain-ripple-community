// A home, a temp folder and fake programs of one test. Two rules for a fake program: one that has to stay holds a timer
// (Node would end by itself without one) and ignores SIGTERM, and what it starts gets none of the Bridge's pipes, unless
// the pipe is what the test is about.
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export interface Place { dir: string; home: string; temp: string; bin: string; pids: string }

export async function newPlace(): Promise<Place> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-place-'));
  const place = { dir, home: join(dir, 'home'), temp: join(dir, 'tmp'), bin: join(dir, 'bin'), pids: join(dir, 'pids') };
  for (const folder of [place.home, place.temp, place.bin]) await mkdir(folder);
  await appendFile(place.pids, '');
  return place;
}

/** Of the fake programs and their children, in the order in which they were ready. */
export const pidsOf = async (place: Place) => (await readFile(place.pids, 'utf8')).split('\n').filter(Boolean).map(Number);

export function alive(pid: number) {
  try { return process.kill(pid, 0); } catch { return false; }
}

export async function removePlace(place: Place) {
  for (const pid of await pidsOf(place)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* it ended, as it should */ }
  }
  await rm(place.dir, { recursive: true, force: true, maxRetries: 5 });
}

export async function until(what: string, holds: () => boolean | Promise<boolean>, limitMs = 20_000) {
  const end = performance.now() + limitMs;
  while (!await holds()) {
    if (performance.now() > end) throw new Error('did not come: ' + what);
    await sleep(20);
  }
}

/**
 * A program for `bin`. It can call `ready()`, which writes its number down, `answer(text)`, which prints and ends, and
 * `childOf(stdio)`, which starts a child that ignores SIGTERM, stays, and writes its own number down.
 */
export async function program(place: Place, name: string, body: string) {
  const file = join(place.bin, name);
  const child = 'process.on("SIGTERM", () => undefined); setInterval(() => undefined, 1000);'
    + 'require("node:fs").appendFileSync(' + JSON.stringify(place.pids) + ', process.pid + "\\n");';
  await writeFile(file, `#!${process.execPath}
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const ready = () => { fs.appendFileSync(${JSON.stringify(place.pids)}, process.pid + '\\n'); };
const answer = text => { process.stdout.write(text + '\\n', () => process.exit(0)); };
const childOf = (stdio, more = {}) => spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio, ...more });
${body}
`);
  await chmod(file, 0o755);
  return file;
}

export const claudeAnswers = `if (args[0] === '--version') answer('2.1.400 (Claude Code)');
else if (args[0] === 'auth') answer('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}');
else `;
