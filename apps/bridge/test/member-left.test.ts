import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { notesFolder } from '../src/folder-notes.ts';
import { pairingMark } from '../src/folders.ts';
import { startFakeService } from '../../bridge-mock/test/fake-service.ts';
import { ForgetIncomplete, forgetScope, projectFolderName, scopePaths } from '../src/local-scope.ts';

const leaving = 'lk_' + '1'.repeat(32);
const staying = 'lk_' + '2'.repeat(32);
let dir = '';
let server: Server | undefined;
let body: unknown = null;
// When set, the stand-in service holds its next answer until this is over, and the Bridge stays up meanwhile.
// 'reply': until the Bridge wrote a whole reply line, however slow the machine is. 'quiet': 1.5 s, where none may come.
let hold: 'reply' | 'quiet' | undefined;
let replied = Promise.resolve();
// When set, called at the next request, which then gets no answer: the Bridge has started and waits for work.
let asked: (() => void) | undefined;
// When set, the stand-in service holds its next answer until this is done: the Bridge has started by then.
let beforeAnswer: (() => Promise<void>) | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-s6p12f-'));
  server = createServer((request, response) => {
    request.resume();
    if (asked) { asked(); return; }
    const answer = () => response.writeHead(401, { 'content-type': 'application/json' })
      .end(JSON.stringify(body ?? { error: { code: 'UNAUTHORIZED', message: 'x', retryable: false } }));
    const [held, first] = [hold, beforeAnswer];
    hold = beforeAnswer = undefined;
    if (held === 'reply') void replied.then(answer);
    else if (held === 'quiet') setTimeout(answer, 1500);
    else if (first) void first().then(answer);
    else answer();
  });
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  await new Promise(resolve => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

/** A home and temp folder with local work data for two keys: sessions, working folder, a transcript each. */
async function machine(name: string) {
  const home = join(dir, name, 'home');
  const temp = join(dir, name, 'tmp');
  const roots = { dataRoot: join(home, '.brain-ripple'), workRoot: join(temp, 'brain-ripple-conversations'), projectsRoot: join(home, '.claude', 'projects') };
  const places = new Map<string, string[]>();
  for (const key of [leaving, staying]) {
    const paths = scopePaths({ key }, roots);
    await mkdir(paths.root, { recursive: true });
    await writeFile(paths.sessions, '{}');
    await mkdir(paths.cwd, { recursive: true });
    await writeFile(join(paths.cwd, 'notes.md'), 'x');
    const transcripts = join(roots.projectsRoot, projectFolderName(await realpath(paths.cwd)));
    await mkdir(transcripts, { recursive: true });
    await writeFile(join(transcripts, 'ses_1.jsonl'), '{}');
    places.set(key, [paths.sessions, join(paths.cwd, 'notes.md'), join(transcripts, 'ses_1.jsonl')]);
  }
  return { home, temp, roots, places };
}
const exists = (path: string) => stat(path).then(() => true, () => false);

const appStdin = 't'.repeat(40) + '\n\n\n';
function runBridge(home: string, temp: string, keepStdinOpen = false, stdinText = appStdin, desktop = true, end?: NodeJS.Signals | 'stdin' | 'stdout',
  origin = 'http://127.0.0.1:' + String((server?.address() as AddressInfo).port)) {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'cli.ts'),
    '--api', origin, '--web', origin, '--token-stdin', ...(desktop ? ['--desktop-status'] : []), '--fake-engines', ''],
  { env: { PATH: process.env['PATH'] ?? '', HOME: home, TMPDIR: temp }, stdio: ['pipe', 'pipe', 'pipe'] });
  // Once: a second SIGINT or SIGTERM ends the process at once, as a person who presses Ctrl+C twice expects.
  if (end) asked = () => {
    asked = () => undefined;
    if (end === 'stdin') child.stdin.end();
    else if (end === 'stdout') child.stdout.destroy();
    else child.kill(end);
  };
  let stdout = '';
  let stderr = '';
  replied = new Promise<void>((resolve) => {
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (/^BRIDGE_REPLY .*\n/m.test(stdout)) resolve();
    });
  });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdin.on('error', () => undefined);
  child.stdin.write(stdinText);
  if (!keepStdinOpen) child.stdin.end();
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 30_000);
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe('a Bridge that is told to stop', () => {
  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('%s: it takes its usual way out and is not cut off', async (signal) => {
    const { home, temp } = await machine('stop-' + signal);
    try {
      // Killed by the signal itself, the code would be null and nothing would be closed first.
      expect((await runBridge(home, temp, true, appStdin, true, signal)).code).toBe(0);
    } finally {
      asked = undefined;
    }
  }, 40_000);

  it('the desktop app is gone and stdin closes: it takes its usual way out', async () => {
    const { home, temp } = await machine('app-gone');
    try {
      // Without a stop it would go on asking for work until the test kills it, and the code would be null.
      expect((await runBridge(home, temp, true, appStdin, true, 'stdin')).code).toBe(0);
    } finally {
      asked = undefined;
    }
  }, 40_000);

  it('the desktop app is gone while work runs: the work is handed back before the Bridge ends', async () => {
    const { home, temp } = await machine('app-gone-at-work');
    const service = await startFakeService('t'.repeat(40));
    try {
      service.push({ task_id: 'tsk_open', prompt: '[慢]' });
      const ended = runBridge(home, temp, true, appStdin, true, 'stdin', service.url);
      await service.waitFor(() => (service.events.get('tsk_open')?.length ?? 0) >= 2);
      asked?.(); // closes stdin
      expect((await ended).code).toBe(0);
      expect(service.completions.get('tsk_open')?.body.status).toBe('stopped');
    } finally {
      asked = undefined;
      await service.close();
    }
  }, 40_000);

  it('nobody reads its stdout any more: it takes its usual way out and is not cut off', async () => {
    const { home, temp } = await machine('stdout-gone');
    try {
      const ended = runBridge(home, temp, true, appStdin, true, 'stdout');
      asked?.(); // closes stdout; from here no request gets an answer, so nothing else can end this Bridge
      expect((await ended).code).toBe(0);
    } finally {
      asked = undefined;
    }
  }, 40_000);

  it('nobody reads its stdout any more while work runs: all of the work is handed back before the Bridge ends', async () => {
    const { home, temp } = await machine('stdout-gone-at-work');
    const service = await startFakeService('t'.repeat(40));
    try {
      service.push({ task_id: 'tsk_open', prompt: '[慢]' });
      const ended = runBridge(home, temp, true, appStdin, true, 'stdout', service.url);
      await service.waitFor(() => (service.events.get('tsk_open')?.length ?? 0) >= 2);
      asked?.(); // closes stdout
      // The Bridge writes a line when it takes work: that one finds nobody.
      service.push({ task_id: 'tsk_next', prompt: '[慢]' });
      expect((await ended).code).toBe(0);
      expect(['tsk_open', 'tsk_next'].map(id => service.completions.get(id)?.body.status)).toEqual(['stopped', 'stopped']);
    } finally {
      asked = undefined;
      await service.close();
    }
  }, 40_000);
});

