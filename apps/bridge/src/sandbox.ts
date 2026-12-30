// Command sandbox for the Claude engine's Bash tool.
// - Commands run inside Claude Code's sandbox, which is @anthropic-ai/sandbox-runtime (Apache-2.0): they may write
//   only to the task's folders, read only the task's folders and the system's (systemReadPaths), never read or
//   write credential locations, and reach no network unless the owner allowed a domain. `allowUnsandboxedCommands:
//   false` means no command escapes it.
// - When this machine cannot sandbox, commands still run after an approval, but the card says so.
// - Design notes taken from openai/codex `codex-rs/sandboxing/src/seatbelt.rs` (Apache-2.0, see apps/bridge/NOTICE):
//   check both the written path and its resolved real path, and keep agent/VCS metadata inside a writable folder
//   (protectedMetadata) read-only. No codex code is copied.
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { cutText } from '@brain-ripple/contracts/text';

import { otherSpellings } from './protected-names.ts';

type SandboxSettings = NonNullable<Options['sandbox']>;

/** K-4: places that hold credentials. Commands, file tools and Computer Use never touch them. */
export function credentialLocations(home = homedir(), extra: readonly string[] = []) {
  const library = join(home, 'Library');
  return [
    join(home, '.ssh'), join(home, '.aws'), join(home, '.gnupg'), join(home, '.netrc'), join(home, '.docker'),
    join(home, '.kube'), join(home, '.config', 'gh'), join(home, '.config', 'gcloud'), join(home, '.azure'),
    join(home, '.password-store'), join(home, '.npmrc'), join(home, '.pypirc'), join(home, '.git-credentials'),
    ...toolCredentials(home),
    ...shellHistory(home),
    // Claude Code and Codex settings and sign-ins.
    join(home, '.claude'), join(home, '.claude.json'), join(home, '.codex'),
    // Keychains and password managers.
    join(library, 'Keychains'), join(library, 'Application Support', '1Password'),
    join(library, 'Group Containers', '2BUA8C4S2C.com.1password'), join(library, 'Application Support', 'Bitwarden'),
    join(library, 'Application Support', 'Dashlane'),
    // Brain Ripple's own data (Bridge token, settings).
    join(library, 'Application Support', 'Brain Ripple'),
    join(library, 'Application Support', 'com.belltech.brainripple'), join(home, '.brain-ripple'),
    ...browserData(home),
    ...extra,
  ];
}

/** Sign-ins and tokens of command-line tools (rclone, 1Password CLI, Stripe CLI, Anthropic profiles, Cargo,
 *  RubyGems, Vault, Terraform), at their default places. */
export function toolCredentials(home = homedir()) {
  const config = join(home, '.config');
  return [
    join(config, 'rclone'), join(config, 'op'), join(home, '.op'), join(config, 'stripe'),
    join(config, 'anthropic'), // Anthropic profiles: Claude Console sign-ins without an API key, and the ant CLI
    join(home, '.cargo', 'credentials.toml'), join(home, '.cargo', 'credentials'), join(home, '.gem', 'credentials'),
    join(home, '.vault-token'), join(home, '.terraform.d'), join(home, '.terraformrc'),
  ];
}

/** Command-line history files (shells, language and database prompts), at their default names. */
export function shellHistory(home = homedir()) {
  return [
    ...['.bash_history', '.zsh_history', '.zsh_sessions', '.sh_history', '.history', '.python_history',
      '.node_repl_history', '.psql_history', '.mysql_history', '.sqlite_history', '.irb_history', '.rediscli_history']
      .map((name) => join(home, name)),
    join(home, '.local', 'share', 'fish', 'fish_history'), join(home, '.config', 'fish', 'fish_history'),
  ];
}

