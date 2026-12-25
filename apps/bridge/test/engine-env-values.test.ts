import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { databaseUrlValue, engineEnv, vcsEnv } from '../src/engine.ts';

// The same examples as scripts/child-env.test.mjs.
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

afterEach(() => { vi.unstubAllEnvs(); });

describe('what a Bridge passes on to the programs it starts', () => {
  it('leaves out a database address under an allowed name', () => {
    for (const value of databaseAddresses) {
      expect(databaseUrlValue.test(value), value).toBe(true);
      vi.stubEnv('LANG', value);
      vi.stubEnv('TERM', value);
      vi.stubEnv('GH_TOKEN', value);
      vi.stubEnv('HTTPS_PROXY', value);
      expect(engineEnv(), value).not.toHaveProperty('LANG');
      expect(engineEnv(), value).not.toHaveProperty('TERM');
      const vcs = vcsEnv();
      for (const name of ['LANG', 'TERM', 'GH_TOKEN', 'HTTPS_PROXY']) expect(vcs, `${name}=${value}`).not.toHaveProperty(name);
      expect(engineEnv()).toHaveProperty('PATH');
    }
  });

  it('keeps other addresses and empty values under an allowed name', () => {
    for (const value of otherValues) {
      expect(databaseUrlValue.test(value), value).toBe(false);
      vi.stubEnv('LANG', value);
      vi.stubEnv('HTTPS_PROXY', value);
      expect(engineEnv()['LANG']).toBe(value);
      expect(vcsEnv()['HTTPS_PROXY']).toBe(value);
    }
  });

  it('uses the same address pattern as the scripts that start a Bridge', () => {
    const script = readFileSync(new URL('../../../scripts/child-env.mjs', import.meta.url), 'utf8');
    expect(script).toContain(`export const databaseUrlValue = /${databaseUrlValue.source}/${databaseUrlValue.flags};`);
  });
});
