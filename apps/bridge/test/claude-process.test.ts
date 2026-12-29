// Claude Code started by claude-process.ts: the real SDK, a fake program.
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claudeEngine } from '../src/claude.ts';
import { claudeQuery, keptStderrChars, type StartedClaude } from '../src/claude-process.ts';
import { classifyEngine, executeWithEngines, type LocalEngine } from '../src/engine.ts';
import { pairingMark } from '../src/folders.ts';
import { projectFolderName, scopePaths, sessionStore } from '../src/local-scope.ts';
import { slowCli } from './slow-cli.ts';
import { alive, claudeAnswers, newPlace, pidsOf, program, removePlace, until, type Place } from './bridge-place.ts';

let place: Place;
beforeEach(async () => { place = await newPlace(); });
afterEach(async () => { await removePlace(place); });

const env = () => ({ PATH: '/usr/bin:/bin', HOME: place.home });
// Shaped like a key and made up here.
const fakeKey = 'sk-' + 'fake0'.repeat(6);

/** Answers the SDK's first question, then every message, until stdin ends. */
const talks = (session: string) => `
const say = message => { process.stdout.write(JSON.stringify(message) + '\\n'); };
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const got = JSON.parse(line);
  if (got.type === 'control_request') {
    const applied = Object.fromEntries(['hooks', 'managed_settings', 'settings', 'disallowed_tools', 'mcp_servers', 'plugins'].map(name => [name + '_applied', true]));
    say({ type: 'control_response', response: { subtype: 'success', request_id: got.request_id, response: {
      commands: [], agents: [], output_style: 'default', available_output_styles: [], models: [], account: {}, hook_on_failure_supported: true, ...applied } } });
  }
  if (got.type !== 'user') return;
  const session_id = ${JSON.stringify(session)};
  say({ type: 'system', subtype: 'init', model: 'sonnet', session_id, mcp_servers: [], tools: [] });
  say({ type: 'assistant', session_id, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } });
  say({ type: 'result', subtype: 'success', is_error: false, result: '好', session_id, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
});`;

/** One question to the fake program: the types of the answers, and the error that the reader gets. */
async function ask(file: string, options: { bridgeToken?: string; env?: Record<string, string> } = {}) {
  const messages: string[] = [];
  try {
    for await (const message of claudeQuery(() => options.bridgeToken)({ prompt: '整理', options: {
      pathToClaudeCodeExecutable: file, cwd: place.home, env: options.env ?? env(), settingSources: [],
    } })) messages.push(message.type);
  } catch (problem) {
    return { messages, error: problem instanceof Error ? problem.message : String(problem) };
  }
  return { messages, error: '' };
}

/** A fake program that writes this to stderr and ends with code 1. */
const failsWith = (text: string) => program(place, 'claude', `process.stderr.write(${JSON.stringify(text)}, () => process.exit(1));`);

describe('what Claude Code wrote to stderr says why a run ended', () => {
  it('a key in it is masked', async () => {
    const { error } = await ask(await failsWith('bad key ' + fakeKey + ' given\n'));
    expect(error).toContain('Claude Code process exited with code 1. stderr: bad key');
    expect(error).toContain('已遮蔽');
    expect(error).not.toContain(fakeKey);
  }, 40_000);

  it('the token of the Bridge is masked although it looks like no key', async () => {
    const bridgeToken = 'plain-words-for-a-token';
    const { error } = await ask(await failsWith('it read ' + bridgeToken + ' somewhere\n'), { bridgeToken });
    expect(error).toContain('it read');
    expect(error).not.toContain(bridgeToken);
  }, 40_000);

  it('a key that lies across the cut of what is told leaves no half', async () => {
    // Without the masking first, the cut would go through the second half of the key.
    const tail = 'BACKHALF7Q2W9E4R5T6Y';
    const after = '\n' + 'y '.repeat(1010) + 'END-MARK\n';
    const { error } = await ask(await failsWith('start\n' + 'sk-' + 'a1'.repeat(10) + tail + after));
    expect(after.length + tail.length).toBeLessThan(2100);
    expect(after.length + tail.length).toBeGreaterThan(2048);
    expect(error).toContain('END-MARK');
    expect(error).not.toContain(tail.slice(-8));
  }, 40_000);

  it('a key that arrives in two parts leaves no half', async () => {
    const second = 'SECONDHALF4T8W2Q';
    const { error } = await ask(await program(place, 'claude', `
      process.stderr.write(${JSON.stringify('filler '.repeat(3000) + '\nkey ' + 'sk-' + 'b2'.repeat(12))}, () => {
        setTimeout(() => { process.stderr.write(${JSON.stringify(second + '\nEND-MARK\n')}, () => process.exit(1)); }, 500);
      });`));
    expect(error).toContain('END-MARK');
    expect(error).toContain('已遮蔽');
    expect(error).not.toContain('b2b2');
    expect(error).not.toContain(second);
  }, 40_000);

  // What is kept begins inside a key. The key after it is so long that masking makes the text short: without dropping the
  // first line, the rest of the cut key would be told.
  const rest = 'BACKHALF7Q2W9E4R5T6Y';
  const cutInside = (gap: string) => {
    const long = 'sk-' + '1'.repeat(keptStderrChars - rest.length - 14);
    const text = 'head' + gap + 'sk-x1x1x1x1x1' + rest + gap + long + gap + 'END-MARK\n';
    // Exactly the rest of the first key and all after it is kept.
    expect(text.slice(-keptStderrChars).startsWith(rest + gap)).toBe(true);
    return text;
  };

  it('a key that lies across the cut of what is kept: its line goes', async () => {
    const { error } = await ask(await failsWith(cutInside('\n')));
    expect(error).toContain('END-MARK');
    expect(error).toContain('已遮蔽');
    expect(error).not.toContain(rest);
  }, 40_000);

  it('a key that lies across the cut of what is kept, in a line without an end near: a fixed part goes', async () => {
    const { error } = await ask(await failsWith(cutInside(' ')));
    expect(error).toContain('END-MARK');
    expect(error).not.toContain(rest);
  }, 40_000);

  it('words like 429 far before the end do not turn a failure into a used-up quota', async () => {
    const { error } = await ask(await failsWith('429 quota\n' + 'nothing here '.repeat(230) + '\nlast words\n'));
    expect(error).toContain('last words');
    expect(classifyEngine(new Error(error))).toBe('other');
  }, 40_000);
});