describe('a Bridge whose owner left the workspace', () => {
  it('BRIDGE_NOT_MEMBER: deletes that key\'s sessions, transcripts and folders only, tells the desktop app, stops', async () => {
    const { home, temp, places } = await machine('left');
    body = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: leaving };
    const result = await runBridge(home, temp, false, 't'.repeat(40) + '\n');
    expect(result.code).toBe(3);
    expect(result.stdout).toContain('BRIDGE_STATUS {"running":0,"member_left":true}');
    expect(result.stderr).toContain('你已不是這個工作區的成員。這台電腦上你在這個工作區的工作階段和資料夾已刪除，Bridge 停止接工作。');
    for (const path of places.get(leaving) ?? []) expect(await exists(path), path).toBe(false);
    for (const path of places.get(staying) ?? []) expect(await exists(path), path).toBe(true);
  }, 40_000);

  it('writes down which folders the agent could write there before that company is deleted', async () => {
    const { home, temp, roots } = await machine('left-folders');
    const list = join(scopePaths({ key: leaving }, roots).root, 'folders.json');
    // Only once the Bridge has started, which writes down what it finds then: this folder is written down at the end, or never.
    beforeAnswer = () => writeFile(list, JSON.stringify({ version: 2, pairing: pairingMark('t'.repeat(40)), folders: [{ id: 'fld_left', path: join(home, 'work'), name: 'work',
      access: 'read_write', max_data_level: 'internal', agents: 'staff', last_used: null, created_at: '2026-01-01T00:00:00.000Z' }] }));
    body = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: leaving };
    // stdin stays open: a closed one also ends the Bridge, and that could come before this answer.
    expect((await runBridge(home, temp, true)).code).toBe(3);
    expect(await exists(list)).toBe(false);
    const [name = ''] = await readdir(notesFolder(roots.dataRoot));
    expect(JSON.parse(await readFile(join(notesFolder(roots.dataRoot), name), 'utf8'))).toMatchObject({ folder_id: 'fld_left', path: join(home, 'work') });
  }, 40_000);

  it('ends although the desktop app keeps stdin open', async () => {
    const { home, temp, places } = await machine('open-stdin');
    body = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: leaving };
    const result = await runBridge(home, temp, true);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain('"member_left":true');
    for (const path of places.get(leaving) ?? []) expect(await exists(path), path).toBe(false);
  }, 40_000);

  it('a plain 401 (expired or revoked token): nothing is deleted, the app is not told the person left', async () => {
    const { home, temp, places } = await machine('expired');
    body = null;
    const result = await runBridge(home, temp, true);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('member_left');
    for (const key of [leaving, staying]) for (const path of places.get(key) ?? []) expect(await exists(path), path).toBe(true);
  }, 40_000);

  it.each([[false, 0], [true, 1]])('--desktop-status %s: a folder request on line 4 gets %i answers', async (desktop, answers) => {
    const { home, temp } = await machine('no-desktop-' + String(desktop));
    body = null;
    hold = answers > 0 ? 'reply' : 'quiet';
    const lines = 't'.repeat(40) + '\n\n\n' + JSON.stringify({ id: 'r1', command: 'folder_list', input: {} }) + '\n';
    const result = await runBridge(home, temp, true, lines, desktop);
    expect(result.code).toBe(1);
    expect(result.stdout.split('\n').filter(line => line.startsWith('BRIDGE_REPLY ')).length).toBe(answers);
  }, 40_000);

  it('11: an answer to a folder command never holds the cua-driver token from line 3', async () => {
    const { home, temp } = await machine('cua-token');
    body = null;
    hold = 'reply';
    // Fake identity, socket and token.
    const identity = { desktop_public_key: 'k'.repeat(43), bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me' };
    const cua = { socket: join(temp, 'fake-cua.sock'), token: 'ab'.repeat(32) };
    const lines = ['t'.repeat(40), JSON.stringify(identity), JSON.stringify(cua), JSON.stringify({ id: cua.token, command: 'folders_list', input: {} }), ''].join('\n');
    const result = await runBridge(home, temp, true, lines);
    expect(result.stdout.split('\n').filter(line => line.startsWith('BRIDGE_REPLY '))).toEqual(['BRIDGE_REPLY ' + JSON.stringify({ id: null, ok: false, error: 'invalid' })]);
    expect(result.stdout + result.stderr).not.toContain(cua.token);
  }, 40_000);

  it('a place that cannot be deleted: the others still go, and the Bridge says what is left', async () => {
    const { home, temp, roots, places } = await machine('stuck');
    const [sessions, notes, transcript] = places.get(leaving) ?? [];
    const transcripts = join(roots.projectsRoot, projectFolderName(await realpath(join(notes ?? '', '..'))));
    await chmod(transcripts, 0o500);
    try {
      body = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: leaving };
      const result = await runBridge(home, temp, true);
      expect(result.code).toBe(3);
      const status = result.stdout.split('\n').find(line => line.startsWith('BRIDGE_STATUS ') && line.includes('member_left'));
      expect(JSON.parse(status?.slice('BRIDGE_STATUS '.length) ?? '{}')).toEqual({ running: 0, member_left: true, data_kept: true, kept: [transcripts] });
      expect(result.stderr).toContain('有本機工作資料沒刪掉');
      expect(result.stderr).toContain(transcripts);
      expect(result.stderr).not.toContain('已刪除');
      expect(await exists(transcript ?? ''), 'the read-only transcript stays').toBe(true);
      expect(await exists(sessions ?? ''), 'sessions deleted anyway').toBe(false);
      expect(await exists(notes ?? ''), 'working folder deleted anyway').toBe(false);
      // The retry (next launch) finds the transcripts although the working folder is gone, and reports them again.
      await expect(forgetScope(leaving, roots)).rejects.toBeInstanceOf(ForgetIncomplete);
      await chmod(transcripts, 0o700);
      await forgetScope(leaving, roots);
      expect(await exists(transcripts), 'the retry deletes them once it can').toBe(false);
    } finally {
      await chmod(transcripts, 0o700).catch(() => undefined);
    }
  }, 40_000);

  it('the terminal shows the whole text above the list of what could not be deleted', async () => {
    const { home, temp, roots, places } = await machine('left-text');
    const [, notes] = places.get(leaving) ?? [];
    const transcripts = join(roots.projectsRoot, projectFolderName(await realpath(join(notes ?? '', '..'))));
    await chmod(transcripts, 0o500);
    try {
      body = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: leaving };
      const result = await runBridge(home, temp, false, appStdin, false);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain('你已不是這個工作區的成員，Bridge 停止接工作。有本機工作資料沒刪掉，下次啟動 Bridge 會再試一次。一直刪不掉的話，可以自己處理下面這些，刪之前先看清楚：先關掉這台電腦上還開著的 Bridge。路徑結尾是「brain-ripple-conversations」的，不管是捷徑還是資料夾，都不要移走或刪掉，請找這台電腦的管理員。其他是捷徑的，只移走捷徑本身，不要刪它指到的地方（打指令時，路徑結尾不要多打「/」）。只有一種例外：路徑裡有「.claude/projects」的捷徑是對話紀錄，Bridge 不會清它指到的地方，那裡可能還有這個工作區的舊對話。移走捷徑以前先打開看，只清確定是這個工作區的舊對話；分不出來就先別動，請找這台電腦的管理員。不是你的資料，不要刪，請找這台電腦的管理員：\n' + transcripts + '\n');
    } finally {
      await chmod(transcripts, 0o700);
    }
  }, 40_000);

  it('forgetScope removes the key\'s transcripts in the user\'s own projects folder (option b), not another key\'s', async () => {
    const { roots, places } = await machine('direct');
    await forgetScope(leaving, roots);
    for (const path of places.get(leaving) ?? []) expect(await exists(path), path).toBe(false);
    for (const path of places.get(staying) ?? []) expect(await exists(path), path).toBe(true);
  });
});
