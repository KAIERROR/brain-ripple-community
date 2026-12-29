// Waits until Docker answers. scripts/agents-e2e.sh runs it once before it starts the demo. It only asks questions: it
// does not start, stop or change anything. scripts/dev.mjs still makes its own check after it.
import { spawn } from 'node:child_process';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/** In milliseconds: the longest one `docker compose version` and one `docker info` may take, the pause between two
 *  questions, and the longest everything together may take. */
export const limits = { compose: 30_000, info: 10_000, pause: 2_000, total: 120_000 };

/** The Docker that scripts/dev.mjs uses on Linux. */
const linuxDocker = { ...process.env, DOCKER_CONTEXT: '', DOCKER_HOST: 'unix:///var/run/docker.sock' };

/** Asks docker once; what it prints is not shown. When the time is up, docker and every process it started are killed.
 *  The clock says whether it timed out, not the exit code: a stopped docker can end with the code of a failed one. */
function ask(args, limit, env) {
  const start = performance.now();
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: 'ignore', env, detached: true });
    const end = (result, status) => {
      clearTimeout(timer);
      const seconds = ((performance.now() - start) / 1000).toFixed(1);
      resolve({ ok: result === 'answered', text: `docker ${args.join(' ')} ${result} after ${seconds} s (exit code: ${status ?? 'none'}).` });
    };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* It ended just now. */ }
      child.unref();
      end('timed out');
    }, limit);
    child.once('error', () => { end('failed'); });
    child.once('exit', (status) => { end(status === 0 ? 'answered' : 'failed', status); });
  });
}

/** True when Docker answered in time. Prints every answer, and at the end how long it waited and how often it asked. */
export async function waitForDocker(print, { compose, info, pause, total } = limits, env = linuxDocker) {
  const start = performance.now();
  let asked = 0;
  let answer = await ask(['compose', 'version'], compose, env);
  print(answer.text);
  if (answer.ok) {
    do {
      if (asked) await sleep(pause);
      answer = await ask(['info'], info, env);
      asked += 1;
      print(answer.text);
      // Another question only when its full time still fits.
    } while (!answer.ok && performance.now() - start + pause + info <= total);
  }
  print(`Waited ${((performance.now() - start) / 1000).toFixed(1)} s for Docker, docker info asked: ${asked}.`);
  if (!answer.ok) {
    print(`The demo did not start.\nStart Docker locally and verify docker info before running dev:demo.\n${answer.text}`);
  }
  return answer.ok;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(await waitForDocker(console.log) ? 0 : 1);
