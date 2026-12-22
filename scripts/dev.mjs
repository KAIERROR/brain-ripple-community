import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const desktopDocker = '/Applications/Docker.app/Contents/Resources/bin/docker';
const desktopCompose = '/Applications/Docker.app/Contents/Resources/cli-plugins/docker-compose';
const docker = existsSync(desktopDocker) ? desktopDocker : 'docker';
const desktopSocket = join(homedir(), '.docker/run/docker.sock');
const localSocket = existsSync(desktopDocker) && existsSync(desktopSocket)
  ? desktopSocket : '/var/run/docker.sock';
function dockerEnv() {
  return { ...process.env, DOCKER_CONTEXT: '', DOCKER_HOST: `unix://${localSocket}` };
}
const pnpm = 'pnpm';
const compose = spawnSync(docker, ['compose', 'version'], { stdio: 'ignore', env: dockerEnv() }).status === 0
  ? [docker, ['compose']]
  : [desktopCompose, []];

function run(command, args, env = process.env, input) {
  const result = spawnSync(command, args, {
    stdio: input === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'], env, input,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed`, { cause: result.error });
  }
}

function runCompose(...args) {
  runComposeWithInput(undefined, ...args);
}

function runComposeWithInput(input, ...args) {
  if (compose[0] === desktopCompose && !existsSync(desktopCompose)) {
    throw new Error('Docker Compose v2 is required.');
  }
  run(compose[0], [...compose[1], '-f', 'docker-compose.yml', ...args], dockerEnv(), input);
}

const defaultOpenfgaToken = 'brain-ripple-local-openfga';
async function startOpenfga({ postgresService, database, migrateService, service, port, profile = [] }) {
  for (const file of ['scripts/postgres/local-roles.sql', 'scripts/postgres/openfga.sql']) {
    runComposeWithInput(readFileSync(file), ...profile, 'exec', '-T', postgresService,
      'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'brain_ripple', '-d', database);
  }
  runCompose('run', '--rm', '--no-deps', migrateService);
  runCompose(...profile, 'up', '-d', '--wait', '--wait-timeout', '90', service);
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  while (!(await healthy(`${url}/healthz`))) {
    if (Date.now() > deadline) throw new Error(`OpenFGA did not answer ${url}/healthz within 30 seconds.`);
    await sleep(500);
  }
  return { OPENFGA_API_URL: url, OPENFGA_API_TOKEN: process.env.OPENFGA_API_TOKEN ?? defaultOpenfgaToken };
}

function readScripts(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).scripts ?? {} : {};
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function healthy(url) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

const bridgeRestart = { delayMs: 5000, max: 5, stableMs: 60000 };

// True while the compose service's container is running. Errors from docker count as "unknown" (true),
// so a slow docker CLI never stops the demo by itself.
function containerRunning(service) {
  return new Promise(resolve => {
    execFile(compose[0], [...compose[1], '-f', 'docker-compose.yml', '--profile', 'demo', 'ps', '--status', 'running',
      '-q', service], { env: dockerEnv(), timeout: 10000 }, (error, stdout) => {
      resolve(error ? true : stdout.trim() !== '');
    });
  });
}

async function superviseApps(apps, healthUrl, databaseService = null) {
  const children = new Set();
  const pendingRestarts = new Map(); // timer → resolve of that app's promise
  let stopping = false;
  let failure = null;
  function signalAll(signal) {
    for (const child of children) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  }
  function stop(reason) {
    if (stopping) return;
    stopping = true;
    failure = reason;
    for (const [timer, resolve] of pendingRestarts) {
      clearTimeout(timer);
      resolve();
    }
    pendingRestarts.clear();
    signalAll('SIGTERM');
    setTimeout(() => signalAll('SIGKILL'), 10000).unref();
  }
  const onSignal = () => stop(null);
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  // Resolves when the app has ended for good (no restart left, or everything is stopping).
  function supervise(app) {
    return new Promise(resolve => {
      let restarts = 0;
      const run = () => {
        const startedAt = Date.now();
        const child = spawn(pnpm, app.args, {
          stdio: 'inherit', detached: process.platform !== 'win32', env: app.env,
        });
        children.add(child);
        let ended = false;
        const onEnd = (description, code, couldNotStart) => {
          if (ended) return;
          ended = true;
          children.delete(child);
          if (stopping) { resolve(); return; }
          if (!app.restart) {
            stop({
              message: couldNotStart
                ? `${app.label} could not start: ${description}`
                : `${app.label} exited unexpectedly (${description}).`,
              code,
            });
            resolve();
            return;
          }
          // A run that stayed up for a while resets the count, so rare failures never use up the restarts.
          if (Date.now() - startedAt >= app.restart.stableMs) restarts = 0;
          if (restarts >= app.restart.max) {
            console.error(`${app.label} exited (${description}) after ${restarts} restarts; leaving it stopped. ` +
              'The API, web and database keep running.');
            resolve();
            return;
          }
          restarts += 1;
          console.error(`${app.label} exited (${description}); restarting in ${app.restart.delayMs / 1000} s ` +
            `(${restarts}/${app.restart.max}). The API, web and database keep running.`);
          const timer = setTimeout(() => {
            pendingRestarts.delete(timer);
            run();
          }, app.restart.delayMs);
          pendingRestarts.set(timer, resolve);
        };
        child.once('error', error => onEnd(error.message, 1, true));
        child.once('exit', (code, signal) => onEnd(signal ?? `code ${code}`, code || 1, false));
      };
      run();
    });
  }
  const exits = apps.map(supervise);
  const monitor = (async () => {
    if (!healthUrl) return;
    const deadline = Date.now() + 90000;
    while (!stopping && !(await healthy(healthUrl))) {
      if (Date.now() > deadline) {
        stop({ message: `API did not answer ${healthUrl} within 90 seconds.`, code: 1 });
        return;
      }
      await sleep(1000);
    }
    let misses = 0;
    let databaseMisses = 0;
    while (!stopping) {
      await sleep(2000);
      misses = (await healthy(healthUrl)) ? 0 : misses + 1;
      if (misses >= 3 && !stopping) {
        stop({ message: `API stopped answering ${healthUrl}; it probably crashed.`, code: 1 });
      }
      if (databaseService) {
        databaseMisses = (await containerRunning(databaseService)) ? 0 : databaseMisses + 1;
        if (databaseMisses >= 2 && !stopping) {
          stop({ message: `The ${databaseService} database container stopped.`, code: 1 });
        }
      }
    }
  })();
  await Promise.all(exits);
  stopping = true;
  await monitor;
  process.removeListener('SIGINT', onSignal);
  process.removeListener('SIGTERM', onSignal);
  if (failure) {
    console.error(`${failure.message} Stopped all dev processes.`);
    process.exitCode = failure.code;
  }
}

async function startApps(googleSecret, apiPort, githubSecret) {
  const packages = [
    { name: '@brain-ripple/api', path: 'apps/api/package.json' },
    { name: '@brain-ripple/web', path: 'apps/web/package.json' },
  ];
  const available = packages.filter(({ path }) => {
    if (readScripts(path).dev) return true;
    console.warn(`Skipping ${path}: dev script is pending.`);
    return false;
  });
  if (available.length === 0) return;
  await superviseApps(available.map(({ name }) => ({
    label: name,
    args: ['--filter', name, 'run', 'dev'],
    env: name === '@brain-ripple/api' && (googleSecret || githubSecret)
      ? { ...process.env, ...(googleSecret && { GOOGLE_CLIENT_SECRET: googleSecret }),
        ...(githubSecret && { GITHUB_CLIENT_SECRET: githubSecret }) }
      : process.env,
  })), available.some(({ name }) => name === '@brain-ripple/api')
    ? `http://127.0.0.1:${apiPort}/health` : null, 'postgres');
}

function portSetting(name, fallback) {
  const value = process.env[name] ?? fallback;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a port between 1 and 65535.`);
  }
  return port;
}

function probe(port, host) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', error => {
      if (error.code === 'EADDRINUSE') resolve(false);
      else if (error.code === 'EAFNOSUPPORT' && host === '::') resolve(true);
      else reject(error);
    });
    server.listen({ port, host, ipv6Only: host === '::' }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function requireFreePort(name, port, hosts) {
  for (const host of hosts) {
    if (!(await probe(port, host))) {
      const databaseHint = name === 'POSTGRES_PORT' ? ' and update both database URLs to match' : '';
      throw new Error(`Port ${port} is already in use. Set ${name} in .env${databaseHint} or free the port yourself.`);
    }
  }
}

function ownPostgresIsPublished(port, service = 'postgres', containerPort = '5432') {
  const result = spawnSync(compose[0], [...compose[1], '-f', 'docker-compose.yml', '--profile', 'demo',
    'port', service, containerPort], { encoding: 'utf8', env: dockerEnv() });
  return result.status === 0 && result.stdout.trim() === `127.0.0.1:${port}`;
}

function composeProject() {
  const result = spawnSync(compose[0], [...compose[1], '-f', 'docker-compose.yml', 'config', '--format', 'json'],
    { encoding: 'utf8', env: dockerEnv() });
  if (result.status !== 0) throw new Error('docker compose config failed.');
  return JSON.parse(result.stdout).name;
}

function requireDocker(command) {
  if (spawnSync(docker, ['info'], { stdio: 'ignore', timeout: 10000, env: dockerEnv() }).status !== 0) {
    throw new Error(`Start Docker locally and verify docker info before running ${command}.`);
  }
}

// Multi-user demo: separate database on 54339 and the fake-login fixture API.
// Never touches the dev:up database; the fixture itself refuses port 54329.
async function demo() {
  const api = portSetting('API_PORT', '4310');
  const web = portSetting('WEB_PORT', '5173');
  const postgres = portSetting('DEMO_POSTGRES_PORT', '54339');
  const openfga = portSetting('OPENFGA_PORT', '8089');
  if (postgres === 54329) throw new Error('DEMO_POSTGRES_PORT must not be the dev:up database port 54329.');
  if (new Set([api, web, postgres, openfga]).size !== 4) {
    throw new Error('API_PORT, WEB_PORT, DEMO_POSTGRES_PORT, and OPENFGA_PORT must use different ports.');
  }
  const bridges = demoBridges();
  // DEMO_RUNNER=mock (default) | fake | local. local runs DEMO_LOCAL_PERSON (default alice) with the real AI.
  const runner = process.env.DEMO_RUNNER ?? 'mock';
  if (!['mock', 'fake', 'local'].includes(runner)) throw new Error(`DEMO_RUNNER accepts mock, fake, and local; got "${runner}".`);
  const localPerson = process.env.DEMO_LOCAL_PERSON ?? 'alice';
  requireDocker('dev:demo');
  await requireFreePort('API_PORT', api, ['0.0.0.0', '::']);
  await requireFreePort('WEB_PORT', web, ['0.0.0.0', '::']);
  if (!ownPostgresIsPublished(postgres, 'postgres-demo')) {
    await requireFreePort('DEMO_POSTGRES_PORT', postgres, ['127.0.0.1']);
  }
  if (!ownPostgresIsPublished(openfga, 'openfga-demo', '8080')) {
    await requireFreePort('OPENFGA_PORT', openfga, ['127.0.0.1']);
  }
  const database = `127.0.0.1:${postgres}/brain_ripple_demo`;
  const appUrl = `postgresql://brain_ripple_app:brain_ripple_app@${database}`;
  const env = {
    ...process.env,
    DEMO_POSTGRES_PORT: String(postgres),
    API_PORT: String(api),
    WEB_PORT: String(web),
    DATABASE_URL: appUrl,
    DATABASE_MIGRATION_URL: `postgresql://brain_ripple:brain_ripple@${database}`,
    E2E_APP_DATABASE_URL: appUrl,
  };
  process.env.DEMO_POSTGRES_PORT = String(postgres);
  process.env.OPENFGA_PORT = String(openfga);
  runCompose('--profile', 'demo', 'up', '-d', '--wait', '--wait-timeout', '90', 'postgres-demo');
  try {
    Object.assign(env, await startOpenfga({
      postgresService: 'postgres-demo', database: 'brain_ripple_demo', migrateService: 'openfga-demo-migrate',
      service: 'openfga-demo', port: openfga, profile: ['--profile', 'demo'],
    }));
    for (const name of ['db:migrate', 'db:seed']) run(pnpm, ['run', name], env);
    console.log(`Demo ready soon: open http://localhost:${web}/?as=alice, ?as=bob, ?as=carol, or ?as=dave.`);
    console.log(bridges.length
      ? `Bridges (${runner}${runner === 'local' ? ': ' + localPerson + ' uses this computer\'s AI' : ''}): ${bridges.join(', ')} (pairing tokens stay in memory).`
      : 'Mock Bridges: none (DEMO_BRIDGES is empty).');
    // Bridges get only what they need: no database URLs or OpenFGA token.
    const bridgeEnv = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:DATABASE_|OPENFGA_|BETTER_AUTH|GOOGLE_)|^E2E_APP_DATABASE_URL$/.test(key)));
    await superviseApps([
      {
        label: 'fixture API',
        args: ['--filter', '@brain-ripple/api', 'exec', 'node', '--experimental-strip-types', 'test/desktop-fixture.ts'],
        env,
      },
      // DEMO_WEB=built serves the built app (CI's agent acceptance: the dev server was too slow to sign in under load).
      {
        label: '@brain-ripple/web',
        args: ['--filter', '@brain-ripple/web', 'run', process.env.DEMO_WEB === 'built' ? 'serve:built' : 'dev'],
        env,
      },
      ...bridges.map(person => runner === 'mock' || (runner === 'local' && person !== localPerson) ? ({
        label: `bridge-mock ${person}`,
        args: ['--filter', '@brain-ripple/bridge-mock', 'exec', 'node', '--experimental-strip-types', 'src/cli.ts',
          '--as', person, '--pair-fixture', '--api', `http://localhost:${api}`, '--web', `http://localhost:${web}`,
          ...(process.env.DEMO_BRIDGE_ACCOUNTS ? ['--accounts', ...process.env.DEMO_BRIDGE_ACCOUNTS.split(/\s+/)] : [])],
        env: bridgeEnv,
        restart: bridgeRestart,
      }) : ({
        label: `bridge ${person}`,
        args: ['--filter', '@brain-ripple/bridge', 'exec', 'node', '--experimental-strip-types', 'src/cli.ts',
          '--pair-fixture', person, '--api', `http://localhost:${api}`, '--web', `http://localhost:${web}`,
          ...(runner === 'fake' ? ['--fake-engines', process.env.DEMO_BRIDGE_ACCOUNTS ?? ''] : [])],
        env: bridgeEnv,
        restart: bridgeRestart,
      })),
    ], `http://127.0.0.1:${api}/health`, 'postgres-demo');
  } finally {
    runCompose('--profile', 'demo', 'stop', 'openfga-demo', 'postgres-demo');
  }
}

