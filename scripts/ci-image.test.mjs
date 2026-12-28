import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';

const script = fileURLToPath(new URL('ci-image.sh', import.meta.url));
const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const digest = 'sha256:' + 'ab'.repeat(32);
const image = 'owner/name:v1.2@' + digest;
let folder;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'ci-image-')); });
afterEach(() => { rmSync(folder, { recursive: true }); });

/** Runs the script with a curl that only writes down what it was asked and ends with this status. Like the real one, it ends
 *  with 0 after "not found" (22) unless it was told to fail on it. */
function pick(curlStatus, ...args) {
  const log = join(folder, 'log');
  writeFileSync(log, '');
  writeFileSync(join(folder, 'curl'), `#!/bin/sh\nfail=\nfor last; do case "$last" in -f*|--fail) fail=1;; esac; done\necho "$last" >> "${log}"\n[ ${curlStatus} = 22 ] && [ -z "$fail" ] && exit 0\nexit ${curlStatus}\n`);
  chmodSync(join(folder, 'curl'), 0o755);
  const { status, stdout } = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: folder + ':' + process.env.PATH } });
  return { status, stdout, asked: readFileSync(log, 'utf8').trim() };
}

test('the mirror, when it has the digest', () => {
  expect(pick(0, image)).toEqual({ status: 0, stdout: `mirror.gcr.io/${image}\n`, asked: `https://mirror.gcr.io/v2/owner/name/manifests/${digest}` });
});

test('Docker Hub, when the mirror does not have it or does not answer', () => {
  expect(pick(22, image)).toMatchObject({ status: 0, stdout: `${image}\n` });
  expect(pick(28, 'owner/name@' + digest)).toMatchObject({ status: 0, stdout: `owner/name@${digest}\n` });
});

test.each([
  ['no image', []],
  ['only a tag', ['owner/name:v1.2']],
  ['a short digest', ['owner/name@sha256:abcd']],
  ['another registry', ['example.com/owner/name@' + digest]],
  ['another registry with one name', ['example.com/name@' + digest]],
  ['the mirror already in front', ['mirror.gcr.io/owner/name@' + digest]],
  ['more than the image', [image + ' --more']],
])('refuses %s, and asks nobody', (_, args) => {
  expect(pick(0, ...args)).toEqual({ status: 2, stdout: '', asked: '' });
});

test('every image of the workflows and of docker-compose.yml is pinned by digest and goes through the script', () => {
  const names = readdirSync(new URL('../.github/workflows/', import.meta.url)).sort();
  const workflows = Object.fromEntries(names.map((name) => [name, read('.github/workflows/' + name)]));
  const all = Object.values(workflows).join('\n');
  // The two pins are lines of ci.yml; the other workflows read them from there. No other line names an image.
  const pins = Object.fromEntries([...workflows['ci.yml'].matchAll(/^ {2}([A-Z]+_IMAGE): (.+)$/gm)].map(([, name, value]) => [name, value]));
  expect(Object.keys(pins)).toEqual(['OPENFGA_IMAGE', 'POSTGRES_IMAGE']);
  for (const value of Object.values(pins)) expect(value).toMatch(/^[a-z0-9_-]+\/[a-z0-9._-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/);
  expect(all.match(/\S+@sha256:[0-9a-f]+/g)).toEqual(Object.values(pins));
  expect(all).not.toMatch(/mirror\.gcr\.io|docker\.io|docker pull/);
  // A service container: its image is what an earlier job got from the script.
  const services = names.flatMap((name) => [...workflows[name].matchAll(/^ +image: (.+)$/gm)].map((match) => name + ' ' + match[1]));
  expect(services).toEqual([
    'ci.yml ${{ needs.images.outputs.postgres }}',
    'ci.yml ${{ needs.images.outputs.postgres }}',
    'csp-firefox.yml ${{ needs.images.outputs.postgres }}',
    'flaky.yml ${{ needs.repeat-plan.outputs.postgres }}',
    'mutations.yml ${{ needs.plan.outputs.postgres }}',
    'nightly.yml ${{ needs.images.outputs.postgres }}',
  ]);
  // A container that a step starts: the step asks the script, and starts what it answered.
  const asks = names.map((name) => [name, (workflows[name].match(/="\$\(bash scripts\/ci-image\.sh "/g) ?? []).length]);
  expect(asks).toEqual([
    ['bridge-sandbox-macos.yml', 0], ['ci.yml', 4], ['csp-firefox.yml', 1], ['flaky.yml', 2], ['listed-checks.yml', 0], ['macos.yml', 0], ['mutations.yml', 2], ['nightly.yml', 3],
  ]);
  expect(all.match(/"\$\w+" (?:migrate|run)$/gm)).toEqual(Array(3).fill(['"$image" migrate', '"$image" run']).flat());
  // docker-compose.yml: the same pins, unless CI names the place.
  const compose = [...read('docker-compose.yml').matchAll(/^ +image: (.+)$/gm)].map((match) => match[1]);
  expect(compose).toEqual([`\${OPENFGA_IMAGE:-${pins.OPENFGA_IMAGE}}`, `\${POSTGRES_IMAGE:-${pins.POSTGRES_IMAGE}}`, `\${POSTGRES_IMAGE:-${pins.POSTGRES_IMAGE}}`]);
  for (const name of ['ci.yml', 'nightly.yml']) {
    expect(workflows[name]).toContain('echo "OPENFGA_IMAGE=$openfga" >> "$GITHUB_ENV"\n          echo "POSTGRES_IMAGE=$postgres" >> "$GITHUB_ENV"\n');
  }
  // The OpenFGA command line tool, which a script starts: on CI it takes the script's answer, elsewhere the pin itself.
  const fga = read('scripts/fga-model-test.mjs');
  expect(fga).toContain('if (!process.env.CI) return FGA_CLI_IMAGE;');
  expect(fga).toContain('const image = imageSource();');
  expect(fga).toContain("'-w', '/repo', image, 'model'");
  // The jobs that hand the choice on: what they hand on is what the script answered.
  for (const name of ['ci.yml', 'csp-firefox.yml', 'flaky.yml', 'mutations.yml', 'nightly.yml']) {
    expect(workflows[name]).toMatch(/image="\$\(bash scripts\/ci-image\.sh "[^\n]+"\n {10}echo "postgres=\$image" >> "\$GITHUB_OUTPUT"\n/);
  }
  for (const name of ['ci.yml', 'csp-firefox.yml', 'nightly.yml']) expect(workflows[name]).toContain('postgres: ${{ steps.pick.outputs.postgres }}');
  for (const name of ['flaky.yml', 'mutations.yml']) expect(workflows[name]).toContain('postgres: ${{ steps.images.outputs.postgres }}');
  expect(fga).toContain("spawnSync('bash', [path.join(root, 'scripts/ci-image.sh'), FGA_CLI_IMAGE]");
  expect(fga).toContain("const answer = picked.status === 0 ? picked.stdout.trim() : '';");
  expect(fga).toContain('return answer === `mirror.gcr.io/${FGA_CLI_IMAGE}` ? answer : FGA_CLI_IMAGE;');
  expect(fga).toContain('= runFile(file, docker, image);');
  // A change to the script alone also runs the Firefox workflow, before and after it is merged.
  expect(workflows['csp-firefox.yml'].split('\npermissions:')[0].match(/scripts\/ci-image\.sh/g)).toHaveLength(2);
});
