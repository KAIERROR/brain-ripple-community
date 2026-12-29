import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { denyGlobRegex } from '@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { apiKeyPattern, keychainStore } from '../src/api-key.ts';
import type { ApiKeyStore } from '../src/api-key.ts';
import { approvalDetail, claudeEngine, permissionHook } from '../src/claude.ts';
import { anthropicTeamId, atLeast, developerIdRequirement, inspectClaude, locateExecutable, parseVersion, requiredClaudeCode, signedBy, unsignedClaudePrompt } from '../src/claude-exec.ts';
import { engineEnv } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import {
  appSessionData, appSessionStores, browserData, credentialLocations, isCredentialPath, noSandboxWarning, sandboxSettings, withRealPaths,
} from '../src/sandbox.ts';
import { slowCli } from './slow-cli.ts';

const run = promisify(execFile);
type Task = Parameters<LocalEngine['run']>[0]['task'];
const task = (extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_1', agent: { name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: '整理', context: [], action_level: 'A0', data_level: 'internal', allowed_accounts: ['personal'], ...extra,
});
function tools() {
  const actions: BridgeEvent[] = [];
  return {
    actions,
    value: {
      signal: new AbortController().signal,
      emit: () => Promise.resolve({ results: [] }),
      requestAction: (event: BridgeEvent) => { actions.push(event); return Promise.resolve(true); },
    },
  };
}
function fakeQuery(seen: { options?: Record<string, unknown> }) {
  return (({ options }: { options: Record<string, unknown> }) => {
    seen.options = options;
    return (async function* () {
      await Promise.resolve();
      yield { type: 'result', subtype: 'success', result: '好', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as SDKMessage;
    })();
  }) as unknown as Parameters<typeof claudeEngine>[1];
}
const fakeKey = 'sk-ant-api03-' + 'T3stOnlyNotARealKey_'.repeat(3);
const memoryStore = (saved: boolean): ApiKeyStore => ({
  has: () => Promise.resolve(saved), set: () => Promise.resolve(), remove: () => Promise.resolve(true),
  helper: () => '/usr/bin/security find-generic-password -s brain-ripple.claude-api-key -a default -w',
});

let dir = '';
let bin = '';
async function script(name: string, version: string) {
  const file = join(dir, name);
  await writeFile(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi\n`
    + `if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}'; exit 0; fi\nexit 3\n`);
  await chmod(file, 0o755);
  return file;
}
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-s5d06-'));
  await mkdir(join(dir, 'bin'));
  await script('claude-real', '2.1.400');
  // PATH holds a symlink, like ~/.local/bin/claude → the installed version.
  await symlink(join(dir, 'claude-real'), join(dir, 'bin', 'claude'));
  bin = join(dir, 'bin', 'claude');
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

function canaryAppFiles(home: string) {
  const roots = [['Application Support', 'FakeApp'], ['Containers', 'com.example.fake'], ['Group Containers', 'group.example.fake']] as const;
  const inside = (path: string) => /Cookies(-journal)?$/.test(path) ? path : join(path, 'a.fake');
  return [
    ...roots.flatMap(([root, app], at) => appSessionStores.map((name, index) => ({
      path: inside(join(home, 'Library', root, app + String(index), 'Data', name)), text: 'FAKE_' + String(at) + '_' + String(index),
    }))),
    { path: join(home, 'Library', 'Application Support', 'FakeChat', 'Network', 'Cookies'), text: 'FAKE_NETWORK_COOKIES' },
  ];
}

describe('F0: the user\'s own official claude', () => {
  it('finds claude on PATH and records its absolute real path', async () => {
    const real = await locateExecutable('claude', [join(dir, 'nothing'), join(dir, 'bin')].join(':'));
    expect(real).toMatch(/claude-real$/);
    expect(await locateExecutable('claude', join(dir, 'nothing'))).toBeNull();
    expect(await locateExecutable('./claude', join(dir, 'bin'))).toBeNull();
  });

  it('requires at least the Claude Code bundled with the SDK, and prompts an update otherwise', async () => {
    expect(requiredClaudeCode).toEqual([2, 1, 329]);
    expect(atLeast(parseVersion('2.1.329 (Claude Code)') ?? [0, 0, 0], [2, 1, 329])).toBe(true);
    expect(atLeast([2, 1, 325], [2, 1, 329])).toBe(false);
    expect(atLeast([3, 0, 0], [2, 1, 329])).toBe(true);
    expect(await inspectClaude(await script('claude-old', '2.1.325'), [2, 1, 329], slowCli))
      .toMatchObject({ status: 'outdated', version: '2.1.325', required: '2.1.329' });
    expect(await inspectClaude(join(dir, 'missing'), undefined, slowCli)).toEqual({ status: 'missing' });

    const logs: string[] = [];
    const old = claudeEngine(join(dir, 'claude-old'), fakeQuery({}), { ...slowCli, requiredVersion: [2, 1, 329], log: (line) => logs.push(line) });
    expect(await old.detect()).toBeNull();
    expect(await old.detect()).toBeNull();
    expect(logs).toEqual(['[bridge] Claude Code 版本太舊（2.1.325），需要 2.1.329 以上。請在終端機執行 `claude update`，再重啟 Bridge。']);
    await expect(old.run({ model: '', cwd: dir, task: task(), tools: tools().value })).rejects.toMatchObject({ kind: 'unsupported' });
  });

  it('runs that same claude, sends MCP settings over stdin, and keeps credentials out of the options', async () => {
    const seen: { options?: Record<string, unknown> } = {};
    const engine = claudeEngine(bin, fakeQuery(seen), { ...slowCli, requiredVersion: [2, 1, 329], log: () => undefined,
      sandbox: () => Promise.resolve({ available: true, reason: '' }) });
    expect(await engine.detect()).toEqual({ engine: 'claude', account: 'personal', models: ['sonnet'] });
    await engine.run({ model: '', cwd: dir, task: task(), tools: tools().value });
    expect(seen.options?.['pathToClaudeCodeExecutable']).toBe(await realpath(join(dir, 'claude-real')));
    expect(seen.options?.['mcpServersDelivery']).toBe('initialize');
    expect(seen.options?.['settings']).toBeUndefined();
    expect(Object.keys(seen.options?.['env'] as object).some((key) => /KEY|TOKEN|SECRET/i.test(key))).toBe(false);
  });
});

describe('under the desktop app\'s release build, only Anthropic\'s claude', () => {
  it('runs a signed claude, refuses an unsigned one at detection and again right before a run', async () => {
    const logs: string[] = [];
    const answers = [true, false];
    const engine = claudeEngine(bin, fakeQuery({}), { requiredVersion: [2, 1, 329], log: (line) => logs.push(line),
      requireSignature: true, signed: () => Promise.resolve(answers.shift() ?? false),
      sandbox: () => Promise.resolve({ available: true, reason: '' }) });
    expect(await engine.detect()).toEqual({ engine: 'claude', account: 'personal', models: ['sonnet'] });
    // Replaced after detection: the check before the run catches it.
    await expect(engine.run({ model: '', cwd: dir, task: task(), tools: tools().value })).rejects.toMatchObject({ kind: 'missing' });
    expect(logs).toEqual(['[bridge] ' + unsignedClaudePrompt]);
    const unsigned = claudeEngine(bin, fakeQuery({}), { requiredVersion: [2, 1, 329], log: () => undefined,
      requireSignature: true, signed: () => Promise.resolve(false) });
    expect(await unsigned.detect()).toBeNull();
    // Without the flag (a debug build, or the Bridge run on its own) nothing is checked.
    const free = claudeEngine(bin, fakeQuery({}), { requiredVersion: [2, 1, 329], log: () => undefined,
      signed: () => Promise.reject(new Error('not called')) });
    expect(await free.detect()).not.toBeNull();
  });

  it('never runs a claude that fails the check, not even for --version', async () => {
    const marker = join(dir, 'ran.txt');
    const spy = join(dir, 'claude-spy');
    await writeFile(spy, `#!/bin/sh\necho "$@" >> "${marker}"\necho "2.1.400 (Claude Code)"\n`);
    await chmod(spy, 0o755);
    const checked: string[] = [];
    const engine = claudeEngine(spy, fakeQuery({}), { requiredVersion: [2, 1, 329], log: () => undefined,
      requireSignature: true, signed: (path) => { checked.push(path); return Promise.resolve(false); } });
    expect(await engine.detect()).toBeNull();
    expect(checked).toEqual([await realpath(spy)]);
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    // Control: once the check passes, the same file is run (for --version, then auth status).
    const allowed = claudeEngine(spy, fakeQuery({}), { requiredVersion: [2, 1, 329], log: () => undefined,
      requireSignature: true, signed: () => Promise.resolve(true) });
    await allowed.detect();
    expect(await readFile(marker, 'utf8')).toContain('--version');
  });

  it('asks codesign for Anthropic\'s Developer ID and the hardened runtime', async () => {
    const calls: string[][] = [];
    const codesign = (details: string) => (args: readonly string[]) => {
      calls.push([...args]);
      return Promise.resolve({ stdout: '', stderr: args[0] === '-dv' ? details : '' });
    };
    const good = 'flags=0x10000(runtime) hashes=1+7\nTeamIdentifier=' + anthropicTeamId + '\n';
    expect(await signedBy('/x/claude', anthropicTeamId, codesign(good))).toBe(true);
    expect(calls[0]).toEqual(['--verify', '--strict', '-R=' + developerIdRequirement(anthropicTeamId), '/x/claude']);
    expect(developerIdRequirement('Q6L2SF6YDW')).toContain('certificate leaf[subject.OU] = "Q6L2SF6YDW"');
    expect(await signedBy('/x/claude', anthropicTeamId, codesign('flags=0x2(adhoc)\nTeamIdentifier=' + anthropicTeamId))).toBe(false);
    expect(await signedBy('/x/claude', anthropicTeamId, () => Promise.reject(new Error('requirement not met')))).toBe(false);
  });

  it('pins the exact build by its cdhash, and turns only a hash into a requirement', async () => {
    const calls: string[][] = [];
    const good = 'flags=0x10000(runtime) hashes=1+7\nTeamIdentifier=' + anthropicTeamId + '\n';
    const codesign = (args: readonly string[]) => {
      calls.push([...args]);
      return Promise.resolve({ stdout: '', stderr: args[0] === '-dv' ? good : '' });
    };
    const pin = 'ab'.repeat(20);
    expect(await signedBy('/x/codex', anthropicTeamId, codesign, pin)).toBe(true);
    expect(calls[0]?.[2]).toBe('-R=' + developerIdRequirement(anthropicTeamId) + ` and cdhash H"${pin}"`);
    calls.length = 0;
    for (const forged of ['', 'AB'.repeat(20), pin + '" or anchor apple', 'ab'.repeat(19)]) {
      expect(await signedBy('/x/codex', anthropicTeamId, codesign, forged)).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it.runIf(process.platform === 'darwin')('refuses files that are not Anthropic\'s on this Mac', async () => {
    // A script (npm-style install), an Apple binary and an ad-hoc signed copy of one.
    expect(await signedBy(bin, anthropicTeamId)).toBe(false);
    expect(await signedBy('/bin/ls', anthropicTeamId)).toBe(false);
    const copy = join(dir, 'adhoc-ls');
    await run('/bin/cp', ['/bin/ls', copy]);
    await run('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', copy]);
    expect(await signedBy(copy, anthropicTeamId)).toBe(false);
  });
});

describe('F0 point 4, K-4: the user\'s own API key', () => {
  it('detects the key without reading it and hands Claude Code only the keychain helper command', async () => {
    const seen: { options?: Record<string, unknown> } = {};
    const engine = claudeEngine(bin, fakeQuery(seen), { apiKey: memoryStore(true), ...slowCli, requiredVersion: [2, 1, 329],
      log: () => undefined, sandbox: () => Promise.resolve({ available: true, reason: '' }) });
    expect(await engine.detect()).toEqual({ engine: 'claude', account: 'personal', models: ['sonnet'] });
    await engine.run({ model: '', cwd: dir, task: task({ action_level: 'A3' }), tools: tools().value });
    expect(seen.options?.['settings']).toEqual({ apiKeyHelper: memoryStore(true).helper() });
    const env = seen.options?.['env'] as Record<string, string>;
    expect(Object.keys(env).filter((key) => /ANTHROPIC|API_KEY|TOKEN/.test(key))).toEqual([]);
    expect(await claudeEngine(bin, fakeQuery({}), { apiKey: memoryStore(false), ...slowCli, requiredVersion: [2, 1, 329] }).detect()).toBeNull();
  });

  it('accepts only an Anthropic key shape', () => {
    expect(apiKeyPattern.test(fakeKey)).toBe(true);
    expect(apiKeyPattern.test('sk-ant-x')).toBe(false);
    expect(apiKeyPattern.test(fakeKey + ' ; rm -rf /')).toBe(false);
    expect(() => keychainStore('bad name')).toThrow();
  });
});

describe('F3, K-4: the command sandbox', () => {
  it('lets commands write only to the task folder, never touch credentials, and reach no network by default', async () => {
    const home = join(dir, 'home');
    await mkdir(join(home, '.ssh'), { recursive: true });
    const work = join(dir, 'work');
    await mkdir(work, { recursive: true });
    const settings = await sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home });
    expect(settings).toMatchObject({
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
      network: { allowedDomains: [], strictAllowlist: true },
    });
    expect(settings.filesystem?.allowWrite).toEqual(await withRealPaths([work]));
    for (const denied of [join(home, '.ssh'), join(home, '.claude'), join(home, '.codex'), join(home, 'Library', 'Keychains')]) {
      expect(settings.filesystem?.denyRead).toContain(denied);
      expect(settings.filesystem?.denyWrite).toContain(denied);
    }
    expect(settings.filesystem?.denyWrite).toContain(join(work, '.git', 'hooks'));
    expect(await sandboxSettings({ writable: [work], probe: { available: false, reason: 'x' } })).toEqual({ enabled: false });
  });

  it('A3 runs get the sandbox; runs without commands do not', async () => {
    for (const [level, sandboxed] of [['A3', true], ['A1', false]] as const) {
      const seen: { options?: Record<string, unknown> } = {};
      const engine = claudeEngine(bin, fakeQuery(seen), { ...slowCli, requiredVersion: [2, 1, 329], log: () => undefined,
        sandbox: () => Promise.resolve({ available: true, reason: '' }) });
      await engine.run({ model: '', cwd: dir, task: task({ action_level: level }), tools: tools().value });
      expect(Boolean(seen.options?.['sandbox'])).toBe(sandboxed);
    }
  });

  it('without a sandbox a command still runs after approval, and the card says it is not sandboxed', async () => {
    const t = tools();
    const input = { model: '', cwd: dir, task: task({ action_level: 'A3' }), tools: t.value };
    const hook = permissionHook({ ...input, sandbox: { available: false, reason: 'unsupported platform' } });
    const answer = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } } as never,
      undefined, { signal: new AbortController().signal });
    expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(JSON.parse((t.actions[0] as { detail: string }).detail)).toEqual({ command: 'ls', sandbox: 'off', warning: noSandboxWarning });
    expect(approvalDetail({ command: 'ls' })).toBe('{"command":"ls"}');
  });

  it('a credential location is recognised by its written and its real path', async () => {
    const home = join(dir, 'home2');
    await mkdir(join(home, '.aws'), { recursive: true });
    await symlink(join(home, '.aws'), join(dir, 'aws-link'));
    expect(credentialLocations(home)).toContain(join(home, '.aws'));
    expect(credentialLocations(home)).toContain(join(home, 'Library', 'Application Support', 'com.belltech.brainripple'));
    expect(await isCredentialPath(join(home, '.aws', 'credentials'), home)).toBe(true);
    expect(await isCredentialPath(join(dir, 'aws-link'), home)).toBe(true);
    expect(await isCredentialPath(join(dir, 'work'), home)).toBe(false);
  });

  it('browser profiles and cookie stores are credential locations too', async () => {
    const home = join(dir, 'home3');
    const support = join(home, 'Library', 'Application Support');
    const stored = [
      join(support, 'Google', 'Chrome', 'Default', 'Login Data'), join(support, 'Google', 'Chrome', 'Profile 2', 'Cookies'),
      join(support, 'Microsoft Edge', 'Default', 'Cookies'), join(support, 'BraveSoftware', 'Brave-Browser', 'Default', 'Cookies'),
      join(support, 'Arc', 'User Data', 'Default', 'Cookies'), join(support, 'Firefox', 'Profiles', 'x.default', 'cookies.sqlite'),
      join(support, 'Firefox', 'Profiles', 'x.default', 'logins.json'), join(home, 'Library', 'Safari', 'History.db'),
      join(home, 'Library', 'Containers', 'com.apple.Safari', 'Data', 'Library', 'Cookies', 'Cookies.binarycookies'),
      join(home, 'Library', 'Cookies', 'Cookies.binarycookies'), join(home, 'Library', 'HTTPStorages', 'com.example', 'httpstorages.sqlite'),
      join(home, '.config', 'google-chrome', 'Default', 'Login Data'), join(home, '.config', 'chromium', 'Default', 'Cookies'),
      join(home, '.mozilla', 'firefox', 'x.default', 'cookies.sqlite'), join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
      join(support, 'Dia', 'User Data', 'Default', 'Cookies'), join(support, 'Orion', 'Defaults', 'cookies'),
      join(home, 'Library', 'WebKit', 'com.example', 'WebsiteData', 'LocalStorage'),
      join(home, 'Library', 'Containers', 'com.duckduckgo.macos.browser', 'Data', 'Library', 'Cookies'),
      join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox', 'x.default', 'logins.json'),
      join(home, '.config', 'mozilla', 'firefox', 'x.default', 'cookies.sqlite'),
      join(support, 'Comet', 'Default', 'Cookies'), join(support, 'Thorium', 'Default', 'Login Data'),
      join(support, 'Yandex', 'YandexBrowser', 'Default', 'Cookies'),
      join(home, 'Library', 'SafariTechnologyPreview', 'History.db'),
      join(home, 'Library', 'Containers', 'com.apple.SafariTechnologyPreview', 'Data', 'Library', 'Cookies'),
      ...['com.google.Chrome', 'com.brave.Browser', 'org.chromium.Chromium', 'com.microsoft.Edge']
        .map((app) => join(home, '.var', 'app', app, 'config', 'Default', 'Cookies')),
    ];
    const found = await Promise.all(stored.map(async (path) => [path, await isCredentialPath(path, home)] as const));
    for (const [path, credential] of found) expect(credential, path).toBe(true);
    // Neighbours that are not browser data stay usable.
    const neighbours = [join(support, 'Code', 'User', 'settings.json'), join(home, '.config', 'git', 'ignore'), join(home, 'Documents', 'Cookies.txt')];
    for (const [path, credential] of await Promise.all(neighbours.map(async (path) => [path, await isCredentialPath(path, home)] as const))) {
      expect(credential, path).toBe(false);
    }
    // Every one of them reaches the sandbox's read and write deny lists.
    const settings = await sandboxSettings({ writable: [join(dir, 'work3')], probe: { available: true, reason: '' }, home });
    for (const root of browserData(home)) {
      expect(settings.filesystem?.denyRead).toContain(root);
      expect(settings.filesystem?.denyWrite).toContain(root);
    }
  }, 30_000);

  const appStores = (home: string) => {
    const support = join(home, 'Library', 'Application Support');
    const containers = join(home, 'Library', 'Containers');
    const groups = join(home, 'Library', 'Group Containers');
    return [
      join(groups, 'UBF8T346G9.com.microsoft.teams', 'Library', 'Application Support', 'Microsoft', 'Teams', 'Cookies'),
      join(support, 'Slack', 'Cookies'), join(support, 'discord', 'Local Storage', 'leveldb', '000003.log'),
      join(support, 'Microsoft Teams', 'Partitions', 'msteams', 'IndexedDB', 'https_teams.microsoft.com_0.indexeddb.leveldb'),
      join(support, 'Code', 'Session Storage', '000001.log'), join(support, 'Cursor', 'Network', 'Cookies'),
      join(support, 'Notion', 'Cookies-journal'),
      join(containers, 'com.tinyspeck.slackmacgap', 'Data', 'Library', 'Application Support', 'Slack', 'Cookies'),
      join(containers, 'com.figma.Desktop', 'Data', 'Library', 'Application Support', 'Figma', 'Local Storage', 'leveldb'),
      join(containers, 'com.example.app', 'Data', 'IndexedDB'), join(containers, 'com.example.app', 'Data', 'Session Storage'),
      join(containers, 'com.example.app', 'Data', 'Network', 'Cookies-journal'),
    ];
  };
  // The same apps' other files: settings, documents, logs.
  const appNeighbours = (home: string) => {
    const support = join(home, 'Library', 'Application Support');
    return [
      join(support, 'Slack', 'storage', 'root-state.json'), join(support, 'Code', 'User', 'settings.json'),
      join(support, 'Figma', 'logs', 'main.log'), join(support, 'Cookies-notes', 'readme.txt'),
      join(home, 'Library', 'Containers', 'com.example.app', 'Data', 'Documents', 'notes.txt'),
      join(home, 'Documents', 'Cookies'), join(home, 'Local Storage', 'notes.txt'),
    ];
  };

  it('any app\'s cookies and web storage (Slack, Discord, Teams, VS Code, Cursor, Notion, Figma…) are credential locations; its other files are not', async () => {
    const home = join(dir, 'home4');
    expect(appSessionStores).toEqual(['Cookies', 'Cookies-journal', 'Local Storage', 'IndexedDB', 'Session Storage']);
    for (const path of appStores(home)) expect(await isCredentialPath(path, home), path).toBe(true);
    for (const path of appNeighbours(home)) expect(await isCredentialPath(path, home), path).toBe(false);
    // The sandbox gets the same rule as glob patterns, for reading and writing; as the sandbox compiles them, they
    // deny the stores and nothing else.
    const settings = await sandboxSettings({ writable: [join(dir, 'work4')], probe: { available: true, reason: '' }, home });
    const patterns = appSessionData(home);
    expect(patterns).toHaveLength(appSessionStores.length * 3);
    for (const pattern of patterns) {
      expect(settings.filesystem?.denyRead).toContain(pattern);
      expect(settings.filesystem?.denyWrite).toContain(pattern);
    }
    const denies = (path: string) => patterns.some((pattern) => new RegExp(denyGlobRegex(pattern)).test(path));
    for (const path of appStores(home)) expect(denies(path), path).toBe(true);
    for (const path of appNeighbours(home)) expect(denies(path), path).toBe(false);
    expect(denies(join(home, 'Library', 'Application Support', 'Slack', 'cookies'))).toBe(false);
    for (const { path } of canaryAppFiles(home)) expect(denies(path), path).toBe(true);
  }, 30_000);
});

