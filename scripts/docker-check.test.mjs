import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let folder;
beforeAll(() => { folder = mkdtempSync(join(tmpdir(), 'docker-check-')); });
afterAll(() => { rmSync(folder, { recursive: true, force: true }); });

/** A program that stands in for docker: it prints a line on both outputs, then runs `last`. */
function fakeDocker(name, last) {
  const file = join(folder, name);
  writeFileSync(file, `#!/bin/sh\necho "fixture output $FIXTURE_SETTING"\necho "fixture error $FIXTURE_SETTING" >&2\n${last}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** Everything a process prints that runs the check and reports its error the way scripts/dev.mjs does. */
function printed(docker, timeout) {
  const script = `import { checkDocker } from ${JSON.stringify(new URL('docker-check.mjs', import.meta.url).href)};
    try { checkDocker(process.argv[1], process.env, Number(process.argv[2]), 'dev:demo'); } catch (error) { console.error(error.message); }`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script, docker, String(timeout)],
    { encoding: 'utf8', env: { PATH: process.env.PATH, FIXTURE_SETTING: 'fixture-value' } });
  expect(status).toBe(0);
  return stdout + stderr;
}

const start = 'Start Docker locally and verify docker info before running dev:demo.\n';

describe('the Docker check of dev:up and dev:demo', () => {
  it('says that docker info timed out, and after how many seconds', () => {
    const text = printed(fakeDocker('slow', 'exec sleep 5'), 500);
    const seconds = /^docker info timed out after (\d+\.\d) s \(exit code: none\)\.\n$/.exec(text.slice(start.length))?.[1];
    expect(text.slice(0, start.length)).toBe(start);
    expect(Number(seconds), text).toBeGreaterThanOrEqual(0.5);
    expect(Number(seconds), text).toBeLessThan(5);
  });

  it('says that docker info failed, with its exit code and nothing docker printed', () => {
    const text = printed(fakeDocker('failing', 'exit 3'), 10000);
    expect(text.replace(/\d+\.\d s/, 'N s')).toBe(start + 'docker info failed after N s (exit code: 3).\n');
  });

  it('says that docker info failed without an exit code when there is no docker', () => {
    const text = printed(join(folder, 'missing'), 10000);
    expect(text.replace(/\d+\.\d s/, 'N s')).toBe(start + 'docker info failed after N s (exit code: none).\n');
  });

  it('prints nothing when docker info succeeds', () => {
    expect(printed(fakeDocker('working', 'exit 0'), 10000)).toBe('');
  });

  it('runs before dev:up and dev:demo with a limit of 10 seconds', () => {
    const dev = readFileSync(new URL('dev.mjs', import.meta.url), 'utf8');
    expect(dev).toContain('checkDocker(docker, dockerEnv(), 10000, command);');
    for (const command of ['dev:up', 'dev:demo']) expect(dev).toContain(`requireDocker('${command}');`);
  });
});
