import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { attachmentRetentionDefaultDays } from '@brain-ripple/contracts/attachments';

import { memoryAuthz } from '../src/authz.ts';
import { databaseUrlSettings } from '../src/deployment-guard.ts';
import { attachmentLimits } from '../src/attachment-limits.ts';
import { defaultConnectionWaitMs, defaultStatementTimeoutMs, serverDbTimeouts, serverPoolOptions } from '../src/db-timeouts.ts';
import { serverAppOptions } from '../src/server-options.ts';
import type { ServerParts } from '../src/server-options.ts';
import { signInPoolOptions } from '../src/sign-in-db.ts';

const parts: ServerParts = {
  authz: memoryAuthz(),
  bridgeTokenPepper: 'FAKE-PEPPER-for-tests',
  schedules: {} as ServerParts['schedules'],
};

void test('ATTACHMENT_RETENTION_DAYS reaches the app options the Bridge claims are built from', () => {
  const options = serverAppOptions({ ATTACHMENT_RETENTION_DAYS: '30' }, parts);
  assert.equal(options.attachmentRetentionDays, 30);
  assert.equal(options.authz, parts.authz);
  assert.equal(options.bridgeTokenPepper, parts.bridgeTokenPepper);
  assert.equal(options.schedules, parts.schedules);
});

void test('unset or empty is the 365-day default, an invalid value stops the server', () => {
  assert.equal(serverAppOptions({}, parts).attachmentRetentionDays, attachmentRetentionDefaultDays);
  assert.equal(serverAppOptions({ ATTACHMENT_RETENTION_DAYS: ' ' }, parts).attachmentRetentionDays, 365);
  assert.throws(() => serverAppOptions({ ATTACHMENT_RETENTION_DAYS: '0' }, parts), /1 to 3650/);
  assert.throws(() => serverAppOptions({ ATTACHMENT_RETENTION_DAYS: '7d' }, parts), /1 to 3650/);
});

void test('the upload limits default to 500 MiB a member and 10 GiB a workspace, follow their settings, and refuse an invalid value', () => {
  const mib = 1024 * 1024;
  for (const env of [{}, { ATTACHMENT_MEMBER_DAILY_MIB: '', ATTACHMENT_WORKSPACE_MIB: ' ' }]) {
    assert.deepEqual(attachmentLimits(env), { memberDailyBytes: 500 * mib, workspaceBytes: 10 * 1024 * mib });
  }
  assert.deepEqual(attachmentLimits({ ATTACHMENT_MEMBER_DAILY_MIB: '1', ATTACHMENT_WORKSPACE_MIB: ' 1048576 ' }),
    { memberDailyBytes: mib, workspaceBytes: 1048576 * mib });
  for (const name of ['ATTACHMENT_MEMBER_DAILY_MIB', 'ATTACHMENT_WORKSPACE_MIB']) {
    for (const bad of ['0', '-1', '1.5', '500MiB', '1e3', '1048577', 'off']) {
      assert.throws(() => attachmentLimits({ [name]: bad }), new RegExp(name + ' must be a whole number of MiB from 1 to 1048576'), bad);
    }
  }
});

void test('the two keep times of member requests reach the app options, may be shorter and never longer', () => {
  const keep = (open?: string, closed?: string) => serverAppOptions({
    ...(open !== undefined && { MEMBER_REQUEST_OPEN_DAYS: open }), ...(closed !== undefined && { MEMBER_REQUEST_CLOSED_DAYS: closed }),
  }, parts).memberRequestKeep;
  assert.deepEqual(keep(), { openDays: 90, closedDays: 30 });
  assert.deepEqual(keep(' ', ''), { openDays: 90, closedDays: 30 });
  assert.deepEqual(keep('14', ' 7 '), { openDays: 14, closedDays: 7 });
  for (const value of ['91', '0', '-1', '7d', '1.5', '365']) assert.throws(() => keep(value), /MEMBER_REQUEST_OPEN_DAYS.*1 to 90/, value);
  for (const value of ['31', '0', 'never']) assert.throws(() => keep('90', value), /MEMBER_REQUEST_CLOSED_DAYS.*1 to 30/, value);
});

