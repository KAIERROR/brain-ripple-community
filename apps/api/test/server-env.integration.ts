import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scheduleApiPaths } from '@brain-ripple/contracts/schedules';
import { checkProductionAuth, publicApiBase, serverAddress } from '../src/server-env.ts';

void test('local defaults stay as before: 127.0.0.1 and http://localhost:WEB_PORT', () => {
  assert.deepEqual(serverAddress({}, 5173), { webOrigin: 'http://localhost:5173', apiHost: '127.0.0.1' });
});

void test('a deployment sets the public https origin and listens on all addresses inside its container', () => {
  assert.deepEqual(serverAddress({ WEB_ORIGIN: 'https://brain.bell-tech.com', API_HOST: '0.0.0.0' }, 5173),
    { webOrigin: 'https://brain.bell-tech.com', apiHost: '0.0.0.0' });
  // A local test of the production setup (Caddy with tls internal) may use https on localhost too.
  assert.equal(serverAddress({ WEB_ORIGIN: 'https://localhost' }, 5173).webOrigin, 'https://localhost');
});

void test('WEB_ORIGIN must be exactly an origin, and https unless it is localhost', () => {
  for (const bad of ['brain.bell-tech.com', 'https://brain.bell-tech.com/', 'https://brain.bell-tech.com/app',
    'https://user@brain.bell-tech.com', 'http://brain.bell-tech.com', 'ftp://brain.bell-tech.com', '', 'https://']) {
    assert.throws(() => serverAddress({ WEB_ORIGIN: bad }, 5173), /WEB_ORIGIN/, bad);
  }
  assert.equal(serverAddress({ WEB_ORIGIN: 'http://127.0.0.1:8080' }, 5173).webOrigin, 'http://127.0.0.1:8080');
});

void test('links the API hands out (a schedule webhook) use the public origin when deployed, localhost when not', () => {
  const deployed = { WEB_ORIGIN: 'https://brain.bell-tech.com' };
  const hook = publicApiBase(deployed, serverAddress(deployed, 5173).webOrigin, 4310) + scheduleApiPaths.hook('sch_1');
  assert.equal(hook, 'https://brain.bell-tech.com/api/hooks/schedules/sch_1');
  assert.equal(publicApiBase({}, serverAddress({}, 5173).webOrigin, 4310), 'http://localhost:4310');
});

void test('API_HOST accepts only loopback or all addresses', () => {
  for (const bad of ['10.0.0.5', 'example.com', '', 'localhost']) {
    assert.throws(() => serverAddress({ API_HOST: bad }, 5173), /API_HOST/, bad);
  }
});

void test('L-2, L-3: production needs an https BETTER_AUTH_URL, its own BRIDGE_TOKEN_PEPPER and its own KB_SOURCE_EMAIL_HMAC_KEY; local runs are unchanged', () => {
  const secret = 'a'.repeat(64);
  const good = { NODE_ENV: 'production', BETTER_AUTH_URL: 'https://brain.bell-tech.com', BETTER_AUTH_SECRET: secret, BRIDGE_TOKEN_PEPPER: 'b'.repeat(64),
    KB_SOURCE_EMAIL_HMAC_KEY: 'c'.repeat(64) };
  assert.doesNotThrow(() => { checkProductionAuth(good); });
  for (const url of ['http://brain.bell-tech.com', 'http://localhost:4310', 'brain.bell-tech.com', '', undefined]) {
    assert.throws(() => { checkProductionAuth({ ...good, BETTER_AUTH_URL: url }); }, /BETTER_AUTH_URL must be an https URL/, String(url));
  }
  for (const pepper of [undefined, '', 'short']) {
    assert.throws(() => { checkProductionAuth({ ...good, BRIDGE_TOKEN_PEPPER: pepper }); }, /set BRIDGE_TOKEN_PEPPER/, String(pepper));
  }
  assert.throws(() => { checkProductionAuth({ ...good, BRIDGE_TOKEN_PEPPER: secret }); }, (error: Error) =>
    error.message.includes('BRIDGE_TOKEN_PEPPER must not be the same as BETTER_AUTH_SECRET') && !error.message.includes(secret));
  for (const key of [undefined, '', 'short']) {
    assert.throws(() => { checkProductionAuth({ ...good, KB_SOURCE_EMAIL_HMAC_KEY: key }); }, /set KB_SOURCE_EMAIL_HMAC_KEY/, String(key));
  }
  for (const other of [good.BETTER_AUTH_SECRET, good.BRIDGE_TOKEN_PEPPER]) {
    assert.throws(() => { checkProductionAuth({ ...good, KB_SOURCE_EMAIL_HMAC_KEY: other }); }, (error: Error) =>
      error.message.includes('KB_SOURCE_EMAIL_HMAC_KEY must not be the same as') && !error.message.includes(other));
  }
  // Development and tests: no NODE_ENV=production, so http and the derived pepper still work.
  assert.doesNotThrow(() => { checkProductionAuth({ BETTER_AUTH_URL: 'http://localhost:4310', BETTER_AUTH_SECRET: secret }); });
});
