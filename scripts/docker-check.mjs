// The Docker check that `pnpm dev:up` and `pnpm dev:demo` make before they start a container (scripts/dev.mjs).
import { spawnSync } from 'node:child_process';

/** Throws unless `docker info` ends with exit code 0. The message says whether the command ran out of time or failed,
 *  after how many seconds, and its exit code: none when it has no exit code, for example because there is no such
 *  program. What docker itself prints is not shown. `timeout` is in milliseconds. */
export function checkDocker(docker, env, timeout, command) {
  const start = Date.now();
  const { status, error } = spawnSync(docker, ['info'], { stdio: 'ignore', timeout, env });
  if (status === 0) return;
  const result = error?.code === 'ETIMEDOUT' ? 'timed out' : 'failed';
  const seconds = ((Date.now() - start) / 1000).toFixed(1);
  throw new Error(`Start Docker locally and verify docker info before running ${command}.\n`
    + `docker info ${result} after ${seconds} s (exit code: ${status ?? 'none'}).`);
}
