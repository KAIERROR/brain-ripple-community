import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';

const script = fileURLToPath(new URL('install-browser.sh', import.meta.url));
const workflow = (name) => readFileSync(new URL('../.github/workflows/' + name, import.meta.url), 'utf8');
let folder;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'install-browser-')); });
afterEach(() => { rmSync(folder, { recursive: true }); });

// Every command that could change this machine, as a script that only writes down what it was asked. `at` is the folder.
const fakes = {
  sudo: `[ "$1" = pkill ] || echo "sudo $*" >> "$at/calls"
AS_ROOT=1 exec "$@"`,
  // Ends with the next planned status: 124 is what timeout returns when the time is up.
  timeout: `[ -n "\${AS_ROOT:-}" ] || { echo "timeout $*" >> "$at/calls"; exit 1; }
case "$*" in *' apt-get update') kind=reads ;; *) kind=downloads ;; esac
echo >> "$at/$kind"
status="$(sed -n "$(grep -c '' "$at/$kind")p" "$at/planned-$kind")"
exit "\${status:-0}"`,
  // Only a call without a limit gets here.
  'apt-get': 'echo "apt-get $*" >> "$at/calls"',
  ps: 'cat "$at"/processes/* 2>/dev/null | tee "$at/shown"',
  // Knows only the processes of the install below. They do not listen to TERM, so each stop goes all the way to KILL. A
  // process old enough to be stopped was there when ps looked a moment earlier, so one that ps did not show is left alone.
  pkill: `signal=TERM older=0 full='' exact='' pattern=''
while [ $# -gt 0 ]; do
  case "$1" in
    --version) echo 'pkill from procps-ng 4.0.4'; exit ;;
    -0 | -TERM | -KILL) signal="\${1#-}" ;;
    --older) [ ! -e "$at/old-pkill" ] || exit 2; shift; older="$1" ;;
    -fx) full=1 exact=1 ;;
    -f) full=1 ;;
    -x) exact=1 ;;
    -*) exit 2 ;;
    *) pattern="$1" ;;
  esac
  shift
done
[ -z "$exact" ] || pattern="^($pattern)$"
[ "$signal" != TERM ] || echo >> "$at/polls"
found=1
for process in "$at"/processes/*; do
  read -r age line 2>/dev/null < "$process" || continue
  [ "$signal" = 0 ] || grep -qxF -- "$age $line" "$at/shown" || continue
  [ -n "$full" ] || line="\${line%% *}"
  [ -n "\${AS_ROOT:-}" ] && [ "$age" -ge "$older" ] && [[ "$line" =~ $pattern ]] || continue
  found=0
  [ "$signal" != 0 ] || continue
  echo "$signal $line" >> "$at/stopped"
  [ "$signal" = TERM ] || rm -f "$process"
done
exit "$found"`,
  // The pauses of the loop take no time. Those of the part that looks for a stuck read are short, so it cannot spin.
  sleep: `case "$1" in 5 | 10) ;; *) echo "sleep $1" >> "$at/calls"; exit ;; esac
[ "$1" = 5 ] || echo "sleep $1" >> "$at/stopped"
exec /bin/sleep 0.05`,
  // An install with processes goes on until they are stopped, or were looked at often enough, or for a few seconds.
  pnpm: `echo "pnpm $*" >> "$at/calls"
case "$*" in *' install-deps '*) cat "$at/missing"; exit 1 ;; esac
attempt="$(grep -c -- --with-deps "$at/calls")"
cp "$at"/running/* "$at/processes/" 2>/dev/null
for _ in $(seq "$([ "$attempt" = 3 ] && echo 30 || echo 60)"); do
  [ -n "$(ls "$at/processes")" ] && [ "$(grep -c '' "$at/polls")" -lt "$(cat "$at/enough")" ] || break
  /bin/sleep 0.05
done
rm -f "$at"/processes/*
[ "$attempt" -gt "$(cat "$at/failures")" ]`,
};
const packages = 'Missing system dependencies (2):\n  libnss3\n  libstdc++6\n';
const servers = 'http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttp://archive.ubuntu.com/ubuntu/\tpriority:2\n';

/**
 * Runs the script with the fakes above, and never as if on the machine these tests run on.
 * runner: RUNNER_ENVIRONMENT, not set by default. mirrors: the list of package servers, null for no such file.
 * reads, downloads: how the limited commands end, in order. running: what each install has running, as "seconds command".
 */
