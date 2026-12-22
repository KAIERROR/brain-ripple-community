import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { bridgeEnv, bridgeNames, databaseUrlValue, windowsNames } from './child-env.mjs';

// The same examples as apps/bridge/test/engine-env-values.test.ts.
const databaseAddresses = [
  'postgres://member:fixture@db.example:5432/app',
  '  postgresql://member:fixture@127.0.0.1:5432/app  ',
  'POSTGRES://member:fixture@db.example/app',
  '\tPostgreSQL://member:fixture@db.example/app\n',
  'jdbc:postgresql://db.example:5432/app?user=member&password=fixture',
  ' JDBC:POSTGRESQL://db.example/app',
  'postgresql+asyncpg://member:fixture@db.example/app',
  'POSTGRESQL+PSYCOPG2://member:fixture@db.example/app',
];
const otherValues = ['https://proxy.example:8080', '', 'http://postgres.example:5432', 'postgres'];

// What dev:demo has in its own environment, besides what a Bridge needs.
const serverSettings = {
  DATABASE_URL: 'postgresql://member:fixture@127.0.0.1:54339/app',
  DATABASE_MIGRATION_URL: 'postgresql://owner:fixture@127.0.0.1:54339/app',
  E2E_APP_DATABASE_URL: 'postgresql://member:fixture@127.0.0.1:54339/app',
  OPENFGA_API_URL: 'http://127.0.0.1:8089',
  OPENFGA_API_TOKEN: 'fixture-openfga-token',
  BETTER_AUTH_SECRET: 'fixture-auth-secret',
  BETTER_AUTH_URL: 'http://localhost:5173',
  GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
  NODE_OPTIONS: '--require ./fixture.cjs',
  npm_config_user_agent: 'pnpm/12.18.0',
  npm_lifecycle_event: 'dev:demo',
  BRIDGE_TOKEN: 'fixture-bridge-token',
  APP_DB: 'postgres://member:fixture@127.0.0.1:54339/app',
};
const listed = Object.fromEntries(bridgeNames.map((name) => [name, 'value of ' + name]));

describe('the environment of a Bridge that dev:demo starts', () => {
  it('passes each listed name with its value', () => {
    expect(bridgeEnv({ ...listed }, 'linux')).toEqual(listed);
  });

  it('leaves out every name it does not list', () => {
    expect(bridgeEnv({ ...listed, ...serverSettings }, 'linux')).toEqual(listed);
    expect(bridgeEnv({ ...listed, ...serverSettings }, 'darwin')).toEqual(listed);
  });

  it('leaves out a database address under a listed name', () => {
    for (const value of databaseAddresses) {
      expect(databaseUrlValue.test(value), value).toBe(true);
      for (const name of ['GH_TOKEN', 'HTTPS_PROXY', 'LANG', 'CI']) {
        expect(bridgeEnv({ PATH: '/usr/bin', [name]: value }, 'linux'), `${name}=${value}`).toEqual({ PATH: '/usr/bin' });
      }
    }
  });

  it('keeps other addresses and empty values under a listed name', () => {
    for (const value of otherValues) {
      expect(databaseUrlValue.test(value), value).toBe(false);
      expect(bridgeEnv({ HTTPS_PROXY: value }, 'linux')).toEqual({ HTTPS_PROXY: value });
    }
  });

  it('on Windows, keeps the Windows names in any case and still leaves out the rest', () => {
    const windows = { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', comspec: 'cmd.exe', Temp: 'C:\\Temp', Home: 'C:\\Users\\member' };
    for (const name of windowsNames) expect(bridgeEnv({ [name]: 'x' }, 'win32'), name).toEqual({ [name]: 'x' });
    expect(bridgeEnv({ ...windows, ...serverSettings, Database_Url: 'x', GH_TOKEN: databaseAddresses[0] }, 'win32')).toEqual(windows);
  });

  it('outside Windows, keeps only the exact names', () => {
    expect(bridgeEnv({ Path: '/usr/bin', SystemRoot: 'C:\\Windows', home: '/home/member', PATH: '/usr/bin' }, 'linux'))
      .toEqual({ PATH: '/usr/bin' });
  });

  it('a process started with it sees none of the server settings and no database address', () => {
    const source = { ...process.env, ...serverSettings, GH_TOKEN: databaseAddresses[1], LANG: databaseAddresses[4] };
    const { status, stdout } = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
      { env: bridgeEnv(source), encoding: 'utf8' });
    expect(status).toBe(0);
    const seen = JSON.parse(stdout);
    for (const name of [...Object.keys(serverSettings), 'GH_TOKEN', 'LANG']) expect(seen, name).not.toHaveProperty(name);
    expect(Object.keys(seen).filter((name) => /^(?:DATABASE_|OPENFGA_|BETTER_AUTH|GOOGLE_|npm_)/i.test(name))).toEqual([]);
    expect(Object.entries(seen).filter(([, value]) => databaseUrlValue.test(value))).toEqual([]);
  });

  it('dev:demo starts every Bridge with it', () => {
    const dev = readFileSync(new URL('dev.mjs', import.meta.url), 'utf8');
    expect(dev).toContain("import { bridgeEnv as childBridgeEnv } from './child-env.mjs';");
    expect(dev).toContain('const bridgeEnv = childBridgeEnv();');
    const bridges = dev.split(/(?=label: )/).filter((part) => /^label: `bridge(?:-mock)? /.test(part));
    expect(bridges).toHaveLength(2);
    for (const bridge of bridges) expect(bridge).toMatch(/\n\s*env: bridgeEnv,\n/);
  });
});