// DEMO_BRIDGES=alice,bob starts only those mock Bridges (e.g. to test "Carol offline"). Empty → none.
function demoBridges() {
  const value = process.env.DEMO_BRIDGES ?? 'alice,bob,carol';
  const people = value.split(',').map(item => item.trim()).filter(Boolean);
  for (const person of people) {
    if (!['alice', 'bob', 'carol'].includes(person)) {
      throw new Error(`DEMO_BRIDGES accepts alice, bob, and carol; got "${person}".`);
    }
  }
  return [...new Set(people)];
}

async function main() {
  const googleSecret = process.env.GOOGLE_CLIENT_SECRET;
  const githubSecret = process.env.GITHUB_CLIENT_SECRET;
  if (existsSync('.env')) process.loadEnvFile('.env');
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GITHUB_CLIENT_SECRET;
  switch (process.argv[2]) {
    case 'up': {
      const api = portSetting('API_PORT', '4310');
      const web = portSetting('WEB_PORT', '5173');
      const postgres = portSetting('POSTGRES_PORT', '54329');
      const openfga = portSetting('OPENFGA_PORT', '8089');
      if (new Set([api, web, postgres, openfga]).size !== 4) {
        throw new Error('API_PORT, WEB_PORT, POSTGRES_PORT, and OPENFGA_PORT must use different ports.');
      }
      const localDatabase = `127.0.0.1:${postgres}/brain_ripple`;
      process.env.DATABASE_URL ??= `postgresql://brain_ripple_app:brain_ripple_app@${localDatabase}`;
      process.env.DATABASE_MIGRATION_URL ??= `postgresql://brain_ripple:brain_ripple@${localDatabase}`;
      for (const variable of ['DATABASE_URL', 'DATABASE_MIGRATION_URL']) {
        const database = URL.parse(process.env[variable]);
        if (!database || database.protocol !== 'postgresql:' ||
            !['127.0.0.1', 'localhost'].includes(database.hostname) ||
            database.port !== String(postgres) || database.pathname !== '/brain_ripple') {
          throw new Error(`${variable} must point to the local Brain Ripple database on port ${postgres}.`);
        }
      }
      requireDocker('dev:up');
      await requireFreePort('API_PORT', api, ['0.0.0.0', '::']);
      await requireFreePort('WEB_PORT', web, ['0.0.0.0', '::']);
      if (!ownPostgresIsPublished(postgres)) {
        await requireFreePort('POSTGRES_PORT', postgres, ['127.0.0.1']);
      }
      if (!ownPostgresIsPublished(openfga, 'openfga', '8080')) {
        await requireFreePort('OPENFGA_PORT', openfga, ['127.0.0.1']);
      }
      process.env.OPENFGA_PORT = String(openfga);
      runCompose('up', '-d', '--wait', '--wait-timeout', '90', 'postgres');
      // The API starts only after OpenFGA passes its health check.
      Object.assign(process.env, await startOpenfga({
        postgresService: 'postgres', database: 'brain_ripple', migrateService: 'openfga-migrate',
        service: 'openfga', port: openfga,
      }));
      const scripts = readScripts('package.json');
      for (const name of ['db:migrate', 'db:seed']) {
        if (scripts[name]) run(pnpm, ['run', name]);
        else console.warn(`Skipping ${name}: not defined.`);
      }
      await startApps(googleSecret, api, githubSecret);
      break;
    }
    case 'demo':
      await demo();
      break;
    case 'down':
      runCompose('--profile', 'demo', 'down');
      break;
    case 'reset': {
      if (!process.stdin.isTTY) throw new Error('dev:reset requires an interactive terminal.');
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await prompt.question('Delete all local Brain Ripple PostgreSQL data? Type reset to confirm: ');
      prompt.close();
      if (answer === 'reset') runCompose('down', '--volumes');
      else console.log('Reset cancelled.');
      break;
    }
    case 'demo:reset': {
      if (!process.stdin.isTTY) throw new Error('dev:demo:reset requires an interactive terminal.');
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await prompt.question('Delete the demo PostgreSQL data (port 54339 database)? Type reset to confirm: ');
      prompt.close();
      if (answer !== 'reset') {
        console.log('Reset cancelled.');
        break;
      }
      runCompose('--profile', 'demo', 'rm', '--stop', '--force', 'openfga-demo', 'postgres-demo');
      const volume = `${composeProject()}_postgres-demo-data`;
      const removed = spawnSync(docker, ['volume', 'rm', volume], { encoding: 'utf8', env: dockerEnv() });
      if (removed.status !== 0 && !/no such volume/i.test(removed.stderr)) {
        throw new Error(`Could not remove ${volume}: ${removed.stderr.trim()}`);
      }
      console.log('Demo database removed. The next dev:demo creates a fresh one.');
      break;
    }
    default:
      throw new Error('Usage: node scripts/dev.mjs up|down|reset|demo|demo:reset');
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
