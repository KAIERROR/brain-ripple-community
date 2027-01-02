// A local task that does not start in its working folder, with the real command: the service is told why, and nothing of
// where that folder is. Two folders of this Mac have names that no other text has, one inside the other, so that a part
// of the path is found too.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

import { bridgePaths, bridgeTask, completeRequest } from '@brain-ripple/contracts/bridge';

import { pairingMark } from '../src/folders.ts';
import { scopePaths } from '../src/local-scope.ts';
import { giveFolder } from './start-checks.ts';

const token = 't'.repeat(40);
const key = 'lk_' + '5'.repeat(32);
const task = bridgeTask.parse({
  task_id: 'tsk_blocked', agent: { id: 'agt_mine', name: '助理', system_prompt: '', model: { engine: 'claude', model: '' } },
  prompt: '整理需求', context: [], action_level: 'A0', data_level: 'internal', allowed_accounts: ['personal', 'company'],
  local: true, local_key: key, local_agent: 'personal', conversation_id: 'msg_blocked',
});
const made: string[] = [];
afterAll(async () => { for (const dir of made) await rm(dir, { recursive: true, force: true }); });

async function machine() {
  const [outer, inner] = ['outer' + randomBytes(8).toString('hex'), 'inner' + randomBytes(8).toString('hex')];
  const base = join(tmpdir(), outer);
  const [home, temp] = [join(base, 'home'), join(base, inner)];
  made.push(base);
  for (const folder of [home, temp]) await mkdir(folder, { recursive: true });
  const { root, cwd } = scopePaths({ key }, { dataRoot: join(home, '.brain-ripple'), workRoot: join(temp, 'brain-ripple-conversations') });
  await mkdir(cwd, { recursive: true });
  return { names: [outer, inner], home, temp, root, cwd };
}
type Machine = Awaited<ReturnType<typeof machine>>;

/** The real Bridge gets this one task and is told to stop once it has reported how the task ended. */
async function runTask(mac: Machine, args: readonly string[] = ['--desktop-status']) {
  const requests: string[] = [];
  let given = false;
  let done: ReturnType<typeof completeRequest.parse> | undefined;
  let stop = () => { /* set below */ };
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      requests.push([request.method, request.url, JSON.stringify(request.rawHeaders), body].join('\n'));
      const send = (code: number, value?: unknown) => response.writeHead(code, { 'content-type': 'application/json' })
        .end(value === undefined ? undefined : JSON.stringify(value));
      if (request.url === bridgePaths.heartbeat) send(200, { cancel_task_ids: [], approvals: [], local_key: key });
      else if (request.url === bridgePaths.claim) {
        if (given) setTimeout(() => { send(200, { task: null }); }, 100);
        else { given = true; send(200, { task }); }
      } else if (request.url === bridgePaths.complete(task.task_id)) {
        done = completeRequest.parse(JSON.parse(body));
        send(204);
        stop();
      } else if (request.url?.startsWith('/api/bridge/tasks/')) send(200, { results: [] });
      else send(404, { error: { code: 'NOT_FOUND', message: 'x', retryable: false } });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'cli.ts'),
    '--api', origin, '--web', origin, '--token-stdin', '--fake-engines', '', ...args],
  { env: { PATH: process.env['PATH'] ?? '', HOME: mac.home, TMPDIR: mac.temp }, stdio: ['pipe', 'pipe', 'pipe'] });
  stop = () => { child.kill('SIGTERM'); };
  const said = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (text: string) => { said.stdout += text; });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { said.stderr += text; });
  child.stdin.on('error', () => undefined);
  child.stdin.write(token + '\n\n\n');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 30_000);
    child.once('close', () => { clearTimeout(timer); resolve(); });
  });
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  // Only after the report is there: before it, no request could hold the place.
  if (!done) throw new Error('the task was not reported: ' + said.stderr.slice(-2000));
  return { ...said, requests, done };
}
/** What the desktop app is told of working folders. */
const toldApp = (stdout: string) => stdout.split('\n').filter(line => line.startsWith('BRIDGE_STATUS '))
  .map(line => JSON.parse(line.slice('BRIDGE_STATUS '.length)) as { blocked_folder?: unknown }).filter(line => 'blocked_folder' in line);
const withName = (requests: readonly string[], names: readonly string[]) => requests.filter(request => names.some(name => request.includes(name)));

it.each([
  ['a .git in the working folder', '有 `.git`', async (mac: Machine) => {
    await mkdir(join(mac.cwd, '.git'));
    return { why: 'git', path: await realpath(mac.cwd) };
  }],
  ['a .git above the working folder', '有 `.git`', async (mac: Machine) => {
    await mkdir(join(mac.temp, '.git'));
    return { why: 'git', path: await realpath(mac.temp) };
  }],
  ['a HEAD in the working folder', '有叫 `HEAD` 的檔案或資料夾', async (mac: Machine) => {
    await writeFile(join(mac.cwd, 'HEAD'), 'x');
    return { why: 'head', path: await realpath(mac.cwd) };
  }],
  ['an authorized folder around the working folder', '授權資料夾「given」包住了', async (mac: Machine) => {
    await giveFolder(mac.root, mac.temp, pairingMark(token));
    return { why: 'authorized', path: mac.temp };
  }],
])('%s: the service gets the reason, and only the desktop app gets the place', async (_what, reason, putInTheWay) => {
  const mac = await machine();
  const place = await putInTheWay(mac);
  const { done, requests, stdout, stderr } = await runTask(mac);
  expect(done, stderr).toMatchObject({ status: 'failed', error_kind: 'blocked' });
  expect(done.text).toContain(reason);
  expect(withName(requests, mac.names)).toEqual([]);
  expect(toldApp(stdout), stderr).toEqual([{ blocked_folder: place }]);
}, 40_000);

it('without the desktop app the place is in the terminal only', async () => {
  const mac = await machine();
  await mkdir(join(mac.temp, '.git'));
  const { done, requests, stdout, stderr } = await runTask(mac, []);
  expect(done, stderr).toMatchObject({ status: 'failed', error_kind: 'blocked' });
  expect(done.text).toContain('位置寫在那台 Mac 跑 Bridge 的終端機裡。');
  expect(withName(requests, mac.names)).toEqual([]);
  expect(stdout).not.toContain('blocked_folder');
  expect(stderr).toContain('git in ' + JSON.stringify(await realpath(mac.temp)));
}, 40_000);

it('with nothing in the way the task runs, and no request has a name of this Mac either', async () => {
  const mac = await machine();
  const { done, requests, stdout, stderr } = await runTask(mac);
  expect(done, stderr).toMatchObject({ status: 'succeeded' });
  expect(withName(requests, mac.names)).toEqual([]);
  expect(toldApp(stdout), stderr).toEqual([{ blocked_folder: null }]);
}, 40_000);