void test('STAFF_AI_PLAN reaches the orchestrator options, off by default, an invalid value stops the server', () => {
  assert.equal(serverAppOptions({}, parts).orchestration?.staffAiPlan, false);
  for (const value of ['', ' ', 'off', 'OFF', '0', 'false']) {
    assert.equal(serverAppOptions({ STAFF_AI_PLAN: value }, parts).orchestration?.staffAiPlan, false, value);
  }
  for (const value of ['on', 'On', '1', 'true', ' true ']) {
    assert.equal(serverAppOptions({ STAFF_AI_PLAN: value }, parts).orchestration?.staffAiPlan, true, value);
  }
  assert.throws(() => serverAppOptions({ STAFF_AI_PLAN: 'yes please' }, parts), /STAFF_AI_PLAN/);
  assert.throws(() => serverAppOptions({ STAFF_AI_PLAN: 'onn' }, parts), /STAFF_AI_PLAN/);
});

void test('STAFF_CHANGE_DRAFTS reaches the app options, off by default, an invalid value stops the server', () => {
  assert.equal(serverAppOptions({}, parts).staffChangeDrafts, false);
  for (const value of ['', ' ', 'off', 'OFF', '0', 'false']) {
    assert.equal(serverAppOptions({ STAFF_CHANGE_DRAFTS: value }, parts).staffChangeDrafts, false, value);
  }
  for (const value of ['on', 'On', '1', 'true', ' true ']) {
    assert.equal(serverAppOptions({ STAFF_CHANGE_DRAFTS: value }, parts).staffChangeDrafts, true, value);
  }
  for (const value of ['32', 'yes please', 'onn']) {
    assert.throws(() => serverAppOptions({ STAFF_CHANGE_DRAFTS: value }, parts), /STAFF_CHANGE_DRAFTS must be on or off/, value);
  }
});

void test('BRIDGE_REQUEST_LIMIT reaches the orchestrator options, off by default', () => {
  assert.equal(serverAppOptions({}, parts).orchestration?.limitBridgeRequests, false);
  for (const value of ['', ' ', 'off', 'OFF', '0', 'false']) {
    assert.equal(serverAppOptions({ BRIDGE_REQUEST_LIMIT: value }, parts).orchestration?.limitBridgeRequests, false, value);
  }
  for (const value of ['on', 'On', '1', 'true', ' true ']) {
    assert.equal(serverAppOptions({ BRIDGE_REQUEST_LIMIT: value }, parts).orchestration?.limitBridgeRequests, true, value);
  }
});

void test('a BRIDGE_REQUEST_LIMIT that is not on or off stops the server', () => {
  for (const value of ['32', 'yes please', 'onn', 'disabled']) {
    assert.throws(() => serverAppOptions({ BRIDGE_REQUEST_LIMIT: value }, parts), /BRIDGE_REQUEST_LIMIT must be on or off/, value);
  }
});

void test('AGENT_QUESTIONS reaches the orchestrator options, off by default', () => {
  assert.equal(serverAppOptions({}, parts).orchestration?.agentQuestions, false);
  for (const value of ['', ' ', 'off', 'OFF', '0', 'false']) {
    assert.equal(serverAppOptions({ AGENT_QUESTIONS: value }, parts).orchestration?.agentQuestions, false, value);
  }
  for (const value of ['on', 'On', '1', 'true', ' true ']) {
    assert.equal(serverAppOptions({ AGENT_QUESTIONS: value }, parts).orchestration?.agentQuestions, true, value);
  }
});

void test('an AGENT_QUESTIONS that is not on or off stops the server', () => {
  for (const value of ['32', 'yes please', 'onn', 'disabled']) {
    assert.throws(() => serverAppOptions({ AGENT_QUESTIONS: value }, parts), /AGENT_QUESTIONS must be on or off/, value);
  }
});

void test('DRIVE_ENABLED reaches the app options, off by default', () => {
  assert.equal(serverAppOptions({}, parts).driveEnabled, false);
  for (const value of ['', ' ', 'off', 'OFF', '0', 'false']) {
    assert.equal(serverAppOptions({ DRIVE_ENABLED: value }, parts).driveEnabled, false, value);
  }
  for (const value of ['on', 'On', '1', 'true', ' true ']) {
    assert.equal(serverAppOptions({ DRIVE_ENABLED: value }, parts).driveEnabled, true, value);
  }
});

