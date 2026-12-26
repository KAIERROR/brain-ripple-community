import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { kbSourceRecord, kbSpaceList } from '@brain-ripple/contracts/kb';
import type { Tier } from '@brain-ripple/contracts/members';
import { syncKnowledgeOnce } from '../../bridge/src/kb-sync.ts';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openDb } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { kbEmbedDocQueue, kbEmbedQueue, kbVectorDims, startKbVectors } from '../src/kb-vectors.ts';
import type { KbEmbedder, KbExclusions, KbVectors } from '../src/kb-vectors.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { Scheduler } from '../src/scheduler.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz, saveSpace } from './kb-space-fixture.ts';
import { confirmedPair } from './pair-confirmed.ts';

export const url = process.env.DATABASE_URL;
export const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
export const db = openDb(url);
export const admin = openDb(adminUrl);
export const fgaUrl = process.env.OPENFGA_TEST_URL;
export const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : previewingMemoryAuthz(),
  () => undefined);

export const suffix = randomUUID().slice(0, 8);
export const tenantId = 'tnt_s5v01_' + suffix;
export const otherTenant = 'tnt_s5v01b_' + suffix;
export const tiers: Record<'alice' | 'bob' | 'carol', Tier> = { alice: 'core', bob: 'inner', carol: 'outer' };
export type Who = keyof typeof tiers | 'mallory';
export const ids: Record<Who, string> = {
  alice: 'usr_s5v01_alice_' + suffix, bob: 'usr_s5v01_bob_' + suffix, carol: 'usr_s5v01_carol_' + suffix,
  mallory: 'usr_s5v01_mallory_' + suffix,
};
export const email = (who: Who) => ids[who] + '@example.test';
export const sessionOf = (who: Who) => ({ tenantId: who === 'mallory' ? otherTenant : tenantId, userId: ids[who] });

// ---- Fake embedder: hashed character pairs and single characters, unit length. Counts calls per kind. ----------
export function fakeVector(text: string) {
  const vector = new Float32Array(kbVectorDims);
  const chars = Array.from(text.toLowerCase().replace(/\s+/g, ''));
  const bump = (term: string, weight: number) => {
    const digest = createHash('sha256').update(term).digest();
    const index = digest.readUInt16BE(0) % kbVectorDims;
    vector[index] = (vector[index] ?? 0) + weight;
  };
  chars.forEach((char, index) => {
    bump(char, 0.3);
    if (index + 1 < chars.length) bump(char + (chars[index + 1] ?? ''), 1);
  });
  const norm = Math.hypot(...vector) || 1;
  return vector.map((value) => value / norm);
}
export const calls = { passage: 0, query: 0, passageTexts: 0 };
export function fakeEmbedder(version = '1'): KbEmbedder {
  return {
    model: { name: 'fake-embed', version, dims: kbVectorDims },
    embed(texts, kind = 'passage') {
      if (kind === 'passage') {
        calls.passage += 1;
        calls.passageTexts += texts.length;
      } else calls.query += 1;
      const bad = (text: string) => text.includes('壞向量') || (version === '2' && text.includes('會議室'));
      return Promise.resolve(texts.map((text) => bad(text) ? new Float32Array(kbVectorDims).fill(Number.NaN) : fakeVector(text)));
    },
  };
}

export const patterns: string[] = ['*薪資*'];
export const exclusions: KbExclusions = {
  patterns: () => Promise.resolve([...patterns]),
  excluded: (path, list) => list.some((pattern) =>
    new RegExp('^' + pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(path)),
};

export const kb = new KbService(db, sync, () => undefined);
export const pepper = 'test-pepper-' + suffix;
export const app = createApp(db, (request) => {
  const who = request.headers.get('cookie') as Who | null;
  return Promise.resolve(who && who in ids ? sessionOf(who) : null);
}, audit, { authzSync: sync, kb, sourceEmailHmacKey: fakeSourceEmailKey, bridgeTokenPepper: pepper,
  rateLimits: { importPreview: slidingWindowLimiter(1000, 1000) }, orchestrator: new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined }) });
export const scheduler = new Scheduler({ connectionString: url, log: () => undefined, pollingIntervalSeconds: 0.5 });
export const jobLog: string[] = [];
export let vectors: KbVectors;
export let server: Server;
export let base = '';
export let token = '';
export let sourceId = '';

// The fixture vault, committed to a local git repo.
export const vault = mkdtempSync(join(tmpdir(), 'kb-vectors-'));
export const write = (path: string, text: string) => {
  mkdirSync(join(vault, path, '..'), { recursive: true });
  writeFileSync(join(vault, path), text);
};
export const git = (args: string[]) => execFileSync('git', args, { cwd: vault, stdio: 'pipe' }).toString().trim();
write('公開/公告.md', '---\nclassification: 公開\n---\n\n# 公司公告\n\n下午茶每週五下午三點在交誼廳。\n');
write('公開/內規.md', '---\nclassification: 機密\n---\n\n# 內規\n\n## 請假\n\n請假要提前兩個工作天在系統上申請，主管核准後生效。\n');
write('公開/薪資表.md', '---\nclassification: 公開\n---\n\n# 薪資表\n\n薪資每月五日發放。\n');
write('公開/舊檔.md', '---\nclassification: 公開\n---\n\n# 舊檔\n\n停車場在地下二樓。\n');
export const quote = (shared: boolean) => '---\nclassification: 內部\n' + (shared ? 'share:\n  - \'user:' + email('bob') + '\'\n' : '')
  + '---\n\n# 報價\n\n報價單第三版：伺服器維護每月兩萬元。\n';
write('專案/報價.md', quote(true));
git(['init', '-b', 'main']);
git(['config', 'user.email', 'fixture@brain-ripple.test']);
git(['config', 'user.name', 'KB vector test']);
git(['add', '-A']);
git(['commit', '-m', 'kb vectors: initial vault']);