describe('Claude Code as a program', () => {
  it('it gets the variables that the run gives it, and none of the Bridge', async () => {
    const names = join(place.dir, 'names');
    const file = await program(place, 'claude', `fs.writeFileSync(${JSON.stringify(names)}, Object.keys(process.env).join('\\n'));\nprocess.exit(1);`);
    process.env['ONLY_THE_BRIDGE_HAS_THIS'] = 'x';
    try {
      await ask(file, { env: { ...env(), GIVEN_TO_THE_RUN: 'x' } });
    } finally {
      delete process.env['ONLY_THE_BRIDGE_HAS_THIS'];
    }
    const seen = (await readFile(names, 'utf8')).split('\n');
    expect(seen).toContain('GIVEN_TO_THE_RUN');
    expect(seen).not.toContain('ONLY_THE_BRIDGE_HAS_THIS');
  }, 40_000);

  it('a lot of text on stderr does not block it: it still answers', async () => {
    const answers = await program(place, 'answers', talks('ses_1'));
    // A shell waits until its text is taken; Node would keep it in memory and go on.
    const file = join(place.bin, 'claude');
    await writeFile(file, '#!/bin/sh\n/usr/bin/head -c 1048576 /dev/zero | /usr/bin/tr "\\0" x >&2\nexec ' + JSON.stringify(answers) + ' "$@"\n');
    await chmod(file, 0o755);
    const result = await Promise.race([ask(file), new Promise<string>((resolve) => { setTimeout(() => { resolve('no answer'); }, 15_000); })]);
    expect(result).toEqual({ messages: ['system', 'assistant', 'result'], error: '' });
  }, 40_000);

  it('its number is told before it answers, and it counts as gone only when the system has ended it', async () => {
    // It reads nothing, answers nothing and does not end when it is asked to.
    const file = await program(place, 'claude', `process.on('SIGTERM', () => undefined);
      setInterval(() => undefined, 1000);
      ready();`);
    const heard: StartedClaude[] = [];
    const over = new AbortController();
    const run = (async () => {
      for await (const message of claudeQuery()({ prompt: 'x', options: {
        pathToClaudeCodeExecutable: file, cwd: place.home, env: env(), settingSources: [], abortController: over,
      } }, claude => { heard.push(claude); })) expect(message).toBeUndefined();
    })().catch(() => undefined);
    await until('the program', async () => (await pidsOf(place)).length === 1);
    expect(heard.map(claude => claude.pid)).toEqual(await pidsOf(place));
    const [claude] = heard as [StartedClaude];
    const told = { times: 0 };
    claude.onGone(() => { told.times += 1; });
    over.abort();
    await run;
    // The run is over, Claude Code is not.
    expect(alive(claude.pid)).toBe(true);
    expect(claude.gone()).toBe(false);
    expect(told.times).toBe(0);
    claude.kill('SIGKILL');
    await until('its end', () => claude.gone());
    expect(alive(claude.pid)).toBe(false);
    expect(told.times).toBe(1);
    claude.onGone(() => { told.times += 1; });
    expect(told.times).toBe(2);
  }, 40_000);
});