void test('a DRIVE_ENABLED that is not on or off stops the server', () => {
  for (const value of ['32', 'yes please', 'onn', 'disabled']) {
    assert.throws(() => serverAppOptions({ DRIVE_ENABLED: value }, parts), /DRIVE_ENABLED must be on or off/, value);
  }
});

void test('TAKEOVER_APPROVAL_WAIT_MS reaches the app options, unset or blank is one hour, an invalid value stops the server', () => {
  const secret = 'FAKE-auth-secret-0123456789abcdef';
  const options = (wait?: string) => serverAppOptions({ ATTACHMENT_RETENTION_DAYS: '30', BETTER_AUTH_SECRET: secret,
    ...(wait === undefined ? {} : { TAKEOVER_APPROVAL_WAIT_MS: wait }) }, { ...parts, bridgeTokenPepper: '' });
  for (const [wait, expected] of [['1800000', 1_800_000], [undefined, 3_600_000], ['', 3_600_000], [' ', 3_600_000]] as const) {
    const set = options(wait);
    assert.equal(set.orchestration?.takeoverApprovalWaitMs, expected, String(wait));
    assert.equal(set.attachmentRetentionDays, 30, 'the retention days are kept');
    assert.deepEqual(set.serverSecrets, [secret], 'the secrets to mask are kept');
  }
  for (const bad of ['0', '14m', String(15 * 60_000 - 1), String(23 * 3_600_000 + 1)]) {
    assert.throws(() => options(bad), /15 minutes to 23 hours/, bad);
  }
});

void test('the auth secret, the Bridge token pepper, the source email key, the Google, GitHub and OpenFGA secrets and the database passwords are masked, short ones are not', () => {
  const env = {
    BETTER_AUTH_SECRET: 'FAKE-auth-secret-0123456789abcdef',
    BRIDGE_TOKEN_PEPPER: 'FAKE-env-pepper-0123456789',
    KB_SOURCE_EMAIL_HMAC_KEY: 'FAKE-source-email-key-0123456789',
    DATABASE_URL: 'postgres://app:FAKE%2Fdb-password-123@localhost:5432/app',
    GOOGLE_CLIENT_SECRET: 'GOCSPX-FAKEclientSecret0123456789', OPENFGA_API_TOKEN: 'FAKE-openfga-token-0123456789',
    GITHUB_CLIENT_SECRET: 'FAKE-github-client-secret-0123456789',
    DATABASE_MIGRATION_URL: 'postgres://owner:FAKE-migration-password-1@localhost:5432/app',
    DATABASE_SYNC_URL: 'postgres://sync:FAKE-sync-password-012345@localhost:5432/app',
  };
  const options = serverAppOptions(env, { ...parts, bridgeTokenPepper: 'FAKE-derived-pepper-0123456789' });
  assert.deepEqual(options.serverSecrets, [env.BETTER_AUTH_SECRET, env.BRIDGE_TOKEN_PEPPER,
    'FAKE-derived-pepper-0123456789', env.KB_SOURCE_EMAIL_HMAC_KEY, env.GOOGLE_CLIENT_SECRET, env.GITHUB_CLIENT_SECRET, env.OPENFGA_API_TOKEN, 'FAKE/db-password-123',
    'FAKE-migration-password-1', 'FAKE-sync-password-012345']);
  assert.equal(options.sourceEmailHmacKey, env.KB_SOURCE_EMAIL_HMAC_KEY, 'the folder previews get the key');
  // Unset, short (under 16 characters) or an unreadable URL: nothing to mask, nothing thrown.
  assert.deepEqual(serverAppOptions({ BETTER_AUTH_SECRET: 'short', DATABASE_URL: 'postgres://app:pw@localhost/app' },
    { ...parts, bridgeTokenPepper: 'short-pepper' }).serverSecrets, []);
  assert.deepEqual(serverAppOptions({ DATABASE_URL: 'not a url' }, { ...parts, bridgeTokenPepper: '' }).serverSecrets, []);
});