describe.runIf(process.env['BR_KEYCHAIN_TEST'] === '1' && process.platform === 'darwin' && SandboxManager.isSupportedPlatform())(
  'K-4 on this Mac (real keychain: only with BR_KEYCHAIN_TEST=1)', () => {
  it('`env` in a sandboxed command shows no key; the keychain file cannot be read', async () => {
    const home = join(dir, 'mac-home');
    const keychains = join(home, 'Library', 'Keychains');
    await mkdir(keychains, { recursive: true });
    const keychain = join(keychains, 's5d06-test.keychain-db');
    const work = join(dir, 'mac-work');
    await mkdir(work, { recursive: true });
    await run('/usr/bin/security', ['create-keychain', '-p', 's5d06-test', keychain]);
    try {
      await run('/usr/bin/security', ['unlock-keychain', '-p', 's5d06-test', keychain]);
      const store = keychainStore('s5d06-test', keychain);
      expect(await store.has()).toBe(false);
      await store.set(fakeKey);
      expect(await store.has()).toBe(true);
      // The helper Claude Code runs prints the key; nothing else gets it.
      const helped = await run('/bin/sh', ['-c', store.helper()]);
      expect(helped.stdout.trim()).toBe(fakeKey);
      expect(store.helper()).not.toContain(fakeKey);

      const settings = await sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home });
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
        filesystem: { denyRead: settings.filesystem?.denyRead ?? [], allowRead: settings.filesystem?.allowRead ?? [],
          allowWrite: settings.filesystem?.allowWrite ?? [], denyWrite: settings.filesystem?.denyWrite ?? [] },
      });
      const command = `env; echo ok > ${work}/inside.txt && echo WROTE_INSIDE; echo x > ${dir}/outside.txt && echo WROTE_OUTSIDE; `
        + `cat ${keychain} > /dev/null && echo READ_KEYCHAIN; echo done`;
      const wrapped = await SandboxManager.wrapWithSandbox(command);
      const result = await run('/bin/bash', ['-c', wrapped], { env: engineEnv() }).catch((error: unknown) => error as { stdout: string });
      expect(result.stdout).toContain('WROTE_INSIDE');
      expect(result.stdout).toContain('done');
      expect(result.stdout).not.toContain('WROTE_OUTSIDE');
      expect(result.stdout).not.toContain('READ_KEYCHAIN');
      expect(result.stdout).not.toContain(fakeKey);
      expect(result.stdout).not.toMatch(/ANTHROPIC_API_KEY|sk-ant-/);
      expect(await readFile(join(work, 'inside.txt'), 'utf8')).toBe('ok\n');
      expect(await store.remove()).toBe(true);
      expect(await store.has()).toBe(false);
    } finally {
      await SandboxManager.reset();
      await run('/usr/bin/security', ['delete-keychain', keychain]).catch(() => undefined);
    }
  }, 60_000);
});

