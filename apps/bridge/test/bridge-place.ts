// A home, a temp folder and fake programs of one test. Two rules for a fake program: one that has to stay holds a timer
// (Node would end by itself without one) and ignores SIGTERM, and what it starts gets none of the Bridge's pipes, unless
// the pipe is what the test is about.
import { spawn } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export interface Place { dir: string; home: string; temp: string; bin: string; pids: string }

export async function newPlace(): Promise<Place> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-place-')));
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

/** One for the shell, for programs that get no longer than ps does. `ready` writes its number down. */
export async function shellProgram(place: Place, name: string, body: string) {
  const file = join(place.bin, name);
  await writeFile(file, `#!/bin/sh\nready() { echo $$ >> '${place.pids}'; }\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

export const claudeAnswers = `if (args[0] === '--version') answer('2.1.400 (Claude Code)');
else if (args[0] === 'auth') answer('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}');
else `;

export interface FakeClaude {
  /** Runs once, at the start. */
  start?: string;
  /** Runs for every message. It has `task` (see below), `text`, `tool(name, input)`: 'allow', 'deny' or 'error', and `result(text)`. */
  turn?: string;
  /** Runs when its input ends. */
  end?: string;
}

/**
 * The body of a fake Claude Code that talks to the real SDK. A prompt with `work-<name>` makes `task` that name, and its
 * number is then found with claudeOf. With an empty turn it never answers.
 */
export const claudeThat = (place: Place, { start = '', turn = "result('好');", end = 'process.exit(0);' }: FakeClaude) => claudeAnswers + `{
  const session_id = 'ses_' + process.pid;
  const say = message => { process.stdout.write(JSON.stringify(message) + '\\n'); };
  const asked = new Map();
  const tool = (name, input) => new Promise(done => {
    const request_id = 'ask_' + (asked.size + 1);
    asked.set(request_id, done);
    say({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: name, input, tool_use_id: 'use_' + request_id } });
  });
  const result = text => {
    say({ type: 'assistant', session_id, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
    say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  };
  let task = '';
  ready();
  ${start}
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.on('line', line => {
    const got = JSON.parse(line);
    if (got.type === 'control_response') asked.get(got.response.request_id)?.(got.response.response?.behavior ?? 'error');
    if (got.type === 'control_request') {
      const applied = Object.fromEntries(['hooks', 'managed_settings', 'settings', 'disallowed_tools', 'mcp_servers', 'plugins'].map(name => [name + '_applied', true]));
      say({ type: 'control_response', response: { subtype: 'success', request_id: got.request_id, response: {
        commands: [], agents: [], output_style: 'default', available_output_styles: [], models: [], account: {}, hook_on_failure_supported: true, ...applied } } });
    }
    if (got.type !== 'user') return;
    const { content } = got.message;
    const text = typeof content === 'string' ? content : content.map(block => block.text ?? '').join('');
    const named = /work-(\\w+)/.exec(text)?.[1];
    if (named) {
      task = named;
      fs.writeFileSync(${JSON.stringify(join(place.dir, 'claude-'))} + task, String(process.pid));
    }
    say({ type: 'system', subtype: 'init', model: 'sonnet', session_id, mcp_servers: [], tools: [] });
    void (async () => { ${turn} })();
  });
  lines.on('close', () => { ${end} });
}`;

/** The number of the fake Claude Code that got `work-<name>`, once it did. */
export async function claudeOf(place: Place, name: string) {
  const file = join(place.dir, 'claude-' + name);
  await until('Claude Code of ' + name, async () => await readFile(file, 'utf8').then(text => text !== '', () => false));
  return Number(await readFile(file, 'utf8'));
}

export const bridgeToken = 't'.repeat(40);
export type Reply = { id: string; ok: true; output: unknown } | { id: string; ok: false; error: string };

/**
 * The real command, talked to over stdin as the App does, with the fake programs first. In a group of its own: a signal to
 * the whole group by mistake must end this Bridge and not the tests.
 */
export function runBridge(place: Place, origin: string, args: readonly string[] = []) {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'cli.ts'),
    '--api', origin, '--web', origin, '--token-stdin', '--detect-timeout-ms', '30000', ...args],
  { detached: true, env: { PATH: place.bin + ':/usr/bin:/bin', HOME: place.home, TMPDIR: place.temp }, stdio: ['pipe', 'pipe', 'pipe'] });
  const said = { out: '', all: '' };
  const waiting = new Map<string, (reply: Reply) => void>();
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    said.all += chunk;
    said.out += chunk;
    for (let end = said.out.indexOf('\n'); end >= 0; end = said.out.indexOf('\n')) {
      const line = said.out.slice(0, end);
      said.out = said.out.slice(end + 1);
      if (!line.startsWith('BRIDGE_REPLY ')) continue;
      const reply = JSON.parse(line.slice('BRIDGE_REPLY '.length)) as Reply;
      waiting.get(reply.id)?.(reply);
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { said.all += chunk; });
  child.stdin.on('error', () => undefined);
  child.stdin.write(bridgeToken + '\n\n\n');
  const ended = new Promise<{ code: number | null; log: string }>((resolve) => {
    // What it wrote last may still be on its way.
    child.once('exit', (code) => { setTimeout(() => { resolve({ code, log: said.all }); }, 200); });
  });
  let count = 0;
  /** One command of the App. Rejects when the Bridge ends without an answer. */
  const ask = (command: string, input: unknown = {}): Promise<Reply> => {
    const id = 'r-' + String(count += 1);
    const reply = new Promise<Reply>((resolve) => { waiting.set(id, resolve); });
    child.stdin.write(JSON.stringify({ id, command, input }) + '\n');
    return Promise.race([reply, ended.then(({ log }): Reply => { throw new Error('the Bridge ended: ' + log.slice(-2000)); })]);
  };
  return {
    child, ended, ask,
    /** Like ask, for a command that has to succeed. */
    done: async (command: string, input: unknown = {}) => {
      const reply = await ask(command, input);
      if (!reply.ok) throw new Error(command + ': ' + reply.error);
      return reply.output;
    },
    close: async () => {
      try { process.kill(-(child.pid ?? 0), 'SIGKILL'); } catch { /* it ended already */ }
      await ended;
    },
  };
}