function run({ failures = 0, runner, mirrors = servers, reads = [], downloads = [], missing = packages, running = [],
  enough = 9999, oldPkill = false }, ...args) {
  rmSync(folder, { recursive: true });
  for (const name of ['', 'bin', 'processes', 'running']) mkdirSync(join(folder, name));
  const put = (name, text, mode) => writeFileSync(join(folder, name), text, { mode });
  const get = (name) => readFileSync(join(folder, name), 'utf8').replaceAll(folder, '');
  const lines = (name) => get(name).split('\n').slice(0, -1);
  for (const [name, body] of Object.entries(fakes)) put(join('bin', name), `#!/usr/bin/env bash\nat='${folder}'\n${body}\n`, 0o755);
  for (const name of ['calls', 'reads', 'downloads', 'polls', 'shown', 'stopped']) put(name, '');
  for (const [name, value] of Object.entries({ failures, enough, missing })) put(name, String(value));
  put('planned-reads', reads.join('\n') + '\n');
  put('planned-downloads', downloads.join('\n') + '\n');
  running.forEach((line, index) => put(join('running', String(index)), line + '\n'));
  if (mirrors !== null) put('apt-mirrors.txt', mirrors);
  if (oldPkill) put('old-pkill', '');
  const env = { ...process.env, PATH: join(folder, 'bin') + ':' + process.env.PATH, APT_MIRRORS: join(folder, 'apt-mirrors.txt') };
  delete env.RUNNER_ENVIRONMENT;
  if (runner !== undefined) env.RUNNER_ENVIRONMENT = runner;
  // A file and not a pipe: a process left behind would keep a pipe open, and this call would wait for it. The script gets
  // a process group of its own, so that whatever is left of it afterwards can be found and stopped.
  const output = openSync(join(folder, 'output'), 'w');
  const { status, pid, error } = spawnSync('bash', [script, ...args], { env, detached: true, stdio: ['ignore', output, output] });
  closeSync(output);
  if (error) throw error;
  let left = true;
  try { process.kill(-pid, 'SIGKILL'); } catch { left = false; }
  return { status, left, calls: lines('calls'), stopped: lines('stopped'), polls: lines('polls').length, output: get('output'),
    mirrors: mirrors === null ? null : get('apt-mirrors.txt') };
}

/** An install that fails this many times, on a machine that is not GitHub's. */
function install(failures, ...args) {
  const { status, calls } = run({ failures }, ...args);
  return { status, calls };
}
const call = 'pnpm --filter @brain-ripple/web exec playwright install --with-deps chromium';

test('installs once when it works', () => {
  expect(install(0)).toEqual({ status: 0, calls: [call] });
});

test('installs the browser it is given', () => {
  expect(install(0, 'firefox')).toEqual({ status: 0, calls: [call.replace('chromium', 'firefox')] });
});

test('tries again after a pause when the install fails', () => {
  expect(install(1)).toEqual({ status: 0, calls: [call, 'sleep 15', call] });
  expect(install(2)).toEqual({ status: 0, calls: [call, 'sleep 15', call, 'sleep 45', call] });
});

test('fails after the third time', () => {
  expect(install(9)).toEqual({ status: 1, calls: [call, 'sleep 15', call, 'sleep 45', call] });
});

const github = { runner: 'github-hosted' };
const read = (limit) => `sudo timeout --kill-after=10 ${limit} apt-get update`;
const list = 'pnpm --filter @brain-ripple/web exec playwright install-deps --dry-run chromium';
const download = (limit) =>
  `sudo timeout --kill-after=10 ${limit} apt-get install -y --no-install-recommends --download-only -- libnss3 libstdc++6`;
const change = String.raw`sudo sed -i -E /azure\.archive/s/priority:1$/priority:9/ /apt-mirrors.txt`;
const asking = 'Asking the other package servers first.';

test('on a GitHub machine, fetches the packages first with a limit and installs without one', () => {
  const result = run(github);
  expect(result).toMatchObject({ status: 0, calls: [read(60), list, download(60), call], mirrors: servers });
  expect(result.output).toContain('RUNNER_ENVIRONMENT=github-hosted, pkill from procps-ng 4.0.4\n');
  expect(result.output).toMatch(/^Fetched the packages ahead in \d+ seconds\.$/m);
  expect(result.output).not.toContain(asking);
});

test('downloads again from the other servers when the first download takes too long', () => {
  const result = run({ ...github, downloads: [124] });
  expect(result).toMatchObject({ status: 0, calls: [read(60), list, download(60), change, download(120), call],
    mirrors: servers.replace('priority:1', 'priority:9') });
  expect(result.output).toContain(asking);
});

test('reads the package lists again from the other servers when the first read takes too long', () => {
  expect(run({ ...github, reads: [124] })).toMatchObject({ status: 0, calls: [read(60), change, read(120), list, download(60), call],
    mirrors: servers.replace('priority:1', 'priority:9') });
  // The order of the servers changes once.
  expect(run({ ...github, reads: [124], downloads: [124] }).calls)
    .toEqual([read(60), change, read(120), list, download(60), download(120), call]);
});

