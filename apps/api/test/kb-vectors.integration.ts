import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { withSession } from '../src/db.ts';
import { parseDoc, parseHeading, withKb } from '../src/kb.ts';
import {
  chunkDoc, chunkMaxChars, isDocumentError, KbDocumentUnindexable, KbEmbedderFailed, KbVectorModelMismatch, KbVectors, kbVectorDims,
} from '../src/kb-vectors.ts';
import type { KbEmbedder } from '../src/kb-vectors.ts';
import {
  db, admin, sync, suffix, tenantId, sessionOf, calls, fakeEmbedder, patterns, exclusions, jobLog, vectors, sourceId,
  write, git, quote, call, syncOnce, nextJob, setTier, paths, docId, chunkCount, setUpFolders,
} from './kb-vectors-world.ts';

void test('chunks: one per heading section, led by title and heading; long text splits; same text, same hash', () => {
  const chunks = chunkDoc('內規', '開頭說明。\n\n## 請假\n\n請假要提前申請。\n\n## 空的\n\n## 加班\n\n' + '加'.repeat(1200));
  assert.equal(chunks[0]?.text, '內規\n開頭說明。');
  assert.equal(chunks[1]?.text, '內規 › 請假\n請假要提前申請。');
  assert.ok(chunks.slice(2).every((chunk) => chunk.text.startsWith('內規 › 加班\n') && Array.from(chunk.text).length <= chunkMaxChars));
  assert.equal(chunks.slice(2).map((chunk) => chunk.text.replace('內規 › 加班\n', '')).join(''), '加'.repeat(1200));
  assert.deepEqual(chunks.map((chunk) => chunk.ord), chunks.map((_, index) => index));
  assert.equal(chunkDoc('內規', '開頭說明。')[0]?.sha256, chunks[0]?.sha256);
  assert.match(chunks[0]?.sha256 ?? '', /^[0-9a-f]{64}$/);
  const longTitle = chunkDoc('題'.repeat(5000), '內容。');
  const longHeading = chunkDoc('內規', '## ' + '標'.repeat(5000) + '\n\n' + '字'.repeat(1200));
  for (const chunk of [...longTitle, ...longHeading]) assert.ok(Array.from(chunk.text).length <= chunkMaxChars);
  assert.ok(longTitle[0]?.text.endsWith('…\n內容。'));
  assert.equal(longHeading.map((chunk) => chunk.text.slice(chunk.text.indexOf('\n') + 1)).join(''), '字'.repeat(1200));
});

/**
 * How many times a cost grows on 4 times the input: about 4 when it grows with the input, about 16 when it grows with
 * its square. A limit in milliseconds also measures how busy the machine is; here the two sizes run in turn, best of 5
 * each, so a busy machine slows both alike. While the smaller size costs under `enoughMs`, too little to measure, both
 * sizes double, up to `largest`.
 */
async function growth(cost: (size: number) => number | Promise<number>, size: number, enoughMs = 0, largest = size) {
  for (;;) {
    let [least, most] = [Infinity, Infinity];
    for (let round = 0; round < 5; round += 1) {
      least = Math.min(least, await cost(size));
      most = Math.min(most, await cost(size * 4));
    }
    if (least >= enoughMs || size * 2 > largest) {
      return { ratio: most / least, text: String(size) + ': ' + least.toFixed(3) + ' ms, ' + String(size * 4) + ': ' + most.toFixed(3) + ' ms' };
    }
    size *= 2;
  }
}

void test('#196 E-1: heading lines parse in linear time and keep the old results', async () => {
  const lines = (spaces: string) => '# ' + spaces + 'x' + spaces + '\n## ' + spaces + '\n#' + spaces + '#' + spaces + 'y';
  // The CPU time one parse takes on this thread, not the wall clock and not the other threads of this process. A short
  // parse repeats until it has used 20 ms. Few spaces: the old pattern below takes time cubic in them.
  const parsing = await growth((size) => {
    const spaces = ' '.repeat(size);
    const from = process.threadCpuUsage();
    for (let runs = 1; ; runs += 1) {
      parseDoc('長空白.md', lines(spaces));
      chunkDoc('長空白', '## ' + spaces + 'x' + spaces + '#' + spaces + '\n內容。');
      const { user, system } = process.threadCpuUsage(from);
      if (user + system >= 20_000) return (user + system) / 1000 / runs;
    }
  }, 250);
  assert.ok(parsing.ratio < 8, 'heading parsing grows faster than its input: ' + parsing.text);
  const spaces = ' '.repeat(20000);
  const parsed = parseDoc('長空白.md', lines(spaces));
  chunkDoc('長空白', '## ' + spaces + 'x' + spaces + '#' + spaces + '\n內容。');
  assert.deepEqual(parsed.headings.map((heading) => heading.text), ['x', '#' + spaces + 'y']);
  // Same answer as the old pattern on short lines, where it is still fast.
  const old = (line: string) => {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    return match ? { depth: match[1].length, text: match[2] } : null;
  };
  const samples = ['# 標題', '## 標題 ##', '###  標題  ###  ', '# C#', '# a #b', '# a# #', '# ## ', '# ###', '#', '# ', '#標題',
    '####### 七', '###### 六', '#\t定位', '# a\rb', '# 前\u2028後', '  # 縮排', '# a  #  #', '## # #'];
  for (const line of samples) assert.deepEqual(parseHeading(line), old(line), line);
});

