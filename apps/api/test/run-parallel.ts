import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('..', import.meta.url));
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error('Set ' + name);
  return value;
};
const appUrl = new URL(env('DATABASE_URL'));
const migrationUrl = new URL(env('DATABASE_MIGRATION_URL'));
const adminUrl = new URL(process.env.DATABASE_ADMIN_TEST_URL ?? migrationUrl.toString());
const template = migrationUrl.pathname.slice(1);
const jobs = Math.max(1, Number(process.env.INTEGRATION_JOBS ?? 3));
const fileTimeoutMs = Number(process.env.INTEGRATION_FILE_TIMEOUT_MIN ?? 8) * 60_000;
// One namespace per run and file: p<run>-f<n>. The run part keeps two runs on one OpenFGA (a developer's) apart.
const runTag = 'p' + randomBytes(3).toString('hex');
const seconds = (ms: number) => (ms / 1000).toFixed(1);
if (!/^[a-z0-9_]+$/.test(template)) throw new Error('Unexpected database name ' + template);

const files = process.argv.length > 2 ? process.argv.slice(2)
  : readdirSync(new URL('.', import.meta.url)).filter((name) => name.endsWith('.integration.ts')).map((name) => 'test/' + name);
const startsFirst = (file: string) => readFileSync(root + file, 'utf8').includes('\n// Run-parallel: start first');
files.sort((a, b) => Number(startsFirst(b)) - Number(startsFirst(a)) || statSync(root + b).size - statSync(root + a).size);

const on = (url: URL, database: string) => {
  const copy = new URL(url.toString());
  copy.pathname = '/' + database;
  return copy.toString();
};

// Copies need the template without connections; the caller ran migrate and seed before and closed them.
const admin = new pg.Client({ connectionString: on(migrationUrl, 'postgres') });
await admin.connect();
// A copy does not take the template's database privileges (migration 005 revokes TEMPORARY from PUBLIC): set them
// the same, from the template's ACL, so every copy refuses what the template refuses.
const acl = (await admin.query<{ grantee: string; privilege: string }>(`select
    case e.grantee when 0 then 'PUBLIC' else quote_ident(pg_get_userbyid(e.grantee)) end as grantee,
    e.privilege_type as privilege
  from pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) e where d.datname = $1`, [template])).rows;
// CREATE DATABASE … TEMPLATE takes a lock on the template: one copy at a time.
let copying = Promise.resolve();
function copy(name: string) {
  const made = copying.then(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
    for (const { grantee, privilege } of acl) await admin.query(`GRANT ${privilege} ON DATABASE ${name} TO ${grantee}`);
  });
  copying = made.catch(() => undefined);
  return made;
}

interface Outcome { file: string; worker: number; code: number | null; audit: number | null; ms: number; output: string }

