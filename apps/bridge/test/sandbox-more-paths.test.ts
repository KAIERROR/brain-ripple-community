// The files other tools run or load from a writable folder stay read-only, and command-line tool sign-ins
// and history files are closed to commands and file tools. Paths are listed here, not taken from sandbox.ts, so
// dropping one from the code turns this red.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { inProtectedMetadata } from '../src/folders.ts';
import { plainName } from '../src/protected-names.ts';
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

// Listed here too, not taken from protected-names.ts.
const uncounted = ['\u200C', '\u200D', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
  '\u206A', '\u206B', '\u206C', '\u206D', '\u206E', '\u206F', '\uFEFF'];
const allProtected = ['.git/hooks', '.git/config', '.claude', '.codex', '.agents', ...protectedFiles];
/** Every protected name with one uncounted character in it, at every place. */
const spellings = allProtected.flatMap((name) => uncounted.flatMap((each) =>
  Array.from({ length: name.length + 1 }, (_, at) => name.slice(0, at) + each + name.slice(at))));
const otherLetters = ['.v\u017Fcode', '.agent\u017F', '.mcp.j\u017Fon', '.hu\u017Fky', '.hus\u212Ay', '.gitmodule\u017F',
  '.git/con\uFB01g', '.git/hook\u017F'];
// Ordinary names: a family emoji, a Persian word, a dot file, and letters that only look alike.
const ordinary = ['\u{1F468}\u200D\u{1F469}\u200D\u{1F467}.png', '\u0646\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645.txt',
  '.config', '.git/objects', 'docs/.keep', '.c\u2113aude', 'cl\u200Daude'];

/** Test messages show such characters by number. */
const shown = (text: string) => JSON.stringify(text).replace(/[^ -~]/gu, (each) => `<${(each.codePointAt(0) ?? 0).toString(16)}>`);

describe('protected names in any spelling', () => {
  it('plainName leaves out every uncounted character', () => {
    for (const each of uncounted) expect(plainName(`.cla${each}ude`), shown(each)).toBe('.claude');
  });

  it('plainName spells out letters that stand for others', () => {
    for (const [letter, plain] of [['\u017F', 's'], ['\u212A', 'k'], ['\u00DF', 'ss'], ['\uFB00', 'ff'], ['\uFB01', 'fi'],
      ['\uFB02', 'fl'], ['\uFB03', 'ffi'], ['\uFB04', 'ffl'], ['\uFB05', 'st'], ['\uFB06', 'st']] as const) {
      expect(plainName(letter), shown(letter)).toBe(plain);
    }
  });

  it('plainName spells out the capital sharp s', () => {
    expect(plainName('\u1E9E')).toBe('ss');
  });

  it('inProtectedMetadata counts every spelling of a protected name', () => {
    for (const file of [...spellings, ...otherLetters]) {
      expect(inProtectedMetadata(work, join(work, file)), shown(file)).toBe(true);
      expect(inProtectedMetadata(work, join(work, 'app', file, 'x')), shown(file)).toBe(true);
    }
    for (const file of ordinary) expect(inProtectedMetadata(work, join(work, file)), shown(file)).toBe(false);
  });

  /** The patterns commands may not write, as the sandbox reads them: `**` is any folders or none, `*` stays in one name. */
  const patterns = async (platform: NodeJS.Platform) => {
    const { filesystem } = await sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home, platform });
    return (filesystem?.denyWrite ?? []).filter((rule) => rule.includes('*'));
  };
  const matcher = (rules: readonly string[]) => {
    const all = rules.map((rule) => new RegExp('^' + rule.split('**/').map((part) => part.split('*')
      .map((text) => text.replace(/[.+?^${}()|[\]\\]/gu, String.raw`\$&`)).join('[^/]*')).join('(?:.*/)?') + '(?:/.*)?$', 'u'));
    return (path: string) => all.some((each) => each.test(path));
  };

  it('on macOS commands cannot write any spelling of a protected name, and ordinary names stay writable', async () => {
    const closed = matcher(await patterns('darwin'));
    const [root = work] = (await withRealPaths([work])).slice(-1);
    for (const file of spellings) {
      expect(closed(join(root, file)), shown(file)).toBe(true);
      expect(closed(join(root, 'app', file, 'x')), shown(file)).toBe(true);
    }
    for (const file of ordinary) expect(closed(join(root, file)), shown(file)).toBe(false);
  });

  it('on Linux commands get no pattern for other spellings', async () => {
    const rules = await patterns('linux');
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter((rule) => uncounted.some((each) => rule.includes(each)))).toEqual([]);
  });

  it('commands get the patterns of the system they run on when none is named', async () => {
    const own = process.platform;
    try {
      for (const platform of ['darwin', 'linux']) {
        Object.defineProperty(process, 'platform', { value: platform });
        const denyWrite = (await settings()).filesystem?.denyWrite ?? [];
        const closed = uncounted.filter((each) => denyWrite.some((rule) => rule.includes(each)));
        expect(closed, platform).toEqual(platform === 'darwin' ? uncounted : []);
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: own });
    }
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