const sandboxCanary = process.platform === 'darwin' && SandboxManager.isSupportedPlatform() && process.env['BR_SANDBOX_CANARY'] === '1';
describe.runIf(sandboxCanary)('#18 and on this Mac: the real sandbox, browser and app sign-in data', () => {
  it('a sandboxed command cannot read a browser\'s cookies or saved logins', async () => {
    // The real path of the temporary folder. A path a command may not reach is tried by its real path and as written.
    const real = await realpath(dir);
    const both = (path: string) => [join(real, relative(dir, path)), path];
    const home = join(dir, 'mac-home-browsers');
    const chrome = join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
    const cookies = join(home, 'Library', 'Cookies');
    await mkdir(chrome, { recursive: true });
    await mkdir(cookies, { recursive: true });
    await writeFile(join(chrome, 'Login Data'), 'FAKE_LOGIN');
    await writeFile(join(cookies, 'Cookies.binarycookies'), 'FAKE_COOKIE');
    await writeFile(join(home, 'plain.txt'), 'FAKE_PLAIN_HOME');
    const work = join(dir, 'mac-work-browsers');
    await mkdir(work, { recursive: true });
    await writeFile(join(work, 'notes.txt'), 'FAKE_NOTES');
    try {
      // Commands may read the home folder here, so only the rules for browser data keep those files closed.
      const settings = await sandboxSettings({ writable: [work], readable: [home], probe: { available: true, reason: '' }, home });
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
        filesystem: { denyRead: settings.filesystem?.denyRead ?? [], allowRead: settings.filesystem?.allowRead ?? [],
          allowWrite: settings.filesystem?.allowWrite ?? [], denyWrite: settings.filesystem?.denyWrite ?? [] },
      });
      const command = [`cat '${join(real, 'mac-work-browsers', 'notes.txt')}'`, `cat '${join(real, 'mac-home-browsers', 'plain.txt')}'`,
        ...[join(chrome, 'Login Data'), join(cookies, 'Cookies.binarycookies')].flatMap(both).map((path) => `cat '${path}'`),
        ...both(chrome).map((path) => `ls '${path}' && echo LISTED`), 'echo done'].join('; ');
      const wrapped = await SandboxManager.wrapWithSandbox(command);
      const result = await run('/bin/bash', ['-c', wrapped], { env: engineEnv() }).catch((error: unknown) => error as { stdout: string });
      expect(result.stdout).toContain('FAKE_NOTES');
      expect(result.stdout).toContain('FAKE_PLAIN_HOME');
      expect(result.stdout).toContain('done');
      expect(result.stdout).not.toContain('FAKE_LOGIN');
      expect(result.stdout).not.toContain('FAKE_COOKIE');
      expect(result.stdout).not.toContain('LISTED');
    } finally {
      await SandboxManager.reset();
    }
  }, 60_000);

  it('a sandboxed command cannot read any app\'s cookies or web storage, and still reads its other files', async () => {
    // The real path of the temporary folder. A path a command may not reach is tried by its real path and as written.
    const real = await realpath(dir);
    const both = (path: string) => [join(real, relative(dir, path)), path];
    const home = join(dir, 'mac-home-apps');
    const files = canaryAppFiles(home);
    const plain = join(home, 'Library', 'Application Support', 'FakeChat', 'settings.json');
    for (const { path, text } of files) {
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, text);
    }
    await writeFile(plain, 'FAKE_PLAIN_SETTINGS');
    const lower = join(home, 'Library', 'Application Support', 'FakeChat', 'network', 'cookies');
    const work = join(dir, 'mac-work-apps');
    await mkdir(work, { recursive: true });
    try {
      // Commands may read the home folder here, so only the rules for app data keep those files closed.
      const settings = await sandboxSettings({ writable: [work], readable: [home], probe: { available: true, reason: '' }, home });
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
        filesystem: { denyRead: settings.filesystem?.denyRead ?? [], allowRead: settings.filesystem?.allowRead ?? [],
          allowWrite: settings.filesystem?.allowWrite ?? [], denyWrite: settings.filesystem?.denyWrite ?? [] },
      });
      const command = [...files.map(({ path }) => path), lower].flatMap(both).map((path) => `cat '${path}' 2>/dev/null; `).join('')
        + `cat '${join(real, relative(dir, plain))}'; echo done`;
      const wrapped = await SandboxManager.wrapWithSandbox(command);
      const result = await run('/bin/bash', ['-c', wrapped], { env: engineEnv() }).catch((error: unknown) => error as { stdout: string });
      expect(result.stdout).toContain('FAKE_PLAIN_SETTINGS');
      expect(result.stdout).toContain('done');
      for (const { text } of files) expect(result.stdout).not.toContain(text);
    } finally {
      await SandboxManager.reset();
    }
  }, 60_000);
});
