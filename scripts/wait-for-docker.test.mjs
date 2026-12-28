import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { limits, waitForDocker } from './wait-for-docker.mjs';

let folder;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'wait-for-docker-')); writeFileSync(join(folder, 'calls'), ''); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

function program(name, body) {
  writeFileSync(join(folder, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(folder, name), 0o755);
}

/** A docker that writes down every question and the Docker it is for, prints a line, then runs `info` for `docker info`
 *  ($n: how many of those there were) or `compose` for `docker compose`. */
function fakeDocker(info, compose = 'exit 0') {
  program('docker', `echo "$* host=$DOCKER_HOST context=$DOCKER_CONTEXT" >> "${folder}/calls"
echo 'fixture output'
case "$1" in
info) n=$(grep -c '^info' "${folder}/calls"); ${info} ;;
compose) ${compose} ;;
esac`);
}
const env = () => ({ PATH: `${folder}:${process.env.PATH}` });
const calls = (name) => readFileSync(join(folder, 'calls'), 'utf8').split('\n').filter((line) => line.startsWith(name));

/** Waits with these limits; the seconds that it prints become N. */
async function wait(times) {
  const lines = [];
  const ok = await waitForDocker((line) => lines.push(line.replace(/\d+\.\d s/g, 'N s')), times, env());
  return { ok, lines };
}
const composeAnswered = 'docker compose version answered after N s (exit code: 0).';
const didNotStart = 'The demo did not start.\nStart Docker locally and verify docker info before running dev:demo.\n';

describe('waiting for Docker before the demo starts', () => {
  it('asks once when Docker answers, and says how long it waited', async () => {
    fakeDocker('exit 0');
    expect(await wait({ compose: 10_000, info: 10_000, pause: 100, total: 20_000 })).toEqual({ ok: true, lines: [
      composeAnswered,
      'docker info answered after N s (exit code: 0).',
      'Waited N s for Docker, docker info asked: 1.',
    ] });
  });

  it('asks again when Docker did not answer in time, and says so when it answers later', async () => {
    fakeDocker('[ "$n" -gt 1 ] || exec sleep 15');
    expect(await wait({ compose: 10_000, info: 2_000, pause: 100, total: 16_000 })).toEqual({ ok: true, lines: [
      composeAnswered,
      'docker info timed out after N s (exit code: none).',
      'docker info answered after N s (exit code: 0).',
      'Waited N s for Docker, docker info asked: 2.',
    ] });
  });

  it('stops within the limit for everything when Docker never answers', async () => {
    // It answers the ninth question, which does not fit in the limit.
    fakeDocker('[ "$n" -gt 8 ] || exec sleep 15');
    const { ok, lines } = await wait({ compose: 10_000, info: 300, pause: 100, total: 1_500 });
    expect(ok).toBe(false);
    expect(calls('info').length).toBeLessThanOrEqual(4);
    expect(lines.at(-1)).toBe(`${didNotStart}docker info timed out after N s (exit code: none).`);
    expect(lines.at(-2)).toMatch(/^Waited N s for Docker, docker info asked: [1-4]\.$/);
  });

  it('says that docker info failed when Docker answers with an error', async () => {
    fakeDocker('exit 1');
    const { ok, lines } = await wait({ compose: 10_000, info: 5_000, pause: 100, total: 5_500 });
    expect(ok).toBe(false);
    expect(lines[1]).toBe('docker info failed after N s (exit code: 1).');
    expect(lines.at(-1)).toBe(`${didNotStart}docker info failed after N s (exit code: 1).`);
  });

  it('ends a docker info that does not stop when asked to, with everything it started', async () => {
    // Both the program and its child ignore the request to stop. The child writes for 10 seconds.
    fakeDocker(`trap '' TERM
(i=0; while [ "$i" -lt 100 ]; do echo x >> "${folder}/beat"; sleep 0.1; i=$((i + 1)); done) & wait`);
    const { ok, lines } = await wait({ compose: 10_000, info: 3_000, pause: 100, total: 3_000 });
    expect(ok).toBe(false);
    expect(lines[1]).toBe('docker info timed out after N s (exit code: none).');
    await sleep(300);
    const { size } = statSync(join(folder, 'beat'));
    await sleep(1_000);
    expect(statSync(join(folder, 'beat')).size).toBe(size);
  });

  it('stops when docker compose version takes too long', async () => {
    fakeDocker('exit 0', 'exec sleep 15');
    expect(await wait({ compose: 300, info: 10_000, pause: 100, total: 20_000 })).toEqual({ ok: false, lines: [
      'docker compose version timed out after N s (exit code: none).',
      'Waited N s for Docker, docker info asked: 0.',
      `${didNotStart}docker compose version timed out after N s (exit code: none).`,
    ] });
    expect(calls('info')).toEqual([]);
  });

  it('gives one docker info 10 seconds and everything together 120 seconds', () => {
    expect(limits).toEqual({ compose: 30_000, info: 10_000, pause: 2_000, total: 120_000 });
  });
});

describe('scripts/agents-e2e.sh', () => {
  /** Runs the script with a pnpm that does `demo` for dev:demo, and a curl that finds the demo once dev:demo has run. */
  function agentsE2e(demo, curl = `grep -q '^pnpm dev:demo' "${folder}/calls"`) {
    program('pnpm', `echo "pnpm $*" >> "${folder}/calls"\n[ "$1" != dev:demo ] || ${demo}`);
    program('curl', curl);
    // A Mac has no setsid.
    if (!existsSync('/usr/bin/setsid')) program('setsid', `exec perl -e 'use POSIX; POSIX::setsid(); exec @ARGV' "$@"`);
    const { status, stdout, stderr } = spawnSync('bash', [fileURLToPath(new URL('agents-e2e.sh', import.meta.url))], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8',
      env: { ...env(), HOME: folder, API_PORT: '4311', WEB_PORT: '5184' },
    });
    return { status, text: stdout + stderr };
  }
  // Where Docker Desktop is installed, scripts/dev.mjs uses that and not the stand-in, so there only its check runs.
  const demoUntilItsCheck = existsSync('/Applications/Docker.app')
    ? `exec env DOCKER_CONTEXT= DOCKER_HOST=unix:///var/run/docker.sock node --input-type=module -e "
import { checkDocker } from './scripts/docker-check.mjs'; checkDocker('docker', process.env, 10000, 'dev:demo');"`
    : 'exec node scripts/dev.mjs demo';
  const tests = 'pnpm --filter @brain-ripple/web e2e agents.spec.ts --workers=1 --reporter=list';

  it('starts the demo and runs the tests once after Docker answered', () => {
    fakeDocker('exit 0');
    const { status, text } = agentsE2e('exec sleep 15');
    expect(status, text).toBe(0);
    expect(calls('pnpm')).toEqual(['pnpm dev:demo', tests]);
    expect(text).toMatch(/^Waited \d+\.\d s for Docker, docker info asked: 1\.$/m);
  });

  it('starts nothing and fails when Docker does not answer', () => {
    fakeDocker('exit 0', 'exit 1');
    const { status, text } = agentsE2e('exec sleep 15');
    expect(status, text).toBe(1);
    expect(calls('pnpm')).toEqual([]);
    expect(text).toContain(didNotStart);
  });

  it('runs no test and fails when Docker answered once and then stopped answering', () => {
    fakeDocker('[ "$n" -le 1 ]');
    const { status, text } = agentsE2e(demoUntilItsCheck, 'exit 1');
    expect(status, text).toBe(1);
    expect(calls('pnpm')).toEqual(['pnpm dev:demo']);
    expect(text).toMatch(/^Waited \d+\.\d s for Docker, docker info asked: 1\.$/m);
    expect(text).toMatch(/^docker info failed after \d+\.\d s \(exit code: 1\)\.$/m);
    // Both checks ask the same Docker.
    expect(calls('info')).toEqual(Array(2).fill('info host=unix:///var/run/docker.sock context='));
  });
});
