// pnpm bridge:mock --as alice|bob|carol [--accounts claude:personal:sonnet,opus codex:personal:gpt-5]
//   --pair-fixture        sign in on the dev:demo fake-login API and pair (token kept in memory only)
//   --token-file <path>   or BRIDGE_TOKEN: use an existing Bridge token instead of pairing
//   --api <url>           default http://localhost:4310;  --web <url> default http://localhost:${WEB_PORT:-5173}
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';

import { startBridge, sleep } from './bridge.ts';
import { fixtureSignIn, pairBridge, PairingPending } from './pair.ts';
import { defaultAccounts, parseAccounts } from './scenario.ts';

const people = ['alice', 'bob', 'carol'] as const;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    as: { type: 'string' },
    accounts: { type: 'string', multiple: true },
    'pair-fixture': { type: 'boolean', default: false },
    'token-file': { type: 'string' },
    api: { type: 'string', default: process.env['BRIDGE_API_URL'] ?? `http://localhost:${process.env['API_PORT'] ?? '4310'}` },
    web: { type: 'string', default: `http://localhost:${process.env['WEB_PORT'] ?? '5173'}` },
    'heartbeat-ms': { type: 'string', default: '1000' },
    'max-tasks': { type: 'string', default: '5' },
  },
});

function chosenPerson(value: string | undefined): string {
  if (!value || !(people as readonly string[]).includes(value)) {
    console.error('Usage: pnpm bridge:mock --as alice|bob|carol [--pair-fixture] [--accounts engine:account:models ...]');
    process.exit(2);
  }
  return value;
}
const person = chosenPerson(values.as);
// "--accounts a b" arrives as one value plus positionals; accept both forms.
const accounts = parseAccounts(values.accounts?.length ? [...values.accounts.flatMap(item => item.split(/\s+/)), ...positionals].filter(Boolean) : defaultAccounts);
const log = (line: string) => { console.log(`[bridge-mock ${person}] ${line}`); };

async function obtainToken(): Promise<string> {
  if (values['token-file']) return readFileSync(values['token-file'], 'utf8').trim();
  if (process.env['BRIDGE_TOKEN']) return process.env['BRIDGE_TOKEN'];
  if (!values['pair-fixture']) {
    throw new Error('Give --pair-fixture (dev:demo), --token-file, or BRIDGE_TOKEN.');
  }
  let announced = false;
  for (;;) {
    try {
      const jar = await fixtureSignIn(values.api, values.web, person);
      const result = await pairBridge(values.api, values.web, jar, 'mock-' + person);
      log(`paired as ${result.bridge.id} (token in memory only)`);
      return result.token;
    } catch (error) {
      if (error instanceof PairingPending) {
        if (!announced) log('pairing API not available yet; idle, retrying every 15 s.');
        announced = true;
        await sleep(15000);
      } else {
        log(`waiting for the API: ${(error as Error).message}`);
        await sleep(2000);
      }
    }
  }
}

const token = await obtainToken();
const bridge = startBridge({
  apiUrl: values.api, token, accounts, log,
  features: accounts.some(item => item.engine === 'claude') ? ['staff_plan_v1'] : [],
  heartbeatMs: Number(values['heartbeat-ms']), maxTasks: Number(values['max-tasks']),
});
log(`online with ${accounts.map(item => `${item.engine}:${item.account}:${item.models.join(',')}`).join(' ')}`);
const shutdown = () => { void bridge.stop(); };
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
try {
  await bridge.done;
} catch (error) {
  log((error as Error).message);
  process.exitCode = 1;
}