void test('the on-call address is masked as a whole', () => {
  const address = 'https://discord.com/api/webhooks/1234567890/not-a-real-token';
  for (const setting of [address, ' ' + address + ' ', address + '?thread_id=1']) {
    const { serverSecrets } = serverAppOptions({ ON_CALL_WEBHOOK_URL: setting }, { ...parts, bridgeTokenPepper: '' });
    assert.ok(serverSecrets?.includes(setting.trim()), setting);
  }
});

void test('the key in the on-call address is masked on its own', () => {
  const address = 'https://discord.com/api/webhooks/1234567890/not-a-real-token';
  for (const setting of [address, address + '?thread_id=1']) {
    const { serverSecrets } = serverAppOptions({ ON_CALL_WEBHOOK_URL: setting }, { ...parts, bridgeTokenPepper: '' });
    assert.deepEqual(serverSecrets, [setting, 'not-a-real-token'], setting);
  }
});

void test('a long id in the on-call address is masked on its own too', () => {
  const id = '1234567890123456789';
  const { serverSecrets } = serverAppOptions({ ON_CALL_WEBHOOK_URL: 'https://discord.com/api/webhooks/' + id + '/not-a-real-token' },
    { ...parts, bridgeTokenPepper: '' });
  assert.ok(serverSecrets?.includes(id));
});

void test('the password of every database URL setting is masked', () => {
  for (const name of databaseUrlSettings) {
    const secret = 'FAKE-' + name + '-password-0123';
    const env = { [name]: 'postgres://role:' + secret + '@localhost:5432/app' };
    assert.deepEqual(serverAppOptions(env, { ...parts, bridgeTokenPepper: '' }).serverSecrets, [secret], name);
  }
  assert.ok(databaseUrlSettings.includes('DATABASE_SYNC_URL'), 'the permission sync connection is one of them');
});

void test('the production entry uses chat.ts defaultRateLimits: it passes no rateLimits, whatever the environment', () => {
  const env = { NODE_ENV: 'test', CI: 'true', E2E: '1', FIXTURE: '1', RATE_LIMITS: 'off', RATE_LIMIT_FACTOR: '10',
    FIXTURE_RATE_FACTOR: '10', DISABLE_RATE_LIMITS: '1' };
  assert.equal('rateLimits' in serverAppOptions(env, parts), false);
  assert.equal('rateLimits' in serverAppOptions({}, parts), false);
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /rateLimits|RateLimiter|slidingWindowLimiter|fixture-rate-limits/);
  assert.match(server, /createAuthenticated\(db, \{[\s\S]*?\}, audit, \{ \.\.\.appOptions, authzSyncDb, authzPendingWait, signInDb \}\);/);
  assert.match(server, /^const signInDb = openSignInDb\(url\);$/m, 'sign-ins never fall back to the main pool');
});