test('does not say that it asks other servers when it changed nothing', () => {
  const mirrors = 'http://archive.ubuntu.com/ubuntu/\tpriority:1\n';
  const result = run({ ...github, mirrors, reads: [124] });
  expect(result).toMatchObject({ status: 0, calls: [read(60), read(120), list, download(60), call], mirrors });
  expect(result.output).not.toContain(asking);
});

test('installs as before when nothing could be fetched first, and still fails after the third time', () => {
  const unread = run({ ...github, reads: [124, 124], failures: 9 });
  expect(unread).toMatchObject({ status: 1, calls: [read(60), change, read(120), call, 'sleep 15', call, 'sleep 45', call] });
  expect(unread.output).toMatch(/^Did not fetch all packages ahead \(\d+ seconds\), the install fetches what is missing\.$/m);
  expect(run({ ...github, downloads: [100, 100] }))
    .toMatchObject({ status: 0, calls: [read(60), list, download(60), change, download(120), call] });
  expect(run({ ...github, missing: 'All system dependencies are installed.\n' })).toMatchObject({ status: 0, calls: [read(60), list, call] });
});

test('passes only package names on to apt', () => {
  const missing = '  before\n' + packages + ['  --reinstall', '  -oDebug=1', '  two names', '  $(id)', '  ../file', '  name=1', 'unindented', '']
    .join('\n');
  expect(run({ ...github, missing }).calls).toEqual([read(60), list, download(60), call]);
});

test('runs nothing as root on any other machine', () => {
  const plain = { status: 0, calls: [call], polls: 0, mirrors: servers };
  expect(run({})).toMatchObject(plain);
  expect(run({ runner: '' })).toMatchObject(plain);
  expect(run({ runner: 'self-hosted' })).toMatchObject(plain);
  expect(run({ ...github, mirrors: null })).toMatchObject({ ...plain, mirrors: null });
});

const stuck = { ...github, running: ['200 apt-get update'] };
const stop = ['TERM apt-get update', 'sleep 10', 'KILL apt-get update'];
const stopped = 'Stopped reading the package lists after 200 seconds.\n';

test('stops a stuck read of the package lists, at most twice', () => {
  const result = run({ ...stuck, failures: 2 });
  expect(result.stopped).toEqual([...stop, ...stop]);
  expect(result).toMatchObject({ status: 0, left: false,
    calls: [read(60), list, download(60), call, 'sleep 15', call, 'sleep 45', call] });
  expect(result.output.split(stopped)).toHaveLength(3);
});

test('still fails after the third time when it stopped a stuck read', () => {
  expect(run({ ...stuck, failures: 9 })).toMatchObject({ status: 1, stopped: [...stop, ...stop], left: false });
});

test('never stops an install, or a read that began a short time ago', () => {
  const both = 'apt-get update&& apt-get install -y --no-install-recommends libnss3';
  const result = run({ ...github, enough: 3, running: [`900 sudo -- sh -c ${both}`, `900 sh -c ${both}`,
    '900 apt-get install -y --no-install-recommends libnss3', '900 /usr/bin/dpkg --configure --pending', '179 apt-get update'] });
  expect(result).toMatchObject({ status: 0, stopped: [], left: false });
  expect(result.polls).toBeGreaterThanOrEqual(3);
});

test('stops nothing when pkill does not know the age of a process', () => {
  const result = run({ ...stuck, enough: 1, oldPkill: true });
  expect(result).toMatchObject({ status: 0, stopped: [], polls: 0 });
  expect(result.output).toContain('This pkill does not take --older, so nothing stops a slow read of the package lists.\n');
});

test('every workflow installs the browser with this script, and runs nothing else again', () => {
  const ci = workflow('ci.yml');
  const mutations = workflow('mutations.yml');
  expect(ci.match(/run: bash scripts\/install-browser\.sh$/gm)).toHaveLength(2);
  expect(mutations.match(/run: bash scripts\/install-browser\.sh$/gm)).toHaveLength(1);
  const firefox = workflow('csp-firefox.yml');
  expect(firefox.match(/run: bash scripts\/install-browser\.sh firefox$/gm)).toHaveLength(1);
  expect(workflow('nightly.yml').match(/run: bash scripts\/install-browser\.sh$/gm)).toHaveLength(2);
  expect(workflow('flaky.yml').match(/run: bash scripts\/install-browser\.sh$/gm)).toHaveLength(1);
  // Only the tests above may name another file.
  const every = readdirSync(new URL('../.github/workflows/', import.meta.url)).map((name) => workflow(name)).join('\n');
  expect(every).not.toMatch(/playwright install|--retries=|--retry/);
  expect(every).not.toContain('APT_MIRRORS');
});