void test('a sync queues the pg-boss job; the asker finds readable chunks; an unchanged reindex embeds nothing', async () => {
  const seen = jobLog.length;
  await syncOnce();
  assert.match(await nextJob(seen), /indexed 0 docs: 0 embedded, 0 reused, 0 removed/, 'the folders are not set up yet');
  const opened = jobLog.length;
  await setUpFolders();
  assert.match(await nextJob(opened), /indexed \d+ docs: [1-9]\d* embedded, \d+ reused, 0 removed/);
  for (const path of ['公開/公告.md', '公開/內規.md', '公開/舊檔.md', '專案/報價.md']) assert.ok(await chunkCount(path) > 0, path);
  // The space 專案 becomes Alice's private channel: Bob reads 報價 through his share only.
  const channel = await call('alice', '/channels', { name: '報價頻道 ' + suffix, visibility: 'private', member_ids: [] });
  assert.equal(channel.status, 201, channel.text);
  const space = await call('alice', '/kb/sources/' + sourceId + '/spaces',
    { folder: '專案', kind: 'channel', channel_id: channelRecord.parse(channel.json).id, classification: null }, 'PUT');
  assert.equal(space.status, 200, space.text);
  assert.equal((await paths('alice', '下午茶在哪裡'))[0], '公開/公告.md');
  assert.equal((await paths('bob', '伺服器維護報價'))[0], '專案/報價.md');
  assert.ok(!(await paths('carol', '伺服器維護報價')).includes('專案/報價.md'), 'Carol is neither in the channel nor shared');
  const before = calls.passageTexts;
  const again = await vectors.reindex(tenantId, sourceId);
  assert.equal(again.embedded, 0);
  assert.equal(calls.passageTexts, before, 'protection 2: unchanged text is never embedded again');
});

void test('a demotion or a revoked share takes effect on the next query, with 0 re-embeddings (protection 3)', async () => {
  const before = calls.passageTexts;
  assert.ok((await paths('bob', '請假要多早申請')).includes('公開/內規.md'));
  assert.ok(!(await paths('carol', '請假要多早申請')).includes('公開/內規.md'), 'confidential is above outer');
  await setTier('bob', 'outer');
  assert.ok(!(await paths('bob', '請假要多早申請')).includes('公開/內規.md'), 'demoted: gone at once');
  await setTier('bob', 'inner');
  assert.ok((await paths('bob', '請假要多早申請')).includes('公開/內規.md'));

  // The share comes off in the vault; the body is unchanged, so the sync's job embeds nothing.
  write('專案/報價.md', quote(false));
  git(['commit', '-am', 'kb vectors: unshare the quote']);
  const seen = jobLog.length;
  await syncOnce();
  assert.ok(!(await paths('bob', '伺服器維護報價')).includes('專案/報價.md'), 'revoked: gone before the job even runs');
  assert.match(await nextJob(seen), / 0 embedded, /);
  assert.ok(!(await paths('bob', '伺服器維護報價')).includes('專案/報價.md'));
  assert.ok((await paths('alice', '伺服器維護報價')).includes('專案/報價.md'));
  assert.equal(calls.passageTexts, before, 'permission changes never re-embed');
});

void test('a deleted document leaves the index with its row (cascade)', async () => {
  const id = await docId('公開/舊檔.md');
  assert.ok(id);
  assert.ok(await chunkCount('公開/舊檔.md') > 0);
  assert.ok((await paths('carol', '停車場在幾樓')).includes('公開/舊檔.md'));
  git(['rm', '-q', '公開/舊檔.md']);
  git(['commit', '-m', 'kb vectors: delete the old file']);
  const seen = jobLog.length;
  await syncOnce();
  assert.ok(!(await paths('carol', '停車場在幾樓')).includes('公開/舊檔.md'));
  assert.equal(Number((await sql<{ n: string }>`select count(*) as n from kb_chunks where tenant_id = ${tenantId}
    and doc_id = ${id}`.execute(admin)).rows[0]?.n), 0);
  await nextJob(seen);
});