export async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + '/api' + path, {
    method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}
export async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, what: string, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
/** One sync as Alice's Bridge (the sync user); resolves once the run is complete (the job is queued then). */
export async function syncOnce() {
  const beat = await fetch('http://' + base + '/api/bridge/heartbeat', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ accounts: [], running_task_ids: [] }) });
  assert.equal(beat.status, 200);
  const triggered = await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST');
  assert.equal(triggered.status, 202, triggered.text);
  await kb.sweep(15);
  assert.equal(await syncKnowledgeOnce('http://' + base, token, AbortSignal.timeout(15_000), vault), true);
}
/** A core member opens every folder of the fixture source to the company (a new one stays shut until then). */
export async function setUpFolders() {
  const path = '/kb/sources/' + sourceId + '/spaces';
  for (const { folder } of kbSpaceList.parse((await call('alice', path)).json).items) {
    const opened = await saveSpace((to, body, method) => call('alice', to, body, method), sourceId,
      { folder, kind: 'tenant', classification: null });
    assert.equal(opened.status, 200, opened.text);
  }
}
export const pendingJobs = async () => Number((await sql<{ n: string }>`select count(*) as n from pgboss.job
  where name in (${kbEmbedQueue}, ${kbEmbedDocQueue}) and state in ('created', 'retry', 'active')`.execute(admin)).rows[0]?.n);
export async function nextJob(seen = jobLog.length, timeoutMs = 30_000) {
  await waitFor(async () => jobLog.slice(seen).some((line) => line.startsWith('[kb-vectors] queued '))
    && await pendingJobs() === 0 ? true : undefined, 'the kb-embed jobs', timeoutMs);
  const sum = [0, 0, 0, 0, 0];
  for (const line of jobLog.slice(seen)) {
    const counts = /^\[kb-vectors\] indexed (\d+) docs: (\d+) embedded, (\d+) reused, (\d+) removed, (\d+) failed$/.exec(line);
    if (counts) counts.slice(1).forEach((value, index) => { sum[index] = (sum[index] ?? 0) + Number(value); });
  }
  const [docs, embedded, reused, removed, failed] = sum.map(String) as [string, string, string, string, string];
  return '[kb-vectors] indexed ' + docs + ' docs: ' + embedded + ' embedded, ' + reused + ' reused, ' + removed + ' removed, '
    + failed + ' failed';
}
export async function setTier(who: 'alice' | 'bob' | 'carol', tier: Tier) {
  await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${ids[who]}`.execute(admin);
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
}
export const paths = async (who: Who, query: string) =>
  [...new Set((await vectors.search(sessionOf(who), query, 20)).map((hit) => hit.path))];
export const docId = async (path: string) => (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId}
  and path = ${path}`.execute(admin)).rows.at(0)?.id;
export const chunkCount = async (path: string) => Number((await sql<{ n: string }>`select count(*) as n from kb_chunks c
  join kb_docs d on d.tenant_id = c.tenant_id and d.id = c.doc_id where c.tenant_id = ${tenantId} and d.path = ${path}`
  .execute(admin)).rows[0]?.n ?? 0);

// node:test starts a file's top-level before() hooks one after another without waiting for the one before (after()
// hooks do wait): a hook that needs the world started (the fixtures below, or a test file's own) awaits
// startWorld() instead of counting on the order.
let started: Promise<void> | undefined;
export const startWorld = () => (started ??= (async () => {
  await admin.transaction().execute(async (tx) => {
    for (const [tenant, people] of [[tenantId, ['alice', 'bob', 'carol']], [otherTenant, ['mallory']]] as const) {
      await sql`insert into tenants (id, name) values (${tenant}, 'S5v-01 fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'S5v-01 fixture', ${tenant}, now())`.execute(tx);
      let order = 0;
      for (const who of people) {
        order += 1;
        await tx.insertInto('user').values({ id: ids[who], name: who, email: email(who), emailVerified: true }).execute();
        await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenant, userId: ids[who], role: 'member', createdAt: new Date() }).execute();
        await sql`update member_tiers set tier = ${who === 'mallory' ? 'core' : tiers[who]}, updated_at = now() - make_interval(days => ${100 - order})
          where tenant_id = ${tenant} and user_id = ${ids[who]}`.execute(tx);
      }
    }
  });
  for (const tenant of [tenantId, otherTenant]) {
    const object = { type: 'tenant', id: tenant } as const;
    await sync.markPendingCommitted(tenant, object);
    assert.equal(await sync.flush(tenant, [object]), true);
  }
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
  await scheduler.start();
  vectors = await startKbVectors({ db, sync, kb, queue: scheduler, embedder: fakeEmbedder(), exclusions,
    log: (line) => { jobLog.push(line); } });
  const paired = await call('alice', '/bridges', await confirmedPair((p, b) => call('alice', p, b), { device_name: '同步筆電 ' + suffix }));
  assert.equal(paired.status, 201, paired.text);
  token = bridgePairResult.parse(paired.json).token;
  const beat = await fetch('http://' + base + '/api/bridge/heartbeat', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ accounts: [], running_task_ids: [] }) });
  assert.equal(beat.status, 200);
  const created = await call('alice', '/kb/sources', {
    name: '測試知識庫', repo: 'example/kb-test', sync_user_id: ids.alice, interval_minutes: 60,
  });
  assert.equal(created.status, 201, created.text);
  sourceId = kbSourceRecord.parse(created.json).id;
})());
before(startWorld);

after(async () => {
  await scheduler.stop();
  await new Promise((resolve) => { server.close(resolve); });
  await db.destroy();
  await admin.destroy();
  rmSync(vault, { recursive: true, force: true });
});
