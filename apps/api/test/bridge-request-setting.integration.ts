import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to the local migrated database');

/** Runs src/server.ts until it has written its BRIDGE_REQUEST_LIMIT line, or ends by itself, or 60 seconds are over. */
function startServer(setting: string | undefined) {
  return new Promise<{ code: number | null; line: string | undefined; stderr: string }>((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, DATABASE_URL: url, BETTER_AUTH_SECRET: randomBytes(24).toString('hex'), API_PORT: '4541', WEB_PORT: '4542',
      SCHEDULER: 'off', AUTHZ_MODE: 'none', OPENFGA_API_URL: '', BRIDGE_REQUEST_LIMIT: setting,
    };
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
      cwd: new URL('..', import.meta.url), env, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    const lineOf = () => /^\[bridge\] BRIDGE_REQUEST_LIMIT is (.*)\n/m.exec(stderr)?.[1];
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (lineOf() !== undefined) child.kill();
    });
    const timer = setTimeout(() => { child.kill(); }, 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, line: lineOf(), stderr });
    });
  });
}

void test('the server says at its start whether the request limit of a Bridge is on', async () => {
  const on = await startServer('on');
  assert.equal(on.line, 'on: one Bridge may have 32 requests with content at the same time', on.stderr);
  for (const setting of [undefined, '', 'off']) {
    const off = await startServer(setting);
    assert.equal(off.line, 'off', off.stderr);
  }
});

void test('the server does not start with a BRIDGE_REQUEST_LIMIT it cannot read', async () => {
  const run = await startServer('32');
  assert.equal(run.line, undefined, run.stderr);
  assert.ok(run.code !== null && run.code !== 0, 'it ended by itself with an error: ' + run.stderr);
  assert.match(run.stderr, /BRIDGE_REQUEST_LIMIT must be on or off/);
});