void test('excluded files never enter the index; a list change removes indexed chunks and hides them at once', async () => {
  assert.ok(await docId('公開/薪資表.md'), 'the document itself is synced (until #171 filters the sync)');
  assert.equal(await chunkCount('公開/薪資表.md'), 0);
  assert.ok(!(await paths('alice', '薪資幾號發放')).includes('公開/薪資表.md'), 'not even core finds it');
  assert.ok(await chunkCount('公開/公告.md') > 0);
  patterns.push('公開/公告*');
  assert.ok(!(await paths('carol', '下午茶在哪裡')).includes('公開/公告.md'), 'hidden at query time before the reindex');
  const seen = jobLog.length;
  assert.equal(await vectors.enqueue(tenantId), true);
  assert.match(await nextJob(seen), /[1-9]\d* removed/);
  assert.equal(await chunkCount('公開/公告.md'), 0);
  patterns.pop();
  const back = jobLog.length;
  await vectors.enqueue(tenantId);
  await nextJob(back);
  assert.ok(await chunkCount('公開/公告.md') > 0, 'back in the index when the pattern is removed');
});

void test('a very long title is indexed; one document that cannot be indexed is skipped and counted', async () => {
  write('公開/長標題.md', '---\nclassification: 公開\ntitle: ' + '長'.repeat(5000) + '\n---\n\n# ' + '標'.repeat(5000)
    + '\n\n會議室在三樓東側。\n');
  write('公開/壞檔.md', '---\nclassification: 公開\n---\n\n# 壞檔\n\n這段會拿到壞向量。\n');
  git(['add', '-A']);
  git(['commit', '-m', 'kb vectors: a long title and a bad vector']);
  const seen = jobLog.length;
  await syncOnce();
  assert.match(await nextJob(seen), / 1 failed$/);
  assert.ok(jobLog.slice(seen).includes('[kb-vectors] skipped one document: Error'), 'the log carries the error class only');
  assert.ok(await chunkCount('公開/長標題.md') > 0);
  assert.equal(await chunkCount('公開/壞檔.md'), 0);
  assert.ok((await paths('carol', '會議室在三樓東側')).includes('公開/長標題.md'));
  const longest = Number((await sql<{ n: string }>`select max(char_length(text)) as n from kb_chunks
    where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.n);
  assert.ok(longest <= chunkMaxChars, String(longest));
});

void test('another workspace finds nothing; the app role cannot read chunks at all', async () => {
  assert.deepEqual(await vectors.search(sessionOf('mallory'), '下午茶在哪裡'), []);
  const rows = await withKb(db, sessionOf('mallory'), (tx) => sql<{ n: string }>`select count(*) as n from kb_chunks`.execute(tx));
  assert.equal(Number(rows.rows[0]?.n), 0);
  await assert.rejects(withSession(db, sessionOf('alice'), (tx) => sql`select count(*) from kb_chunks`.execute(tx)), { code: '42501' });
});

void test('a changed model refuses queries until everything is embedded again (protection 1)', async () => {
  const next = new KbVectors(db, sync, fakeEmbedder('2'), { exclusions, log: () => undefined });
  await assert.rejects(next.search(sessionOf('alice'), '下午茶在哪裡'), KbVectorModelMismatch);
  const stored = Number((await sql<{ n: string }>`select count(*) as n from kb_chunks where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.n);
  const failing = await chunkCount('公開/長標題.md');
  const redone = await next.reindex(tenantId);
  assert.equal(redone.embedded, stored - failing, 'every other chunk is embedded again under the new model');
  assert.equal(redone.failed, 2, 'the bad-vector document, and the one the new model cannot embed');
  assert.equal(await chunkCount('公開/長標題.md'), 0, 'its old-model chunks are gone, so they cannot block search');
  assert.equal((await next.search(sessionOf('alice'), '下午茶在哪裡'))[0]?.path, '公開/公告.md');
  await assert.rejects(vectors.search(sessionOf('alice'), '下午茶在哪裡'), KbVectorModelMismatch, 'the old model now refuses');
});

void test('(b): the embedder refusing one document skips only it; an embedder that is down fails the job', async () => {
  const refusing: KbEmbedder = {
    model: { name: 'fake-embed', version: '2', dims: kbVectorDims },
    embed(texts, kind) {
      if (texts.some((text) => text.includes('拒收'))) return Promise.reject(new Error('input refused'));
      if (texts.some((text) => text.includes('偶發')) && !flaked) {
        flaked = true;
        return Promise.reject(new Error('timeout'));
      }
      return fakeEmbedder('2').embed(texts, kind);
    },
  };
  let flaked = false;
  const flaky = await sql`update kb_docs set body = body || ${'\n\n偶發的逾時。'} where tenant_id = ${tenantId}
    and path = '公開/內規.md'`.execute(admin);
  assert.equal(flaky.numAffectedRows, 1n);
  const changed = await sql`update kb_docs set body = body || ${'\n\n這段會被拒收。'} where tenant_id = ${tenantId}
    and path = '專案/報價.md'`.execute(admin);
  assert.equal(changed.numAffectedRows, 1n);
  const logs: string[] = [];
  const done = await new KbVectors(db, sync, refusing, { exclusions, log: (line) => { logs.push(line); } }).reindex(tenantId);
  assert.equal(done.failed, 3, 'the refused document, plus the two that model 2 cannot embed');
  assert.ok(flaked, 'the passing failure happened');
  assert.ok(await chunkCount('公開/內規.md') > 0, 'the retry indexed the document that failed once');
  assert.equal(Number((await sql<{ n: string }>`select count(*) as n from kb_chunks c join kb_docs d on d.tenant_id = c.tenant_id
    and d.id = c.doc_id where c.tenant_id = ${tenantId} and d.path = '公開/內規.md' and c.text like '%偶發%'`.execute(admin))
    .rows[0]?.n), 1);
  assert.ok(done.docs > 3, String(done.docs));
  assert.ok(logs.includes('[kb-vectors] skipped one document: Error'), logs.join('\n'));
  const current = new KbVectors(db, sync, fakeEmbedder('2'), { exclusions, log: () => undefined });
  assert.equal((await current.search(sessionOf('alice'), '下午茶在哪裡'))[0]?.path, '公開/公告.md', 'the rest stays searchable');
  const down: KbEmbedder = { model: refusing.model, embed: () => Promise.reject(new Error('connect ECONNREFUSED')) };
  await assert.rejects(new KbVectors(db, sync, down, { exclusions, log: () => undefined }).reindex(tenantId), KbEmbedderFailed);
});

void test('(a): only errors of the document itself are skipped; passing database errors fail the job', () => {
  for (const code of ['22P05', '22021', '23514', '54000']) assert.equal(isDocumentError({ code }), true, code);
  for (const code of ['40001', '40P01', '57P01', '53300', '08006', 'ECONNRESET', '']) {
    assert.equal(isDocumentError({ code }), false, code);
  }
  assert.equal(isDocumentError(new KbDocumentUnindexable('x')), true);
  assert.equal(isDocumentError(new KbEmbedderFailed('x')), false);
  assert.equal(isDocumentError(new Error('x')), false);
});

void test('br_kb_bigrams is linear and gives the same pairs as before (migration 043)', async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`CREATE FUNCTION pg_temp.old_bigrams(t text) RETURNS text[] LANGUAGE sql IMMUTABLE STRICT AS $$
      SELECT coalesce(array_agg(DISTINCT g), '{}') FROM (
        SELECT substr(lower(t), i, 2) AS g FROM generate_series(1, greatest(length(t) - 1, 0)) i) s
      WHERE g !~ '\\s' $$`.execute(tx);
    const parts = ['a', 'B', ' ', '\t', '\n', '中', '文', 'Ｆ', 'É', 'ß', '😀', '\u2028', '-', '.'];
    let seed = 43;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const samples = Array.from({ length: 2000 }, () => Array.from({ length: Math.floor(next() * 12) },
      () => parts[Math.floor(next() * parts.length)]).join(''));
    const differ = (await sql<{ t: string }>`select t from unnest(${samples}::text[]) as s(t)
      where br_kb_bigrams(t) is distinct from pg_temp.old_bigrams(t)`.execute(tx)).rows.map((row) => row.t);
    assert.deepEqual(differ, []);
    // One call on 10,000 and on 40,000 characters, timed from here; both sizes double while the smaller one takes
    // under 10 ms. Every call still gives the same 10 pairs.
    const pairs = await growth(async (size) => {
      const started = performance.now();
      const long = (await sql<{ n: number }>`select cardinality(br_kb_bigrams(repeat('負載測試的假資料內容', ${size / 10}::int))) as n`
        .execute(tx)).rows.map((row) => row.n);
      const ms = performance.now() - started;
      assert.deepEqual(long, [10]);
      return ms;
    }, 10_000, 10, 160_000);
    assert.ok(pairs.ratio < 8, 'br_kb_bigrams grows faster than its input: ' + pairs.text);
  });
});