export function browserData(home = homedir()) {
  const library = join(home, 'Library');
  const support = join(library, 'Application Support');
  const config = join(home, '.config');
  return [
    // macOS: Chromium family, Firefox, Safari and WebKit, and the system cookie stores.
    ...['Google', 'Chromium', 'Microsoft Edge', 'Microsoft Edge Beta', 'Microsoft Edge Dev', 'Microsoft Edge Canary',
      'BraveSoftware', 'Vivaldi', 'Arc', 'Dia', 'Comet', 'Thorium', 'Yandex', 'Orion', 'com.operasoftware.Opera',
      'com.operasoftware.OperaGX', 'Firefox', 'zen', 'CuaDriver'].map((name) => join(support, name)),
    join(library, 'Safari'), join(library, 'SafariTechnologyPreview'), join(library, 'WebKit'),
    ...['com.apple.Safari', 'com.apple.SafariTechnologyPreview', 'com.duckduckgo.macos.browser']
      .map((name) => join(library, 'Containers', name)),
    join(library, 'Cookies'), join(library, 'HTTPStorages'),
    // Linux, also Flatpak and snap.
    ...['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'microsoft-edge',
      'microsoft-edge-beta', 'microsoft-edge-dev', 'BraveSoftware', 'vivaldi', 'opera', 'mozilla']
      .map((name) => join(config, name)),
    ...['org.mozilla.firefox', 'com.google.Chrome', 'com.brave.Browser', 'org.chromium.Chromium', 'com.microsoft.Edge']
      .map((name) => join(home, '.var', 'app', name)),
    join(home, '.mozilla'), join(home, 'snap', 'firefox'), join(home, 'snap', 'chromium'),
  ];
}

export const appSessionStores = ['Cookies', 'Cookies-journal', 'Local Storage', 'IndexedDB', 'Session Storage'] as const;

const appFolders = (home: string) => ['Application Support', 'Containers', 'Group Containers'].map((name) => join(home, 'Library', name));

export function appSessionData(home = homedir()) {
  return appFolders(home).flatMap((root) => appSessionStores.map((name) => join(root, '*', '**', name)));
}

/** True when `path` lies in one of appSessionData's places (for file tools, which the sandbox does not cover). */
function inAppSessionStore(path: string, home: string) {
  const stores: readonly string[] = appSessionStores;
  return appFolders(home).some((root) => {
    if (!inside(root, path)) return false;
    // The first part is the app's own folder; a store is any part below it.
    return relative(root, path).split(sep).slice(1).some((part) => stores.includes(part));
  });
}

/** A name that nothing in a person's folders has. A command may not write it, and so it may not move or remove the
 *  folder that would hold it: protected-links.ts names it next to each link that must stay where it is. */
export const reservedName = '.brain-ripple-reserved';

/** Agent and VCS metadata inside a writable folder stays read-only, at any depth: a command must not plant a git
 *  hook or change the agent's own settings for the next run. It also covers the files other tools run or load from a
 *  folder: MCP server settings (.mcp.json), editor tasks and settings (.vscode), git hooks kept in the folder (.husky),
 *  direnv (.envrc), git's per-repository excludes and attributes (.git/info) and submodule sources (.gitmodules).
 *  The other names in .git say where git finds its settings and hooks, or what a remote is. */
export const protectedMetadata = ['.git/hooks', '.git/config', '.claude', '.codex', '.agents',
  '.mcp.json', '.vscode', '.husky', '.envrc', '.git/info', '.gitmodules', reservedName,
  '.git/commondir', '.git/config.worktree', '.git/remotes', '.git/branches'];

/** What commands may read besides the task's folders: the system's programs, libraries and settings, on macOS and
 *  Linux, and the toolchains people install in their home folder. Everything else is closed to reading. */
export function systemReadPaths(home = homedir()) {
  return [
    '/bin', '/sbin', '/usr', '/etc', '/opt', '/dev', '/nix',
    // macOS: the system (with its libraries and dyld cache), apps, developer tools, the time zones, the link that
    // says which developer tools to use, and the one for /bin/sh.
    '/System', '/Applications', '/Library/Developer/CommandLineTools', '/Library/Frameworks', '/Library/Apple',
    '/Library/Java', '/Library/Fonts', '/private/etc', '/private/var/db/timezone', '/private/var/db/xcode_select_link',
    '/private/var/select',
    // The TMPDIR the sandbox gives commands.
    '/tmp/claude', '/private/tmp/claude',
    // Linux.
    '/lib', '/lib32', '/lib64', '/libx32', '/snap', '/proc', '/sys',
    // For every folder in this list: only the folder itself is opened, not the places links inside it lead to (such as
    // a project that `bun link` links into the Bun global folder).
    // Toolchains in the home folder: only their programs and libraries where the rest is not needed to run them (nvm's
    // Node versions, npm's global bin and lib, Bun's bin and the global packages its commands link to). rustup, Volta,
    // pyenv and rbenv read their own settings and scripts from across their folder, so those stay whole.
    ...['.local/bin', '.nvm/versions', '.npm-global/bin', '.npm-global/lib', '.bun/bin', '.bun/install/global', '.volta',
      '.cargo/bin', '.rustup', '.pyenv', '.rbenv', '.deno/bin', 'Library/pnpm'].map((name) => join(home, name)),
  ];
}

