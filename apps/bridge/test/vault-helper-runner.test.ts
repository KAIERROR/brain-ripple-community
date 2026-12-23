// Runs the real apps/desktop/vault-helper/test.sh with a stand-in `uname` and `xcrun`, so it also runs on Linux. The
// stand-in xcrun "builds" by copying a small shell program to the -o path; scripts/mutation-check.mjs judges Swift
// patches by the report test.sh writes, so these pin what lands in it and the exit code that comes back.
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const runner = fileURLToPath(new URL('../../desktop/vault-helper/test.sh', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'vault-helper-runner-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function script(name: string, text: string): string {
  const file = join(root, name);
  writeFileSync(file, '#!/usr/bin/env bash\n' + text);
  chmodSync(file, 0o755);
  return file;
}

const bin = join(root, 'bin');
mkdirSync(bin);
script('bin/uname', 'echo "${FAKE_UNAME:-Darwin}"\n');
// Writes the arguments it got to FAKE_XCRUN_LOG, then copies FAKE_PROGRAM to the -o path; no FAKE_PROGRAM: no build.
script('bin/xcrun', [
  'printf "%s\\n" "$*" >> "$FAKE_XCRUN_LOG"',
  'out=""',
  'while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && { out="$2"; shift; }; shift; done',
  '[[ -n "${FAKE_PROGRAM:-}" ]] || { echo "error: does not build" >&2; exit 1; }',
  'cp "$FAKE_PROGRAM" "$out" && chmod +x "$out"',
  '',
].join('\n'));
const passing = script('passing', 'echo "✓ reads a plain https origin"\necho "✓ refuses an empty origin"\n');
const failing = script('failing', 'echo "✓ reads a plain https origin"\necho "✖ refuses an empty origin"\necho "✖ 1 check(s) failed"\nexit 1\n');

let runs = 0;
function run(args: string[], options: { program?: string; report?: boolean; uname?: string } = {}) {
  runs += 1;
  const report = join(root, `report-${String(runs)}.txt`);
  const log = join(root, `xcrun-${String(runs)}.txt`);
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`, TMPDIR: root, FAKE_XCRUN_LOG: log, FAKE_UNAME: options.uname ?? 'Darwin',
  };
  if (options.program) env['FAKE_PROGRAM'] = options.program;
  if (options.report !== false) env['VAULT_HELPER_REPORT'] = report;
  return new Promise<{ code: number; stdout: string; report: string | undefined; built: string }>((resolve) => {
    execFile('bash', [runner, ...args], { env }, (error, stdout) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      resolve({
        code, stdout,
        report: existsSync(report) ? readFileSync(report, 'utf8') : undefined,
        built: existsSync(log) ? readFileSync(log, 'utf8') : '',
      });
    });
  });
}

describe('vault-helper test.sh', () => {
  it('copies the test output to the report and passes when every check passes', async () => {
    const result = await run(['apps/desktop/vault-helper/VaultOriginTests.swift'], { program: passing });
    expect(result.code).toBe(0);
    expect(result.report).toBe('✓ reads a plain https origin\n✓ refuses an empty origin\n');
    expect(result.stdout).toContain('✓ refuses an empty origin');
  });

  it('keeps the exit code of a test that fails, with its ✖ lines in the report', async () => {
    const result = await run(['VaultOriginTests.swift'], { program: failing });
    expect(result.code).toBe(1);
    expect(result.report).toContain('✖ refuses an empty origin\n');
  });

  it('builds the one test file it is given with the sources, and no other test file', async () => {
    const result = await run(['VaultOriginTests.swift'], { program: passing });
    const args = result.built.trim().split(' ');
    expect(result.built.trim().split('\n')).toHaveLength(1);
    expect(args).toContain('VaultOriginTests.swift');
    expect(args).toContain('VaultOrigin.swift');
    expect(args.filter((arg) => arg.endsWith('Tests.swift'))).toEqual(['VaultOriginTests.swift']);
  });

  it('leaves no report when the test does not build', async () => {
    const result = await run(['VaultOriginTests.swift']);
    expect(result.code).not.toBe(0);
    expect(result.report).toBeUndefined();
  });

  it('stops at the first test file that fails', async () => {
    const result = await run(['VaultOriginTests.swift', 'VaultTOTPTests.swift'], { program: failing });
    expect(result.code).toBe(1);
    expect(result.built.trim().split('\n')).toHaveLength(1);
  });

  it('refuses a file that is not a vault-helper test', async () => {
    const result = await run(['VaultOrigin.swift'], { program: passing });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('✖ not a vault-helper test file: VaultOrigin.swift');
    expect(result.built).toBe('');
  });

  it('runs a test without a report when none is asked for', async () => {
    const result = await run(['VaultOriginTests.swift'], { program: failing, report: false });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('✖ refuses an empty origin');
    expect(result.report).toBeUndefined();
  });

  it('prints the number of passed checks last, with or without a report, and not in the report', async () => {
    const files = ['VaultOriginTests.swift', 'VaultTOTPTests.swift'];
    const line = 'vault-helper tests: 4 checks passed, test files: 2\n';
    const reported = await run(files, { program: passing });
    expect(reported.code).toBe(0);
    expect(reported.stdout.endsWith(line)).toBe(true);
    expect(reported.report).toBe('✓ reads a plain https origin\n✓ refuses an empty origin\n'.repeat(2));
    const plain = await run(files, { program: passing, report: false });
    expect(plain.code).toBe(0);
    expect(plain.stdout.endsWith(line)).toBe(true);
    const failed = await run(files, { program: failing, report: false });
    expect(failed.code).toBe(1);
    expect(failed.stdout).not.toContain('checks passed');
  });

  it('skips everything off macOS', async () => {
    const result = await run([], { program: passing, uname: 'Linux' });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('macOS only, skipped');
    expect(result.built).toBe('');
  });
});
