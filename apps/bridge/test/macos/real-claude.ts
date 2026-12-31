// The real Claude Code that the SDK brings, for the tests that run the real Bridge command with it.
import { execFile } from 'node:child_process';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { scopePaths } from '../../src/local-scope.ts';
import type { RunningKept } from '../../src/use-files.ts';
import { shellProgram, type Place } from '../bridge-place.ts';

export const execute = promisify(execFile);
export const localKey = 'lk_' + '1'.repeat(32);
export const limitMs = 240_000;
/** The first start of Claude Code on a machine takes a while. */
export const startMs = 90_000;

/** The program that comes with the SDK, in the package next to it. Prints what this run was measured with. */
export async function realClaude() {
  const sdk = await realpath(join(import.meta.dirname, '..', '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'));
  const claude = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-darwin-${process.arch}/claude`);
  const version = (await execute(claude, ['--version'], { timeout: startMs })).stdout.trim();
  const { stdout: system } = await execute('/usr/bin/sw_vers', ['-productVersion']);
  const { stdout: protection } = await execute('/usr/bin/csrutil', ['status']);
  console.log(`measured with Claude Code ${version}, macOS ${system.trim()} on ${process.arch}. ${protection.trim()}`);
  return claude;
}

/** Makes the Bridge of this place start `claude` with the made-up service at `url`, and with no account. */
export async function useClaude(place: Place, claude: string, url: string) {
  // The Bridge gives Claude Code few variables, so the address comes from here. exec: its number stays the same.
  await shellProgram(place, 'claude', `if [ "$1" = auth ]; then
  echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}'
  exit 0
fi
export ANTHROPIC_BASE_URL='${url}' ANTHROPIC_API_KEY=made-up CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 ENABLE_TOOL_SEARCH=false
exec '${claude}' "$@"`);
}

/** Where the Bridge of this place keeps the person's data. */
export const pathsIn = (place: Place) => scopePaths({ key: localKey }, {
  dataRoot: join(place.home, '.brain-ripple'), workRoot: join(place.temp, 'brain-ripple-conversations'),
});

/** What the Bridge has noted about each Claude Code: after a look, also the programs. */
export async function notedIn(place: Place): Promise<RunningKept['claudes']> {
  const at = join(pathsIn(place).root, 'running');
  const names = (await readdir(at).catch(() => [])).filter((name) => name.endsWith('.json'));
  const files = await Promise.all(names.map((name) => readFile(join(at, name), 'utf8').catch(() => '')));
  return files.filter(Boolean).flatMap((file) => (JSON.parse(file) as RunningKept).claudes);
}

/** One line in the log of the run that begins with `measured`. */
export const measured = (about: string, what: object) => { console.log(`measured: ${about}: ${JSON.stringify(what)}`); };
