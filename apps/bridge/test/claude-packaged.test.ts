import { spawn, execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseVersion, requiredClaudeCode } from '../src/claude-exec.ts';
import { slowCli } from './slow-cli.ts';

const run = promisify(execFile);
const bundler = fileURLToPath(new URL('../../desktop/scripts/bundle-bridge.mjs', import.meta.url));
let dir = '';

beforeAll(async () => {
  // Under the system temp folder: no node_modules in any folder above, like Contents/Resources/bridge in the app.
  dir = await mkdtemp(join(tmpdir(), 's6p50-'));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Claude Code detection in the packaged Bridge', () => {
  it('the required version is the one the pinned Agent SDK bundles', async () => {
    // Tests run inside the workspace, so the SDK's own manifest is readable here (not in the app).
    const entry = fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
    const manifest = JSON.parse(await readFile(join(dirname(entry), 'package.json'), 'utf8')) as { claudeCodeVersion?: string };
    expect(parseVersion(manifest.claudeCodeVersion ?? '')).toEqual(requiredClaudeCode);
  });

  it('the bundled bridge.mjs, with no node_modules beside it, finds a signed-in claude on PATH', async () => {
    const bundle = join(dir, 'bundle');
    await run(process.execPath, [bundler, bundle], { timeout: 120_000 });
    const bin = join(dir, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'claude'), '#!/bin/sh\n'
      + 'if [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
      + 'if [ "$1" = "auth" ]; then echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'; exit 0; fi\n'
      + 'exit 1\n');
    await chmod(join(bin, 'claude'), 0o755);
    const token = join(dir, 'token');
    await writeFile(token, 'x'.repeat(40), { mode: 0o600 });
    const child = spawn(process.execPath, [join(bundle, 'bridge.mjs'), '--token-file', token, '--api', 'http://127.0.0.1:9',
      '--detect-timeout-ms', String(slowCli.detectTimeoutMs)], {
      cwd: dir, env: { PATH: bin + ':/usr/bin:/bin', HOME: dir, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const detected = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => { resolve('timeout'); }, 30_000);
      const read = (chunk: Buffer) => {
        log += String(chunk);
        const line = /可用的本機 AI：[^\n]*|目前沒有可用的本機 AI/.exec(log)?.[0];
        if (line) { clearTimeout(timer); resolve(line); }
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('exit', () => { clearTimeout(timer); resolve('exited: ' + log.slice(-300)); });
    });
    child.kill('SIGTERM');
    expect(detected).toMatch(/^可用的本機 AI：.*claude（個人）/);
  }, 180_000);
});
