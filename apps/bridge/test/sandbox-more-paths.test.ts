// The files other tools run or load from a writable folder stay read-only, and command-line tool sign-ins
// and history files are closed to commands and file tools. Paths are listed here, not taken from sandbox.ts, so
// dropping one from the code turns this red.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { inProtectedMetadata } from '../src/folders.ts';
import { isCredentialPath, sandboxSettings, withRealPaths } from '../src/sandbox.ts';
import { commandMayRead } from './sandbox-reads.ts';

let dir = '';
let home = '';
let work = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-more-paths-'));
  home = join(dir, 'home');
  work = join(dir, 'work');
  await mkdir(work, { recursive: true });
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const covered = (list: readonly string[], path: string) => list.some((root) => path === root || path.startsWith(root + sep));
const settings = () => sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home });
// The home folder opened as a task folder: its sign-ins and histories must stay closed inside it.
const homeOpened = () => sandboxSettings({ writable: [work, home], probe: { available: true, reason: '' }, home });

const protectedFiles = ['.mcp.json', '.vscode', '.husky', '.envrc', '.git/info', '.gitmodules'];
// A file inside each (or the file itself) that a tool would load.
const protectedTargets = ['.mcp.json', '.vscode/tasks.json', '.husky/pre-commit', '.envrc', '.git/info/attributes', '.gitmodules'];
const lookalikes = ['.mcp.json.example', '.vscode-notes.md', '.husky-old/a', '.envrc.sample', '.git/information', '.gitmodules.bak'];

const toolSignIns = ['.config/rclone/rclone.conf', '.config/op/config', '.op/config', '.config/stripe/config.toml',
  '.cargo/credentials.toml', '.cargo/credentials', '.gem/credentials', '.vault-token', '.terraform.d/credentials.tfrc.json',
  '.terraformrc'];
const toolNeighbours = ['.config/opal/x', '.config/other/x', '.cargo/registry/index', '.cargo/config.toml', '.gem/gems/x',
  '.vault-token-old', '.terraform.d-backup/x'];

const anthropicProfiles = ['.config/anthropic/credentials/default.json', '.config/anthropic/configs/default.json',
  '.config/anthropic/active_config'];

const histories = ['.bash_history', '.zsh_history', '.zsh_sessions/AB12.history', '.sh_history', '.history',
  '.python_history', '.node_repl_history', '.psql_history', '.mysql_history', '.sqlite_history', '.irb_history',
  '.rediscli_history', '.local/share/fish/fish_history', '.config/fish/fish_history'];
const historyNeighbours = ['.bashrc', '.zshrc', '.local/share/fish/other', '.config/fish/config.fish', 'notes/.history-old'];

async function writeAll(root: string, files: readonly string[]) {
  for (const file of files) {
    await mkdir(join(root, file, '..'), { recursive: true });
    await writeFile(join(root, file), 'x');
  }
}

describe('protected files of a writable folder', () => {
  it('commands cannot write the added protected files of a writable folder', async () => {
    const denyWrite = (await settings()).filesystem?.denyWrite ?? [];
    for (const root of await withRealPaths([work])) {
      for (const file of protectedTargets) expect(covered(denyWrite, join(root, file)), file).toBe(true);
      for (const file of lookalikes) expect(covered(denyWrite, join(root, file)), file).toBe(false);
    }
    // Still readable: only writing is closed.
    const { filesystem } = await settings();
    for (const file of protectedFiles) expect(commandMayRead(filesystem, join(work, file)), file).toBe(true);
  });

  it('inProtectedMetadata counts the added files, in any case', () => {
    for (const file of protectedTargets) {
      expect(inProtectedMetadata(work, join(work, file)), file).toBe(true);
      expect(inProtectedMetadata(work, join(work, file.toUpperCase())), file.toUpperCase()).toBe(true);
    }
    for (const file of lookalikes) expect(inProtectedMetadata(work, join(work, file)), file).toBe(false);
  });
});

describe('closed to commands and file tools', () => {
  it('command-line tool sign-ins are closed to commands and file tools', async () => {
    await writeAll(home, [...toolSignIns, ...toolNeighbours]);
    const { filesystem } = await homeOpened();
    for (const file of toolSignIns) {
      const path = join(home, file);
      expect(commandMayRead(filesystem, path), file).toBe(false);
      expect(covered(filesystem?.denyWrite ?? [], path), file).toBe(true);
      expect(await isCredentialPath(path, home), file).toBe(true);
    }
    for (const file of toolNeighbours) expect(await isCredentialPath(join(home, file), home), file).toBe(false);
  });

  it('Anthropic profile sign-ins are closed to commands and file tools', async () => {
    await writeAll(home, [...anthropicProfiles, '.config/anthropic-notes/x']);
    const { filesystem } = await homeOpened();
    for (const file of anthropicProfiles) {
      const path = join(home, file);
      expect(commandMayRead(filesystem, path), file).toBe(false);
      expect(covered(filesystem?.denyWrite ?? [], path), file).toBe(true);
      expect(await isCredentialPath(path, home), file).toBe(true);
    }
    expect(await isCredentialPath(join(home, '.config/anthropic-notes/x'), home)).toBe(false);
  });

  it('command-line history files are closed to commands and file tools', async () => {
    await writeAll(home, [...histories, ...historyNeighbours]);
    const { filesystem } = await homeOpened();
    for (const file of histories) {
      const path = join(home, file);
      expect(commandMayRead(filesystem, path), file).toBe(false);
      expect(covered(filesystem?.denyWrite ?? [], path), file).toBe(true);
      expect(await isCredentialPath(path, home), file).toBe(true);
    }
    for (const file of historyNeighbours) expect(await isCredentialPath(join(home, file), home), file).toBe(false);
  });
});
