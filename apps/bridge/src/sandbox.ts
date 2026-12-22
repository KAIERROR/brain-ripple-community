// Command sandbox for the Claude engine's Bash tool.
// - Commands run inside Claude Code's sandbox, which is @anthropic-ai/sandbox-runtime (Apache-2.0): they may write
//   only to the task's folders, never read or write credential locations, and reach no network unless the owner
//   allowed a domain. `allowUnsandboxedCommands: false` means no command escapes it.
// - When this machine cannot sandbox, commands still run after an approval, but the card says so.
// - Design notes taken from openai/codex `codex-rs/sandboxing/src/seatbelt.rs` (Apache-2.0, see apps/bridge/NOTICE):
//   check both the written path and its resolved real path, and keep agent/VCS metadata inside a writable folder
//   (protectedMetadata) read-only. No codex code is copied.
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { cutText } from '@brain-ripple/contracts/text';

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

/** Sign-ins and tokens of command-line tools (rclone, 1Password CLI, Stripe CLI, Cargo, RubyGems, Vault,
 *  Terraform), at their default places. A tool pointed elsewhere by its own setting is not covered. */
export function toolCredentials(home = homedir()) {
  const config = join(home, '.config');
  return [
    join(config, 'rclone'), join(config, 'op'), join(home, '.op'), join(config, 'stripe'),
    join(home, '.cargo', 'credentials.toml'), join(home, '.cargo', 'credentials'), join(home, '.gem', 'credentials'),
    join(home, '.vault-token'), join(home, '.terraform.d'), join(home, '.terraformrc'),
  ];
}

/** Command-line history files (shells, language and database prompts), at their default names. A history
 *  file moved by HISTFILE or a similar setting is not covered. */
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

/** Agent and VCS metadata inside a writable folder stays read-only: a command must not plant a git hook or change
 *  the agent's own settings for the next run. It also covers the files other tools run or load from a folder: MCP
 *  server settings (.mcp.json), editor tasks and settings (.vscode), git hooks kept in the folder (.husky), direnv
 *  (.envrc), git's per-repository excludes and attributes (.git/info) and submodule sources (.gitmodules). */
export const protectedMetadata = ['.git/hooks', '.git/config', '.claude', '.codex',
  '.mcp.json', '.vscode', '.husky', '.envrc', '.git/info', '.gitmodules'];

/** Each path as written and as its real path (symlinks resolved), so neither spelling gets through. */
export async function withRealPaths(paths: readonly string[]) {
  const all = new Set<string>();
  for (const path of paths) {
    all.add(path);
    try {
      all.add(await realpath(path));
    } catch {
      // Not there (yet): the written path is still denied.
    }
  }
  return [...all];
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

/** True when `path` (resolved by the caller) is or lies under a credential location. */
export async function isCredentialPath(path: string, home = homedir()) {
  const denied = await withRealPaths(credentialLocations(home));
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
  /** Domains the owner allows commands to reach; none by default. */
  allowedDomains?: readonly string[] | undefined;
  probe: SandboxProbe;
  home?: string;
  denied?: readonly string[] | undefined;
  readOnly?: readonly string[] | undefined;
  closed?: readonly string[] | undefined;
}

/** Claude Code `sandbox` settings for one run. Unavailable → off, and every command needs an approval card. */
export async function sandboxSettings(input: CommandSandbox): Promise<SandboxSettings> {
  if (!input.probe.available) return { enabled: false };
  const writable = await withRealPaths(input.writable);
  const sessions = (await withRealPaths([input.home ?? homedir()])).flatMap((home) => appSessionData(home));
  const credentials = [...await withRealPaths(credentialLocations(input.home, input.denied)), ...sessions];
  const metadata = writable.flatMap((root) => protectedMetadata.map((name) => join(root, name)));
  const readOnly = await withRealPaths(input.readOnly ?? []);
  const closed = await withRealPaths(input.closed ?? []);
  return {
    enabled: true,
    // If Claude Code cannot start the sandbox after all, the run stops instead of running commands unsandboxed.
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    // Approval rules stay with the Bridge's own gate (K-5 audit), not Claude Code's auto-allow.
    autoAllowBashIfSandboxed: false,
    network: { allowedDomains: [...(input.allowedDomains ?? [])], strictAllowlist: true },
    filesystem: { allowWrite: writable, denyWrite: [...credentials, ...metadata, ...readOnly, ...closed],
      denyRead: [...credentials, ...closed] },
  };
}

/** Shown on the approval card when commands cannot be sandboxed (K-4: allowed after approval, with a warning). */
export const noSandboxWarning = '這台電腦無法使用指令沙箱：核准後，這個指令會直接在你的電腦上執行，不受資料夾和網路限制。';
