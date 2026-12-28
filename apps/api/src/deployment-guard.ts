
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The values docker-compose.yml and scripts/postgres/init.sql use for local work. */
export const localDefaults = {
  openfgaToken: 'brain-ripple-local-openfga',
  databasePasswords: ['brain_ripple', 'brain_ripple_app', 'brain_ripple_sync'],
} as const;
export const databaseUrlSettings = ['DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SYNC_URL'] as const;
/** A token generated at deploy is at least this long (openssl rand -hex 32 gives 64). */
export const minSecretLength = 32;

export function isLocalOrCi(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV === 'production') return false;
  if (env.CI === 'true') return true;
  const base = env.BETTER_AUTH_URL;
  if (!base) return true;
  try {
    return loopbackHosts.has(new URL(base).hostname);
  } catch {
    return false;
  }
}

/** Where the company's shared folder is read from: nowhere, or an in-memory one. Any other word stops the server. */
export function companyDriveSetting(env: NodeJS.ProcessEnv): 'none' | 'fixture' {
  const word = (env.COMPANY_DRIVE ?? '').trim().toLowerCase();
  if (word === '' || word === 'none') return 'none';
  if (word === 'fixture') return 'fixture';
  throw new Error('COMPANY_DRIVE must be none or fixture');
}

function databasePassword(url: string | undefined) {
  if (!url) return undefined;
  try {
    return decodeURIComponent(new URL(url).password);
  } catch {
    return null;
  }
}

/** What stops this process from starting here; empty when nothing does (or when local or CI). */
export function deploymentProblems(env: NodeJS.ProcessEnv): string[] {
  const companyDrive = companyDriveSetting(env);
  if (isLocalOrCi(env)) return [];
  const problems: string[] = [];
  if (companyDrive === 'fixture') problems.push('COMPANY_DRIVE=fixture runs only locally or in CI: its files are made up');
  const mode = env.OPENFGA_API_URL ? 'openfga' : env.AUTHZ_MODE ?? 'none';
  if (mode !== 'openfga') {
    problems.push('AUTHZ_MODE=' + mode + ' runs only locally or in CI: set OPENFGA_API_URL (and OPENFGA_API_TOKEN)');
  } else {
    const token = env.OPENFGA_API_TOKEN ?? '';
    if (token === localDefaults.openfgaToken || token.length < minSecretLength) {
      problems.push('OPENFGA_API_TOKEN must be a random value generated at deploy (at least '
        + String(minSecretLength) + ' characters), not the local default');
    }
  }
  if (!env.DATABASE_SYNC_URL) problems.push('DATABASE_SYNC_URL must be set (the permission sync role)');
  for (const name of databaseUrlSettings) {
    const password = databasePassword(env[name]);
    if (password === undefined) continue;
    if (password === null) {
      // Its password cannot be checked (a socket address with no host, a typo): refused, named, never echoed.
      problems.push(name + ' must be a URL with a host, like postgresql://role:password@host:5432/database');
      continue;
    }
    if ((localDefaults.databasePasswords as readonly string[]).includes(password) || password.length < minSecretLength) {
      problems.push(name + ' must use a random password generated at deploy (at least ' + String(minSecretLength)
        + ' characters), not a local default');
    }
  }
  return problems;
}

export function syncDatabaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  if (env.DATABASE_SYNC_URL) return env.DATABASE_SYNC_URL;
  if (!isLocalOrCi(env) || !env.DATABASE_URL) return undefined;
  const url = new URL(env.DATABASE_URL);
  url.username = 'brain_ripple_sync';
  url.password = 'brain_ripple_sync';
  return url.toString();
}
