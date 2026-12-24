import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

import { LocalPrograms } from '../src/local-programs.ts';

const sandboxed = () => Promise.resolve({ available: true });

it('the vault\'s window waits until none of the person\'s programs runs', async () => {
  const programs = new LocalPrograms();
  const [first, second] = [programs.start(), programs.start()];
  expect(await programs.hold(sandboxed)).toBe('in_use');
  first?.();
  expect(await programs.hold(sandboxed)).toBe('in_use');
  // A no holds nothing.
  const third = programs.start();
  expect([programs.held, typeof third]).toEqual([false, 'function']);
  second?.();
  third?.();
  expect(await programs.hold(sandboxed)).toBeNull();
});

it('none of them starts while the window is open, and they start again after it', async () => {
  const programs = new LocalPrograms();
  expect(await programs.hold(sandboxed)).toBeNull();
  expect([programs.held, programs.start()]).toEqual([true, undefined]);
  programs.release();
  expect([programs.held, typeof programs.start()]).toEqual([false, 'function']);
});

it('one that starts while the command sandbox is still looked for counts', async () => {
  const programs = new LocalPrograms();
  let found: (sandbox: { available: boolean }) => void = () => undefined;
  const asked = programs.hold(() => new Promise(resolve => { found = resolve; }));
  expect(programs.start()).toBeTypeOf('function');
  found({ available: true });
  expect([await asked, programs.held]).toEqual(['in_use', false]);
});

const noSandbox: [string, () => Promise<{ available: boolean }>][] = [
  ['there is none', () => Promise.resolve({ available: false })],
  ['nobody can say', () => Promise.reject(new Error('fake'))],
];
it.each(noSandbox)('the window needs the command sandbox: %s', async (_name, sandbox) => {
  const programs = new LocalPrograms();
  expect([await programs.hold(sandbox), programs.held]).toEqual(['unsupported', false]);
});

const notEnded: [string, () => true][] = [
  ['still runs after every signal', () => true],
  ['may not be ended by the Bridge', () => { throw Object.assign(new Error('fake'), { code: 'EPERM' }); }],
];
it.each(notEnded)('a server keeps its place when it %s', async (_name, answer) => {
  // Modules of its own: the place is never given back.
  vi.resetModules();
  const { openUserMcps } = await import('../src/user-mcp-connect.ts');
  const { localPrograms } = await import('../src/local-programs.ts');
  const dir = await mkdtemp(join(tmpdir(), 'local-programs-'));
  const file = join(dir, 'one');
  const run = await openUserMcps([{ accepted: { server_key: 'one', tools: [] }, launch: { transport: 'stdio', cwd: dir, env: {},
    argv: [process.execPath, fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url)), file, '', 'alone'] } }], new AbortController().signal, 60_000);
  expect(run.failed).toEqual([]);
  const { pid } = JSON.parse(await readFile(file, 'utf8')) as { pid: number };
  const kill = vi.spyOn(process, 'kill').mockImplementation(answer);
  try {
    await run.close();
    expect(kill).toHaveBeenCalledWith(-pid, 'SIGKILL');
    expect(await localPrograms.hold(sandboxed)).toBe('in_use');
  } finally {
    kill.mockRestore();
    process.kill(-pid, 'SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('the Bridge: only one that the desktop app started has the person\'s MCP servers and Computer Use', async () => {
  // cli.ts starts a whole Bridge when it is loaded, so its text is read. readStdinStart gives `desktop` only for the app's
  // second line, and only with --desktop-status (desktop-channel.test.ts).
  const cli = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  const only = (call: string) => cli.split('\n').filter(line => line.includes(call) && !line.startsWith('import '));
  expect(only('readStdinStart(')).toEqual(['const stdin = stdinLines ? await readStdinStart(stdinLines, desktop, () => { process.stdin.destroy(); }) : undefined;']);
  expect(only('cuaConnection(')).toEqual(['const cuaDriver = stdin?.desktop && stdin.cua ? cuaConnection(stdin.cua) : undefined;']);
  expect(only('cua: ')).toEqual(['    cua: cuaDriver, settingsFile, host: cuHost, identity: stdin?.desktop, agentBrowser,']);
  // The first one is `user-mcp forget`: it deletes every server's keys and ends.
  expect(only('userExtensions(').map(line => line.trim())).toEqual([
    'const gone = await userExtensions({ store: userMcpKeyStore(values[\'api-key-profile\']) }).forgetAll();',
    'const extensions = stdin?.desktop ? userExtensions({ store: userMcpKeyStore(values[\'api-key-profile\']), person: stdin.desktop }) : undefined;',
  ]);
  expect(cli).not.toMatch(/openUserMcps|openRunMcps/);
});

it('the Bridge: the app\'s question about the vault\'s window goes to the place where these programs are counted', async () => {
  const cli = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  expect(cli).toContain('vault: { hold: () => localPrograms.hold(probeSandbox), release: () => { localPrograms.release(); } },');
});

it('the Bridge: with its app gone it closes the servers that are counted here', async () => {
  // What endsWithApp does is tested in desktop-channel.test.ts, and a whole Bridge in app-gone.test.ts.
  const cli = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  expect(cli).toContain('const gone = endsWithApp({ closeServers: closeUserMcps, stop, exit: () => process.exit(1) });');
});
