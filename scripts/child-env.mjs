// The environment of the Bridges that `pnpm dev:demo` starts (scripts/dev.mjs): only the names listed here, and
// never a value that names a PostgreSQL database, whatever its name.

/** postgres://, postgresql:// or jdbc:postgresql://, also with a driver (postgresql+asyncpg://), in any case, after any
 *  spaces. apps/bridge/src/engine.ts holds the same pattern for what a Bridge passes on. */
export const databaseUrlValue = /^\s*(?:jdbc:)?postgres(?:ql)?(?:\+[a-z0-9]+)?:\/\//i;

/** What pnpm, node and a Bridge need: the nine names of the Bridge's engineEnv, what pnpm reads, and the names
 *  the Bridge's vcsEnv hands to git and gh. Whole names only. */
export const bridgeNames = Object.freeze([
  'HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TERM',
  'SHELL', 'PNPM_HOME', 'COREPACK_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'CI',
  'SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
]);

/** What node and pnpm need on Windows, where a variable's name has no case (Path is PATH). */
export const windowsNames = Object.freeze([
  'SystemRoot', 'ComSpec', 'PATHEXT', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
]);

/** The variables of `env` that a Bridge started on `platform` gets. */
export function bridgeEnv(env = process.env, platform = process.platform) {
  const windows = platform === 'win32';
  const named = windows
    ? new Set([...bridgeNames, ...windowsNames].map((name) => name.toUpperCase()))
    : new Set(bridgeNames);
  return Object.fromEntries(Object.entries(env).filter(([name, value]) =>
    typeof value === 'string'
    && named.has(windows ? name.toUpperCase() : name)
    && !databaseUrlValue.test(value)));
}
