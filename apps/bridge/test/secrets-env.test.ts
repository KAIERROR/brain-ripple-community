import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { claudeEngine } from '../src/claude.ts';
import { codexEngine } from '../src/codex.ts';
import { engineEnv, vcsEnv, vcsEnvNames } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import { runGh } from '../src/github.ts';
import { ghRepoTools } from '../src/kb-qa.ts';
import { syncKnowledgeOnce, vaultDiff } from '../src/kb-sync.ts';
import { slowCli } from './slow-cli.ts';

const allowed = ['HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LOGNAME', 'PATH', 'TERM', 'TMPDIR', 'USER'];
const secrets = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY',
  'DATABASE_URL', 'BRIDGE_TOKEN', 'SSH_AUTH_SOCK'];
// macOS adds this one to every process it starts.
const fromTheSystem = ['__CF_USER_TEXT_ENCODING'];

let dir = '';
let seen = '';
interface Call { name: string; args: string[]; env: string[] }
const calls = async (): Promise<Call[]> => (await readFile(seen, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Call);

/** A stand-in for `claude`, `codex` and `gh`: records the names of its environment variables, then answers. */
async function fake(name: string) {
  const file = join(dir, 'bin', name);
  await writeFile(file, `#!${process.execPath}
const fs = require('fs'); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ name: ${JSON.stringify(name)}, args, env: Object.keys(process.env) }) + '\\n');
if (args[0] === '--version') console.log(${JSON.stringify(name)} === 'codex' ? 'codex-cli 0.200.0' : '2.1.400 (Claude Code)');
else if (args[0] === 'auth') console.log('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}');
else if (args[0] === 'login') console.log('Logged in using ChatGPT');
else if (args[0] === 'exec') {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
} else console.log('{}');
`);
  await chmod(file, 0o755);
  return file;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-secrets-env-'));
  await mkdir(join(dir, 'bin'));
  seen = join(dir, 'seen.jsonl');
});
beforeEach(async () => {
  await writeFile(seen, '');
  for (const key of secrets) vi.stubEnv(key, 'canary-' + key);
  // Every allowed name has a value, also on a Linux runner, which sets no TMPDIR.
  for (const key of allowed) if (key !== 'PATH' && key !== 'HOME') vi.stubEnv(key, process.env[key] ?? (key === 'TMPDIR' ? tmpdir() : 'C'));
  vi.stubEnv('PATH', join(dir, 'bin') + ':' + (process.env['PATH'] ?? ''));
});
afterAll(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

function expectAllowedOnly(env: string[], extra: string[] = []) {
  expect(env.filter((key) => !fromTheSystem.includes(key) && !extra.includes(key) && !allowed.includes(key))).toEqual([]);
}

const task = {
  task_id: 'tsk_1', agent: { name: '助理', system_prompt: '你是助理。', model: { engine: 'codex', model: '' } },
  prompt: '整理', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'],
} as Parameters<LocalEngine['run']>[0]['task'];
const tools = { signal: new AbortController().signal, emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(true) };

describe('the environment allowlist', () => {
  it('engineEnv() holds exactly the nine allowed variables, whatever else this process holds', () => {
    expect(Object.keys(engineEnv()).sort()).toEqual(allowed);
  });

  it('Codex: detection and a run get no other variable', async () => {
    const engine = codexEngine(await fake('codex'), slowCli);
    expect(await engine.detect()).not.toBeNull();
    await engine.run({ model: '', cwd: dir, task, tools });
    const made = await calls();
    expect(made.map((call) => call.args[0])).toEqual(['--version', 'login', 'exec']);
    for (const call of made) expectAllowedOnly(call.env);
  });

  it('Claude: detection gets no other variable, and a run is given none', async () => {
    let given: Record<string, string> = {};
    const run = (({ options }: { options: { env: Record<string, string> } }) => {
      given = options.env;
      return (async function* () {
        await Promise.resolve();
        yield { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as SDKMessage;
      })();
    }) as unknown as Parameters<typeof claudeEngine>[1];
    const engine = claudeEngine(await fake('claude'), run, { ...slowCli, log: () => undefined,
      sandbox: () => Promise.resolve({ available: false, reason: 'test' }) });
    expect(await engine.detect()).not.toBeNull();
    await engine.run({ model: '', cwd: dir, task, tools });
    for (const call of await calls()) expectAllowedOnly(call.env);
    expectAllowedOnly(Object.keys(given), ['CLAUDE_CODE_DISABLE_AUTO_MEMORY']);
  });

  it('gh for a GitHub link gets no other variable', async () => {
    await fake('gh');
    await runGh(['api', 'repos/o/r'], new AbortController().signal);
    const made = await calls();
    expect(made.map((call) => call.name)).toEqual(['gh']);
    expectAllowedOnly(made[0]?.env ?? []);
  });

  // T-3: what git, ssh and gh may get on top of the nine; the canaries of model keys, cloud credentials and the
  // service's secrets must not reach them.
  const vcsExtra = [...vcsEnvNames, 'GH_PROMPT_DISABLED', 'GIT_TERMINAL_PROMPT'];
  const neverToGit = secrets.filter((key) => !(vcsEnvNames as readonly string[]).includes(key));

  it('T-3: vcsEnv() is the nine, the version-control names that are set, and no prompts', () => {
    const env = vcsEnv();
    expect(Object.keys(env).filter((key) => !allowed.includes(key)).sort())
      .toEqual(['GH_PROMPT_DISABLED', 'GH_TOKEN', 'GITHUB_TOKEN', 'GIT_TERMINAL_PROMPT', 'SSH_AUTH_SOCK']);
    expect([env['GH_PROMPT_DISABLED'], env['GIT_TERMINAL_PROMPT']]).toEqual(['1', '0']);
    for (const key of neverToGit) expect(env[key], key).toBeUndefined();
  });

  it('T-3: git for a knowledge-base sync gets no model key, cloud credential or service secret', async () => {
    await fake('git');
    await vaultDiff(dir, 'main', null, new AbortController().signal).catch(() => undefined);
    const made = await calls();
    expect(made.map((call) => call.name)).toContain('git');
    for (const call of made) {
      expectAllowedOnly(call.env, vcsExtra);
      for (const key of neverToGit) expect(call.env, key).not.toContain(key);
    }
  });

  it('T-3: gh repo clone in a knowledge-base sync round gets no model key, cloud credential or service secret', async () => {
    await fake('gh');
    await fake('git');
    // The server hands out one job for a listed repository; every other call answers as the service would.
    const posted: string[] = [];
    vi.stubGlobal('fetch', vi.fn((url: URL) => {
      posted.push(url.pathname);
      const job = { run_id: 'kbr_t3', source_id: 'kbs_t3', repo: 'o/r', branch: 'main', base_commit: null };
      return Promise.resolve(url.pathname.endsWith('/claim')
        ? new Response(JSON.stringify({ job }), { status: 200 }) : new Response(null, { status: 204 }));
    }));
    try {
      await syncKnowledgeOnce('http://127.0.0.1:9', 'token', new AbortController().signal, undefined, new Set(['o/r']))
        .catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
    const made = await calls();
    const clone = made.find((call) => call.name === 'gh');
    expect(clone?.args.slice(0, 3)).toEqual(['repo', 'clone', 'https://github.com/o/r']);
    expect(posted[0]).toBe('/api/bridge/kb/claim');
    for (const call of made) {
      expectAllowedOnly(call.env, vcsExtra);
      for (const key of neverToGit) expect(call.env, call.name + ' ' + key).not.toContain(key);
    }
  });

  it('T-3: gh for the program-repo tools gets no model key, cloud credential or service secret', async () => {
    await fake('gh');
    await ghRepoTools().list('o/r').catch(() => undefined);
    const made = await calls();
    expect(made.map((call) => call.name)).toEqual(['gh']);
    expectAllowedOnly(made[0]?.env ?? [], vcsExtra);
    for (const key of neverToGit) expect(made[0]?.env, key).not.toContain(key);
  });

  it('the desktop app\'s two Rust lists are the same nine names', async () => {
    for (const file of ['engine.rs', 'bridge.rs']) {
      const source = await readFile(fileURLToPath(new URL('../../desktop/src-tauri/src/' + file, import.meta.url)), 'utf8');
      const list = /const ENGINE_ENV: &\[&str\] = &\[([^\]]*)\];/.exec(source)?.[1] ?? '';
      expect([...list.matchAll(/"([A-Z_]+)"/g)].map((match) => match[1]).sort(), file).toEqual(allowed);
    }
  });
});