/** Data folders inside systemReadPaths (Homebrew's databases and logs): closed after the allows. */
export const systemDataPaths = ['/opt/homebrew/var', '/usr/local/var'];

/** Package manager and toolchain settings inside systemReadPaths are closed after the allows. Toolchain programs
 *  and libraries stay readable. */
export function systemTokenFiles(home = homedir()) {
  const folders = ['/etc', '/private/etc', '/usr/etc', '/usr/local/etc', '/opt/homebrew/etc', '/opt/local/etc'];
  const rbenv = join(home, '.rbenv');
  const python = join(home, '.pyenv', 'versions', '*');
  const env = join(python, 'envs', '*');
  return [
    ...folders.flatMap((folder) => ['npmrc', 'yarnrc', 'gemrc', 'pip.conf'].map((name) => join(folder, name))),
    '/etc/xdg/pip/pip.conf', '/private/etc/xdg/pip/pip.conf',
    // Conda and Mamba settings in system directories, installations and environments.
    '/etc/conda',
    '/private/etc/conda',
    ...[
      '/opt/*',
      '/opt/homebrew/*',
      '/usr/local/*',
      '/opt/homebrew/Caskroom/*/base',
      '/usr/local/Caskroom/*/base',
    ].flatMap((prefix) => ['.condarc', 'condarc', 'condarc.d', '.mambarc'].flatMap((name) => [
      join(prefix, name),
      join(prefix, 'envs', '*', name),
    ])),
    join(python, '.mambarc'),
    join(env, '.mambarc'),
    // The global npm settings of each Node version nvm and Volta install.
    join(home, '.nvm', 'versions', 'node', '*', 'etc', 'npmrc'),
    join(home, '.volta', 'tools', 'image', 'node', '*', 'etc', 'npmrc'),
    // The global RubyGems settings of each Ruby version rbenv installs, and the global rbenv-vars variables.
    join(rbenv, 'versions', '*', 'etc', 'gemrc'),
    join(rbenv, 'vars'),
    // The pip settings of each Python version pyenv installs, of its environments, and of a macOS framework build.
    join(python, 'pip.conf'),
    join(env, 'pip.conf'),
    join(python, 'Library', 'Frameworks', 'Python.framework', 'Versions', '*', 'pip.conf'),
    // The conda settings of a conda pyenv installs, and of its environments.
    join(python, '.condarc'),
    join(python, 'condarc'),
    join(python, 'condarc.d'),
    join(env, '.condarc'),
    join(env, 'condarc'),
    join(env, 'condarc.d'),
    // The package list used by the pyenv-default-packages plugin.
    join(home, '.pyenv', 'default-packages'),
    // The npm settings of a Node nodeenv installs into a Python version or environment.
    join(python, 'etc', 'npmrc'),
    join(env, 'etc', 'npmrc'),
    // The npm and Bun settings in the Bun global folder.
    join(home, '.bun', 'install', 'global', '.npmrc'),
    join(home, '.bun', 'install', 'global', 'bunfig.toml'),
  ];
}

