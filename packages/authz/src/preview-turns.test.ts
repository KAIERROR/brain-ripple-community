// How the previews of one process share the checks they may have in flight. Against a stand-in for OpenFGA that does
// with each batch what the test says. The real OpenFGA: apps/api/test/kb-import-preview.integration.ts.
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { createAuthz, loadModel, type AuthzOptions, type TenantAuthz } from './index.ts';

const modelId = '01JYYYYYYYYYYYYYYYYYYYYYYY';
const stores = { tnt_first: '01JXAAAAAAAAAAAAAAAAAAAAAA', tnt_second: '01JXBBBBBBBBBBBBBBBBBBBBBB' };
type Tenant = keyof typeof stores;
/** `open`: the service has neither answered it nor lost its connection. */
interface Batch { tenant: string; ids: string[]; response: ServerResponse; open: boolean }
/** Every batch the service got, in order. */
const asked: Batch[] = [];
let serve: (batch: Batch) => void;

const headers = { 'content-type': 'application/json' };
function reply(batch: Batch, status: number, body: unknown) {
  batch.open = false;
  batch.response.writeHead(status, headers).end(JSON.stringify(body));
}
const answer = (batch: Batch) => { reply(batch, 200, { result: Object.fromEntries(batch.ids.map(id => [id, { allowed: true }])) }); };
const refuse = (batch: Batch) => { reply(batch, 500, { code: 'internal_error', message: 'refused' }); };
const hold = () => undefined;

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const { pathname } = new URL(request.url ?? '', 'http://openfga.test');
    const json = (body: unknown) => { response.writeHead(200, headers).end(JSON.stringify(body)); };
    if (pathname === '/stores') {
      json({ stores: Object.entries(stores).map(([tenant, id]) => ({ id, name: `brain-ripple/${tenant}`,
        created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z' })), continuation_token: '' });
      return;
    }
    if (pathname.endsWith('/authorization-models')) {
      json({ authorization_models: [{ id: modelId, ...loadModel() }], continuation_token: '' });
      return;
    }
    const tenant = Object.entries(stores).find(([, id]) => pathname === `/stores/${id}/batch-check`)?.[0] ?? pathname;
    const { checks } = JSON.parse(Buffer.concat(chunks).toString()) as { checks: { correlation_id: string }[] };
    const batch: Batch = { tenant, ids: checks.map(check => check.correlation_id), response, open: true };
    response.on('close', () => { batch.open = false; });
    asked.push(batch);
    serve(batch);
  });
});
beforeAll(async () => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); });
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { asked.length = 0; serve = hold; });

/** Each call makes a client of its own. */
const client = (tenant: Tenant, options: Pick<AuthzOptions, 'timeoutMs' | 'onError'> = {}) => createAuthz({
  apiUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, timeoutMs: 10_000, setupTimeoutMs: 10_000, ...options,
}).ensureStore(tenant);
const people = (count: number) => Array.from({ length: count }, (_, at) => `usr_${String(at).padStart(2, '0')}`);
/** A preview of one kind of document: one check for each person. */
const preview = (authz: TenantAuthz, checks: number, signal?: AbortSignal) =>
  authz.previewKbReaders(people(checks), { kind: 'tenant', channel_id: null, owner_id: null }, [{ level: 'internal', shares: [] }], signal);
/** The batch with this number, once the service has it. */
const batchAt = (at: number) => vi.waitFor(() => {
  const batch = asked[at];
  if (!batch) throw new Error(`the service has no batch ${String(at)}`);
  return batch;
}, { timeout: 10_000, interval: 5 });
const tenantsAsked = () => asked.map(({ tenant }) => tenant);
/** How a preview ended. One that does not end is told apart here, not by the time limit of the test. */
const outcome = (made: Promise<unknown>) => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>(resolve => { timer = setTimeout(() => { resolve('still waiting'); }, 10_000); });
  return Promise.race([made.then(() => 'answered', () => 'refused'), late]).finally(() => { clearTimeout(timer); });
};

it('the previews of two clients, for two workspaces, have at most 5 checks in flight together', async () => {
  let most = 0;
  serve = batch => {
    most = Math.max(most, asked.filter(({ open }) => open).reduce((sum, { ids }) => sum + ids.length, 0));
    // Long enough for every batch that may go out now to arrive.
    setTimeout(() => { answer(batch); }, 50);
  };
  const [first, second] = await Promise.all([client('tnt_first'), client('tnt_second')]);
  expect(await Promise.all([preview(first, 12), preview(second, 12)])).toEqual([[people(12)], [people(12)]]);
  expect(asked.reduce((sum, { ids }) => sum + ids.length, 0)).toBe(24);
  expect(most).toBe(5);
}, 30_000);