/** Leaves a child behind that holds only its stderr. */
const leavesChild = `childOf(['ignore', 'ignore', 'inherit']);`;
/** It did start, and its number is known, so it is ended after the test. */
const childThere = () => until('the child left behind', async () => (await pidsOf(place)).length > 0);

describe('a stored session that Claude Code no longer has', () => {
  type Task = Parameters<LocalEngine['run']>[0]['task'];
  const task: Task = {
    task_id: 'tsk_1', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
    prompt: '整理', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'],
  };

  /** The first start says that the session is gone, the second one answers. Gives which of them asked for that session. */
  async function startAgain(beforeEnd: string, limitMs: number) {
    const roots = { dataRoot: join(place.dir, 'data'), workRoot: join(place.dir, 'work'), projectsRoot: join(place.dir, 'projects') };
    const key = 'tnt_a:usr_m1';
    const paths = scopePaths({ key }, roots);
    await mkdir(paths.cwd, { recursive: true });
    const folder = join(roots.projectsRoot, projectFolderName(await realpath(paths.cwd)));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'ses_pruned.jsonl'), '{}');
    const store = sessionStore(paths.sessions);
    await store.set('msg_conv1', 'ses_pruned');
    const starts = join(place.dir, 'starts');
    const bin = await program(place, 'claude', claudeAnswers + `{
      const first = !fs.existsSync(${JSON.stringify(starts)});
      fs.appendFileSync(${JSON.stringify(starts)}, (args.join(' ').includes('ses_pruned') ? 'stored' : 'new') + '\\n');
      if (first) {
        ${beforeEnd}
        process.stderr.write('No conversation found with session ID: ses_pruned\\n', () => process.exit(1));
      } else {
        fs.writeFileSync(${JSON.stringify(join(folder, 'ses_fresh.jsonl'))}, '{}');
        ${talks('ses_fresh')}
      }
    }`);
    const engine = claudeEngine(bin, undefined, { ...slowCli, requiredVersion: [2, 1, 329], log: () => undefined,
      sandbox: () => Promise.resolve({ available: true, reason: '' }) });
    const run = executeWithEngines([engine], new Map(), { scopeOf: () => ({ key, conversationId: 'msg_conv1', agent: 'staff' }), pairing: pairingMark('fake_pairing_token'), roots })(task, {
      signal: AbortSignal.timeout(limitMs), emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(true),
    });
    const late = new Promise<string>((resolve) => { setTimeout(() => { resolve('no answer'); }, limitMs); });
    const result = await Promise.race([run.catch((problem: unknown) => String(problem)), late]);
    return { result, starts: (await readFile(starts, 'utf8')).trim().split('\n'), stored: await store.get('msg_conv1') };
  }

  it('it is forgotten and the task starts once more without it', async () => {
    const { result, starts, stored } = await startAgain('', 30_000);
    expect(result).toMatchObject({ status: 'succeeded' });
    expect(starts).toEqual(['stored', 'new']);
    expect(stored).toBe('ses_fresh');
  }, 40_000);

  it('a child of Claude Code that still holds its stderr does not keep that waiting', async () => {
    const { result, starts } = await startAgain(leavesChild, 15_000);
    await childThere();
    expect(result).toMatchObject({ status: 'succeeded' });
    expect(starts).toEqual(['stored', 'new']);
  }, 40_000);
});

it('a child of Claude Code that still holds its stderr does not keep the Bridge running', async () => {
  const claude = await program(place, 'claude', `const child = ${leavesChild}
    child.once('spawn', () => { process.stderr.write('gone\\n', () => process.exit(1)); });`);
  const script = join(place.dir, 'ask.mts');
  await writeFile(script, `import { claudeQuery } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', 'claude-process.ts')).href)};
try {
  for await (const message of claudeQuery()({ prompt: 'x', options: { pathToClaudeCodeExecutable: ${JSON.stringify(claude)}, cwd: ${JSON.stringify(place.home)}, settingSources: [] } })) console.log(message.type);
} catch (problem) { console.log(problem.message); }
`);
  const end = await new Promise<{ killed: boolean; stdout: string }>((resolve) => {
    const child = execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', script], { env: env(), timeout: 15_000, killSignal: 'SIGKILL' },
      (_problem, stdout) => { resolve({ killed: child.killed, stdout }); });
  });
  await childThere();
  expect(end.stdout).toContain('stderr: gone');
  expect(end.killed).toBe(false);
}, 40_000);