void test('in src/, rateLimits is only read, falling back to defaultRateLimits, and nothing loads the fixture limits', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));
  assert.ok(files.includes('server.ts') && files.includes('app.ts'));
  const allowed = [
    /^export interface ChatOptions \{ rateLimits\?: Partial<Record<RateBucket, RateLimiter>> \}$/,
    /^const limiters = \{ \.\.\.defaultRateLimits\(\), \.\.\.options\.rateLimits \};$/,
  ];
  const fallback = /options\.rateLimits\?\.(\w+) \?\? defaultRateLimits\(\)\.(\w+)/g;
  for (const name of files) {
    const text = readFileSync(path.join(src, name), 'utf8');
    assert.doesNotMatch(text, /fixture-rate-limits|fixtureRateLimits|(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*['"`][^'"`]*\/test\//, name);
    if (/limiter|ratelimit/i.test(text)) assert.doesNotMatch(text,
      /\bprocess\s*(?:\??\.\s*(?:env\b|\[)|\[)|=\s*(?:globalThis\.)?process\b(?!\s*\??[.[])|\bfrom\s*['"](?:node:)?process['"]|import\.meta\.env|\b(?:Bun|Deno)\.env|\bgetenv\b/, name);
    for (const line of text.split('\n').map((each) => each.trim()).filter((each) => each.includes('rateLimits'))) {
      if (allowed.some((re) => re.test(line))) continue;
      const reads = [...line.matchAll(fallback)];
      assert.ok(reads.length > 0 && reads.every((read) => read[1] === read[2]), `${name}: ${line}`);
      assert.equal(line.split('rateLimits').length - 1, reads.length, `${name}: ${line}`);
    }
  }
});

void test('with the scheduler on, the server starts the daily expired session cleanup; SCHEDULER=off starts none', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(server, /^const scheduler = process\.env\.SCHEDULER === 'off' \? undefined : new Scheduler\(/m);
  const started = /^if \(scheduler\) \{\n([\s\S]*?)^\}$/m.exec(server)?.[1] ?? '';
  assert.match(started, /^ {2}await new SessionRetention\(db, \{ log: warn \}\)\.start\(scheduler\);$/m);
  assert.equal(server.match(/\bSessionRetention\(/g)?.length, 1, 'started in that block only');
  assert.match(server, /^const db = openDb\(url, /m, 'as the app role');
});

void test('the request pool has database limits unless the environment turns one off; a wrong value stops the server', () => {
  assert.deepEqual([defaultStatementTimeoutMs, defaultConnectionWaitMs], [60_000, 30_000]);
  assert.deepEqual(serverDbTimeouts({}), { statementTimeoutMs: 60_000, connectionWaitMs: 30_000 });
  assert.deepEqual(serverDbTimeouts({ DATABASE_STATEMENT_TIMEOUT_MS: '', DATABASE_CONNECTION_WAIT_MS: ' ' }),
    { statementTimeoutMs: 60_000, connectionWaitMs: 30_000 });
  assert.deepEqual(serverDbTimeouts({ DATABASE_STATEMENT_TIMEOUT_MS: '0', DATABASE_CONNECTION_WAIT_MS: '5000' }),
    { statementTimeoutMs: 0, connectionWaitMs: 5000 });
  for (const value of ['-1', '1.5', '60s', 'off']) {
    assert.throws(() => serverDbTimeouts({ DATABASE_STATEMENT_TIMEOUT_MS: value }), /DATABASE_STATEMENT_TIMEOUT_MS/);
    assert.throws(() => serverDbTimeouts({ DATABASE_CONNECTION_WAIT_MS: value }), /DATABASE_CONNECTION_WAIT_MS/);
  }
});

void test('the request pool options carry the statement and connection limits', () => {
  assert.deepEqual(serverPoolOptions({}).request, { statementTimeoutMs: 60_000, connectionWaitMs: 30_000 });
  assert.deepEqual(serverPoolOptions({ DATABASE_STATEMENT_TIMEOUT_MS: '0', DATABASE_CONNECTION_WAIT_MS: '5000' }).request,
    { statementTimeoutMs: 0, connectionWaitMs: 5000 });
});

void test('the authz sync pool options carry no statement or connection limit', () => {
  // The authz sync pool runs the sweeps, which may take longer statements.
  for (const env of [{}, { DATABASE_STATEMENT_TIMEOUT_MS: '5000', DATABASE_CONNECTION_WAIT_MS: '5000' }]) {
    assert.deepEqual(serverPoolOptions(env).authzSync, { max: 2, name: 'authz sync pool' });
  }
});

void test('the sign-in pool options are connections of its own with a short wait, and the statement limit of the request pool', () => {
  const own = { max: 6, name: 'sign-in pool', applicationName: 'brain_ripple_sign_in', connectionWaitMs: 2100 };
  assert.deepEqual(signInPoolOptions({}), { ...own, statementTimeoutMs: 60_000 });
  // The environment sets the statement limit only: the wait is sized for the answer to a sign-in.
  assert.deepEqual(signInPoolOptions({ DATABASE_STATEMENT_TIMEOUT_MS: '5000', DATABASE_CONNECTION_WAIT_MS: '30000' }),
    { ...own, statementTimeoutMs: 5000 });
});

void test('only the request pool gets the database limits; the authz sync pool keeps none', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const pools = [...server.matchAll(/^const (\w+) = openDb\((\w+), undefined, serverPoolOptions\(process\.env\)\.(\w+)\);$/gm)];
  assert.deepEqual(pools.map((pool) => pool.slice(1)), [['db', 'url', 'request'], ['authzSyncDb', 'syncUrl', 'authzSync']]);
  assert.equal(server.match(/\bopenDb\(/g)?.length, pools.length, 'the server opens no other pool');
});