/** Each path as written and as its real path (symlinks resolved), so neither spelling gets through. */
export async function withRealPaths(paths: readonly string[]) {
  const all = new Set<string>();
  for (const path of paths) {
    all.add(path);
    try {
      all.add(await realpath(path));
    } catch {
      // Not there (yet): the written path is still denied. A pattern is also added under its folder's real path.
      const at = path.search(/[*?[\]]/u);
      if (at > 0) {
        const folder = dirname(path.slice(0, at));
        try {
          all.add(join(await realpath(folder), path.slice(folder.length)));
        } catch { /* not there */ }
      }
    }
  }
  return [...all];
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

/** True when `path` (resolved by the caller) is or lies under a credential location or one of `extra`. */
export async function isCredentialPath(path: string, home = homedir(), extra: readonly string[] = []) {
  const denied = await withRealPaths(credentialLocations(home, extra));
  let real = path;
  try { real = await realpath(path); } catch { /* not there yet */ }
  if (denied.some((root) => inside(root, path) || inside(root, real))) return true;
  const homes = await withRealPaths([home]);
  return homes.some((each) => inAppSessionStore(path, each) || inAppSessionStore(real, each));
}

export interface SandboxProbe { available: boolean; reason: string }

/** Whether sandbox-runtime can run commands here (macOS Seatbelt, Linux bubblewrap). Cached per process. */
let probed: Promise<SandboxProbe> | undefined;
export function probeSandbox(): Promise<SandboxProbe> {
  probed ??= (async () => {
    try {
      if (!SandboxManager.isSupportedPlatform()) return { available: false, reason: 'unsupported platform' };
      const check = await SandboxManager.checkDependenciesAsync();
      return check.errors.length ? { available: false, reason: cutText(check.errors.join('; '), 300) } : { available: true, reason: '' };
    } catch (problem) {
      return { available: false, reason: problem instanceof Error ? cutText(problem.message, 300) : 'unknown' };
    }
  })();
  return probed;
}

export interface CommandSandbox {
  writable: readonly string[];
  /** Folders the agent may read but not write. */
  readable?: readonly string[] | undefined;
  /** Domains the owner allows commands to reach; none by default. */
  allowedDomains?: readonly string[] | undefined;
  probe: SandboxProbe;
  home?: string;
  denied?: readonly string[] | undefined;
  readOnly?: readonly string[] | undefined;
  closed?: readonly string[] | undefined;
  /** This computer's system; only tests pass another. */
  platform?: NodeJS.Platform;
}

/** Claude Code `sandbox` settings for one run. Unavailable → off, and every command needs an approval card. */
export async function sandboxSettings(input: CommandSandbox): Promise<SandboxSettings> {
  if (!input.probe.available) return { enabled: false };
  const home = input.home ?? homedir();
  const writable = await withRealPaths(input.writable);
  const sessions = (await withRealPaths([home])).flatMap((each) => appSessionData(each));
  const credentials = [...await withRealPaths(credentialLocations(home, input.denied)), ...sessions];
  // The top of each writable folder, and any folder below it.
  const metadata = writable.flatMap((root) => [...protectedMetadata.flatMap((name) => [join(root, name), join(root, '**', name)]),
    ...otherSpellings(root, input.platform ?? process.platform)]);
  const readOnly = await withRealPaths(input.readOnly ?? []);
  const closed = await withRealPaths(input.closed ?? []);
  const systemData = await withRealPaths([...systemDataPaths, ...systemTokenFiles(home)]);
  // Reading is closed from the root down and opened again for these. A credential location stays closed even where
  // a folder around it is opened; a folder inside one is not opened at all.
  const opened = await withRealPaths([...input.writable, ...input.readable ?? [], ...systemReadPaths(home)]);
  const allowRead = opened.filter((path) => !credentials.some((root) => inside(root, path)));
  return {
    enabled: true,
    // If Claude Code cannot start the sandbox after all, the run stops instead of running commands unsandboxed.
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    // Approval rules stay with the Bridge's own gate (K-5 audit), not Claude Code's auto-allow.
    autoAllowBashIfSandboxed: false,
    network: { allowedDomains: [...(input.allowedDomains ?? [])], strictAllowlist: true },
    filesystem: { allowWrite: writable, denyWrite: [...credentials, ...metadata, ...readOnly, ...closed],
      denyRead: ['/', ...credentials, ...closed, ...systemData], allowRead },
  };
}

/** Shown on the approval card when commands cannot be sandboxed (K-4: allowed after approval, with a warning). */
export const noSandboxWarning = '這台電腦無法使用指令沙箱：核准後，這個指令會直接在你的電腦上執行，不受資料夾和網路限制。';