it('previews take turns batch by batch, so a small one does not wait for the whole of a large one', async () => {
  const [first, second] = await Promise.all([client('tnt_first'), client('tnt_second')]);
  const large = preview(first, 20);
  const held = await batchAt(0);
  const small = preview(second, 5);
  serve = answer;
  answer(held);
  await Promise.all([large, small]);
  expect(tenantsAsked()).toEqual(['tnt_first', 'tnt_second', 'tnt_first', 'tnt_first', 'tnt_first']);
}, 30_000);

it('the wait for a turn does not use up the time a batch has for its answer', async () => {
  const [patient, brief] = await Promise.all([client('tnt_first'), client('tnt_second', { timeoutMs: 2000 })]);
  const before = outcome(preview(patient, 5));
  const held = await batchAt(0);
  const waiting = outcome(preview(brief, 5));
  await new Promise(resolve => { setTimeout(resolve, 2500); });
  expect(asked.length).toBe(1);
  serve = answer;
  answer(held);
  expect(await Promise.all([before, waiting])).toEqual(['answered', 'answered']);
}, 30_000);

it('a preview whose caller gave up sends no further batch, and one that still waits for a turn sends none', async () => {
  const [first, second] = await Promise.all([client('tnt_first'), client('tnt_second')]);
  const givingUp = new AbortController();
  const large = outcome(preview(first, 20, givingUp.signal));
  const held = await batchAt(0);
  const waiting = outcome(preview(second, 5, givingUp.signal));
  givingUp.abort();
  serve = answer;
  answer(held);
  expect(await Promise.all([large, waiting])).toEqual(['refused', 'refused']);
  expect(asked.length).toBe(1);
  expect(await outcome(preview(second, 5))).toBe('answered');
}, 30_000);

it('a preview that ends because its caller gave up is refused and not reported', async () => {
  const reported: string[] = [];
  const authz = await client('tnt_first', { onError: operation => reported.push(operation) });
  const givingUp = new AbortController();
  const asking = outcome(preview(authz, 20, givingUp.signal));
  const held = await batchAt(0);
  const waiting = outcome(preview(authz, 5, givingUp.signal));
  givingUp.abort();
  answer(held);
  expect(await Promise.all([asking, waiting])).toEqual(['refused', 'refused']);
  expect(reported).toEqual([]);
}, 30_000);

it('a preview with a failed batch is reported once, also when its caller gave up before the batch failed', async () => {
  const reported: string[] = [];
  const authz = await client('tnt_first', { onError: operation => reported.push(operation) });
  for (const gaveUp of [false, true]) {
    asked.length = 0;
    reported.length = 0;
    const givingUp = new AbortController();
    const failing = outcome(preview(authz, 20, givingUp.signal));
    const held = await batchAt(0);
    if (gaveUp) givingUp.abort();
    refuse(held);
    expect(await failing).toBe('refused');
    expect(reported).toEqual(['previewKbReaders']);
  }
}, 30_000);

it('after a failed batch a preview asks nothing more, and the other previews go on', async () => {
  const [first, second] = await Promise.all([client('tnt_first'), client('tnt_second')]);
  serve = batch => { if (asked.length === 1) refuse(batch); else answer(batch); };
  const failing = outcome(preview(first, 20));
  const other = outcome(preview(second, 12));
  expect(await Promise.all([failing, other])).toEqual(['refused', 'answered']);
  expect(tenantsAsked()).toEqual(['tnt_first', 'tnt_second', 'tnt_second', 'tnt_second']);
}, 30_000);

it('a batch whose answer never ends is cut off at its deadline, and the next preview gets its turn', async () => {
  const [brief, patient] = await Promise.all([client('tnt_first', { timeoutMs: 1000 }), client('tnt_second')]);
  serve = ({ response }) => {
    response.writeHead(200, headers);
    const blanks = setInterval(() => { response.write(' '); }, 50);
    response.on('close', () => { clearInterval(blanks); });
  };
  const endless = outcome(preview(brief, 20));
  const next = outcome(preview(patient, 5));
  const cutOff = await batchAt(0);
  serve = answer;
  expect(await Promise.all([endless, next])).toEqual(['refused', 'answered']);
  expect(tenantsAsked()).toEqual(['tnt_first', 'tnt_second']);
  await vi.waitFor(() => { expect(cutOff.open).toBe(false); }, 10_000);
}, 30_000);

it('a preview whose batch cannot be sent gives its turn back', async () => {
  // A request takes whole milliseconds only.
  const [unsendable, other] = await Promise.all([client('tnt_first', { timeoutMs: 1000.5 }), client('tnt_second')]);
  serve = answer;
  expect(await outcome(preview(unsendable, 5))).toBe('refused');
  expect(asked.length).toBe(0);
  expect(await outcome(preview(other, 5))).toBe('answered');
}, 30_000);
