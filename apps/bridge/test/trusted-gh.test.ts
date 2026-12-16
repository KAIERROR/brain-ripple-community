import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { bridgePaths, bridgeTask, completeRequest } from '@brain-ripple/contracts/bridge';
import { kbBridgePaths } from '@brain-ripple/contracts/kb';

const task = bridgeTask.parse({
  task_id: 'tsk_gh', agent: { name: '產品經理', system_prompt: '', model: { engine: 'claude', model: '' } },
  prompt: '整理需求', context: [], action_level: 'A0', data_level: 'internal', allowed_accounts: ['personal', 'company'],
  github: [{ source_id: 'src_gh', uri: 'https://github.com/belltech/vault', title: 'vault' }],
});
const repoTask = bridgeTask.parse({ ...task, prompt: '看 [repo:belltech/vault docs/README.md] 的內容' });
let offered = task;
let dir = '';
let server: Server | undefined;
let given = false;
let completed: string | undefined;
let completedKind: string | undefined;
let kbJob = false;
let kbClaimed = false;
let kbEnded: string | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-s19-'));
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', () => {
      const send = (code: number, value?: unknown) => response.writeHead(code, { 'content-type': 'application/json' })
        .end(value === undefined ? undefined : JSON.stringify(value));
      if (request.url === kbBridgePaths.claim) {
        const job = kbJob && !kbClaimed ? { run_id: 'kbr_s19', source_id: 'kbs_s19', repo: 'belltech/vault', branch: 'main', base_commit: null } : null;
        kbClaimed = true;
        send(completed === undefined ? 200 : 401, completed === undefined ? { job } : { error: { code: 'UNAUTHORIZED', message: 'x', retryable: false } });
      } else if (request.url === kbBridgePaths.complete('kbr_s19')) {
        kbEnded = (JSON.parse(body) as { error_kind?: string }).error_kind;
        send(204);
      } else if (request.url === bridgePaths.complete(task.task_id)) {
        const done = completeRequest.parse(JSON.parse(body));
        completed = done.status;
        completedKind = 'error_kind' in done ? String(done.error_kind) : undefined;
        send(204);
      } else if (completed !== undefined) send(401, { error: { code: 'UNAUTHORIZED', message: 'x', retryable: false } }); // ends the Bridge
      else if (request.url === bridgePaths.heartbeat) send(200, { cancel_task_ids: [], approvals: [] });
      else if (request.url === bridgePaths.claim) {
        if (given || !kbClaimed || (kbJob && kbEnded === undefined)) setTimeout(() => { send(200, { task: null }); }, 100);
        else { given = true; send(200, { task: offered }); }
      } else send(200, { results: [] });
    });
  });
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  await new Promise(resolve => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

// Runs the real CLI once against the stand-in service; says whether our `gh` ran and the stderr.
async function runCli(home: string, trusted: boolean, kb: boolean) {
  given = false;
  completed = undefined;
  completedKind = undefined;
  kbJob = kb;
  kbClaimed = false;
  kbEnded = undefined;
  const bin = join(home, 'bin');
  const marker = join(home, 'gh-ran');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'gh'), `#!/bin/sh\necho x >> '${marker}'\necho '# vault'\n`);
  await chmod(join(bin, 'gh'), 0o755);
  const origin = 'http://127.0.0.1:' + String((server?.address() as AddressInfo).port);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'cli.ts'),
    '--api', origin, '--web', origin, '--token-stdin', '--fake-engines', '', ...(trusted ? ['--trusted-executables'] : []),
    ...(kb ? ['--kb-repo', 'belltech/vault'] : [])],
  { env: { PATH: bin, HOME: home, TMPDIR: home }, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdin.on('error', () => undefined);
  child.stdin.end('t'.repeat(40) + '\n');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 30_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  return { ran: await stat(marker).then(() => true, () => false), stderr };
}

describe('--trusted-executables and gh', () => {
  it.each([
    ['trusted only: the gh on PATH never runs', true, false, false],
    ['without the flag the gh on PATH runs', false, true, false],
    ['trusted only: a --kb-repo is never cloned with the gh on PATH', true, false, true],
    ['without the flag a --kb-repo is cloned with the gh on PATH', false, true, true],
  ])('%s', async (_name, trusted, runs, kb) => {
    offered = task;
    const { ran, stderr } = await runCli(join(dir, String(trusted) + String(kb)), trusted, kb);
    expect(completed, stderr).toBe('succeeded');
    expect(ran).toBe(runs);
    // Trusted: refused as not listed before any program runs; untrusted: listed, and our stand-in gh is no real clone,
    // so the round fails later.
    if (kb) expect(kbEnded, stderr).toBe(trusted ? 'not_found' : 'other');
  }, 40_000);

  it.each([
    ['trusted only: a program-repo read never runs the gh on PATH', true, 'failed', 'blocked', false],
    ['without the flag a program-repo read runs the gh on PATH', false, 'succeeded', undefined, true],
  ])('%s', async (_name, trusted, status, kind, runs) => {
    offered = repoTask;
    const { ran, stderr } = await runCli(join(dir, 'repo' + String(trusted)), trusted, false);
    expect(completed, stderr).toBe(status);
    expect(completedKind, stderr).toBe(kind);
    expect(ran).toBe(runs);
  }, 40_000);
});
