#!/usr/bin/env node
// Runs every OpenFGA model test file (`*.fga.yaml`) with the pinned openfga/cli image (Apache-2.0).
// Usage: node scripts/fga-model-test.mjs [--min-checks N]   (needs Docker)
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FGA_CLI_IMAGE =
  'openfga/cli:v0.9.0@sha256:7a7f9fb0a27a788a0fa7907eb5fc751c3134ca0776245578308e011606b61091';
// Search order: earlier directories win when two files share a name.
export const TEST_DIRS = ['authz'];
export const D1_PREFIX = 'd1-agent-tiers';
export const D1_MIN_CHECKS = 46;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function findTestFiles(repoRoot = root) {
  const seen = new Map();
  for (const dir of TEST_DIRS) {
    const abs = path.join(repoRoot, dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).sort()) {
      if (!name.endsWith('.fga.yaml') || seen.has(name)) continue;
      seen.set(name, `${dir}/${name}`);
    }
  }
  return [...seen.values()];
}

// `fga model test` prints e.g. "Tests 10/10 passing", "Checks 38/38 passing", "ListObjects 8/8 passing".
export function parseSummary(output) {
  const summary = {};
  for (const match of output.matchAll(/^(Tests|Checks|ListObjects|ListUsers)\s+(\d+)\/(\d+)\s+passing/gm)) {
    summary[match[1]] = { passed: Number(match[2]), total: Number(match[3]) };
  }
  return summary;
}

// On CI the image comes from a mirror of Docker Hub when it has this digest (scripts/ci-image.sh), otherwise from
// Docker Hub. Elsewhere, and when the script gives no answer, it is Docker Hub.
function imageSource() {
  if (!process.env.CI) return FGA_CLI_IMAGE;
  const picked = spawnSync('bash', [path.join(root, 'scripts/ci-image.sh'), FGA_CLI_IMAGE], { encoding: 'utf8' });
  if (picked.stderr) process.stderr.write(picked.stderr);
  const answer = picked.status === 0 ? picked.stdout.trim() : '';
  return answer === `mirror.gcr.io/${FGA_CLI_IMAGE}` ? answer : FGA_CLI_IMAGE;
}

function runFile(file, docker, image) {
  const result = spawnSync(
    docker,
    ['run', '--rm', '--network', 'none', '-v', `${root}:/repo:ro`, '-w', '/repo', image, 'model', 'test', '--tests', file],
    { encoding: 'utf8' },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  return { status: result.status ?? 1, output, error: result.error };
}

function main() {
  const minIndex = process.argv.indexOf('--min-checks');
  const d1Min = minIndex > 0 ? Number(process.argv[minIndex + 1]) : D1_MIN_CHECKS;
  const docker = process.env.DOCKER ?? 'docker';
  const files = findTestFiles();
  const image = imageSource();
  if (files.length === 0) {
    console.error('fga-model-test: no *.fga.yaml files found');
    process.exit(1);
  }

  let failed = false;
  let d1Checks = 0;
  let allChecks = 0;
  for (const file of files) {
    const { status, output, error } = runFile(file, docker, image);
    const summary = parseSummary(output);
    const checks = summary.Checks ?? { passed: 0, total: 0 };
    const ok = !error && status === 0 && checks.total > 0 && checks.passed === checks.total;
    const parts = Object.entries(summary).map(([k, v]) => `${k} ${v.passed}/${v.total}`);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${file}: ${parts.join(', ') || 'no summary'}`);
    if (!ok) {
      failed = true;
      // Only the failing lines, not the full report.
      const lines = output.split('\n').filter((line) => /FAIL|fail|error|Error|expected/i.test(line));
      console.log((lines.length ? lines : output.split('\n').slice(-20)).map((l) => `  ${l}`).join('\n'));
      if (error) console.log(`  ${error.message}`);
    }
    allChecks += checks.passed;
    if (path.basename(file).startsWith(D1_PREFIX)) d1Checks += checks.passed;
  }

  console.log(`fga-model-test: ${files.length} files, ${allChecks} checks passing; D1 ${d1Checks} (min ${d1Min})`);
  if (d1Checks < d1Min) {
    console.error(`fga-model-test: D1 agent-tier checks dropped below ${d1Min}`);
    failed = true;
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