// Its own process group (detached), so a timeout stops node --test and the test process it starts, not just the first.
// Being detached, the groups would outlive this runner when the job is cancelled: they are stopped on its signals too.
const groups = new Set<number>();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    for (const pid of groups) { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }
    process.exit(130);
  });
}
function run(command: string[], database: string, extra: Record<string, string> = {}) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    let output = '';
    let timedOut = false;
    const child = spawn(process.execPath, command, {
      cwd: root,
      detached: true,
      env: {
        ...process.env, ...extra,
        DATABASE_URL: on(appUrl, database),
        DATABASE_MIGRATION_URL: on(migrationUrl, database),
        DATABASE_ADMIN_TEST_URL: on(adminUrl, database),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pid = child.pid;
    if (pid) groups.add(pid);
    const stop = (signal: NodeJS.Signals) => {
      try { if (pid) process.kill(-pid, signal); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop('SIGTERM');
      setTimeout(() => { stop('SIGKILL'); }, 10_000).unref();
    }, fileTimeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (pid) groups.delete(pid);
      resolve({ code: null, output: output + '\nCould not start: ' + error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (pid) groups.delete(pid);
      const note = timedOut ? `\nStopped after ${seconds(fileTimeoutMs)} s (INTEGRATION_FILE_TIMEOUT_MIN).` : '';
      resolve({ code: timedOut ? null : code, output: output + note });
    });
  });
}

const fgaUrl = process.env.OPENFGA_TEST_URL;
const fgaHeaders: Record<string, string> = process.env.OPENFGA_TEST_TOKEN
  ? { authorization: 'Bearer ' + process.env.OPENFGA_TEST_TOKEN } : {};
// Deletes this run's OpenFGA stores (brain-ripple/<runTag>-f<n>/...). Best effort: a failure is a warning only.
async function deleteRunStores() {
  if (!fgaUrl) return;
  try {
    let token = '';
    const ids: string[] = [];
    do {
      const page = await fetch(`${fgaUrl}/stores?page_size=100${token ? '&continuation_token=' + encodeURIComponent(token) : ''}`, { headers: fgaHeaders });
      if (!page.ok) throw new Error('listing stores: HTTP ' + String(page.status));
      const body = await page.json() as { stores: { id: string; name: string }[]; continuation_token?: string };
      ids.push(...body.stores.filter((store) => store.name.startsWith(`brain-ripple/${runTag}-`)).map((store) => store.id));
      token = body.continuation_token ?? '';
    } while (token);
    for (const id of ids) {
      const done = await fetch(`${fgaUrl}/stores/${encodeURIComponent(id)}`, { method: 'DELETE', headers: fgaHeaders });
      if (!done.ok) throw new Error('deleting a store: HTTP ' + String(done.status));
    }
    console.log(`Deleted ${String(ids.length)} OpenFGA test stores of this run.`);
  } catch (error) {
    console.log('Could not delete the OpenFGA test stores of this run: ' + (error instanceof Error ? error.message : String(error)));
  }
}

const started = Date.now();
const workers = Math.min(jobs, files.length);
console.log(`${String(files.length)} files on ${String(workers)} workers, each file on a fresh copy of ${template}`);
const queue = files.map((file, index) => ({
  file, database: `${template}_f${String(index + 1)}`, namespace: `${runTag}-f${String(index + 1)}`,
}));
const outcomes: Outcome[] = [];
const drop = (database: string) => admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await Promise.all(Array.from({ length: workers }, async (_, worker) => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { file, database, namespace } = next;
    const begin = Date.now();
    let code: number | null = null;
    let output = '';
    let audit: { code: number | null; output: string } = { code: null, output: '' };
    // Whatever fails here (the copy, a child process) fails this file only; the copy is dropped either way.
    try {
      await copy(database);
      ({ code, output } = await run(['--experimental-strip-types', '--test', file], database,
        { OPENFGA_TEST_STORE_NAMESPACE: namespace }));
      audit = await run(['--experimental-strip-types', 'src/audit-cli.ts', 'verify'], database);
    } catch (error) {
      output += '\nRunner error: ' + (error instanceof Error ? error.message : String(error));
    } finally {
      await drop(database).catch((error: unknown) => {
        output += '\nCould not drop ' + database + ': ' + (error instanceof Error ? error.message : String(error));
      });
    }
    const outcome = { file, worker: worker + 1, code, audit: audit.code, ms: Date.now() - begin, output };
    outcomes.push(outcome);
    // One file's whole output at a time, so lines of two files never interleave.
    const verdict = code === 0 && audit.code === 0 ? 'passed' : 'FAILED';
    console.log(`\n::group::${file} (worker ${String(outcome.worker)}, ${seconds(outcome.ms)} s, ${verdict})`);
    console.log(output.trimEnd());
    if (audit.output && audit.code !== 0) console.log('Audit chain check failed:\n' + audit.output.trimEnd());
    console.log('::endgroup::');
  }
}));
await admin.end();
await deleteRunStores();

console.log('\nIntegration files (seconds, worker; each includes its copy and audit check):');
for (const outcome of [...outcomes].sort((a, b) => b.ms - a.ms)) {
  const verdict = outcome.code !== 0 ? 'FAILED' : outcome.audit !== 0 ? 'AUDIT ' : 'ok    ';
  console.log(`  ${verdict} ${seconds(outcome.ms).padStart(6)}  w${String(outcome.worker)}  ${outcome.file}`);
}
const failed = outcomes.filter((outcome) => outcome.code !== 0 || outcome.audit !== 0).map((outcome) => outcome.file);
console.log(`Total ${seconds(Date.now() - started)} s.`);
if (failed.length) {
  console.error('Failed: ' + failed.join(', '));
  process.exit(1);
}
