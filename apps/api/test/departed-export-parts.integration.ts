import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateRawSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import type { HttpBindings } from '@hono/node-server';
import { Hono } from 'hono';

import { departedApiPaths, departedExportInfo, departedExportPartBytes, departedExportPartDocs, departedExportPartsPerHour,
  personalSpaceExportGraceDays } from '@brain-ripple/contracts/kb';
import { sentBody } from '../src/departed.ts';
import type { ExportDoc, ExportPart } from '../src/departed-parts.ts';
import { buildExportPart, exportInfoFile, exportNames, exportPartNumber, exportPlan, exportReadLimits, planExportParts } from '../src/departed-parts.ts';
import { slotLimiter } from '../src/rate-limit.ts';
import { zipWriter } from '../src/zip.ts';

const limits = { docs: departedExportPartDocs, bytes: departedExportPartBytes };
/** The document numbers of all parts in order; each part's own size is checked on the way. */
function covered(sizes: readonly number[], parts: readonly ExportPart[]): number[] {
  return parts.flatMap((part) => {
    const held = sizes.slice(part.from, part.from + part.doc_count);
    assert.equal(held.reduce((sum, size) => sum + size, 0), part.bytes);
    return held.map((_, index) => part.from + index);
  });
}
const everyOne = (sizes: readonly number[]) => sizes.map((_, index) => index);

void test('5001 documents come in two parts, none missing and none twice', () => {
  const sizes = Array.from({ length: 5001 }, () => 10);
  const parts = planExportParts(sizes, limits);
  assert.deepEqual(parts.map((part) => part.doc_count), [5000, 1]);
  assert.deepEqual(covered(sizes, parts), everyOne(sizes));
  assert.equal(planExportParts(sizes.slice(1), limits).length, 1, '5000 documents fit in one part');
});

void test('exactly the size limit stays in one part, one byte more starts the next', () => {
  const half = departedExportPartBytes / 2;
  assert.deepEqual(planExportParts([half, half], limits), [{ from: 0, doc_count: 2, bytes: departedExportPartBytes }]);
  assert.deepEqual(planExportParts([half, half + 1], limits),
    [{ from: 0, doc_count: 1, bytes: half }, { from: 1, doc_count: 1, bytes: half + 1 }]);
});

void test('a document over the size limit is a part of its own, never skipped', () => {
  const big = departedExportPartBytes + 1;
  for (const sizes of [[big], [5, big, 7, 8], [big, big], [5, big], [big, 5]]) {
    const parts = planExportParts(sizes, limits);
    assert.deepEqual(covered(sizes, parts), everyOne(sizes));
    for (const part of parts) assert.ok(part.bytes <= limits.bytes || part.doc_count === 1);
  }
  assert.deepEqual(planExportParts([5, big, 7, 8], limits).map((part) => part.doc_count), [1, 1, 2]);
});

void test('random sizes: every document once, in order, every part within the limits', () => {
  let state = 20261213;
  const next = (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * below);
  };
  const small = { docs: 7, bytes: 100 };
  for (let round = 0; round < 2000; round += 1) {
    const sizes = Array.from({ length: next(60) }, () => next(next(5) === 0 ? 250 : 40));
    const parts = planExportParts(sizes, small);
    assert.deepEqual(covered(sizes, parts), everyOne(sizes));
    for (const part of parts) {
      assert.ok(part.doc_count <= small.docs && (part.bytes <= small.bytes || part.doc_count === 1), JSON.stringify(sizes));
    }
  }
  assert.deepEqual(planExportParts([], small), [{ from: 0, doc_count: 0, bytes: 0 }], 'no documents: one empty part');
});

void test('names stay apart over all parts, also when only the case differs', () => {
  assert.deepEqual(exportNames(['notes/plan.md', 'notes/plan.md', 'Notes/Plan.md', 'notes/plan-2.md', '../x', '/x.md']),
    ['notes/plan.md', 'notes/plan-2.md', 'Notes/Plan-3.md', 'notes/plan-2-2.md', 'x.md', 'x-2.md']);
  const many = exportNames(Array.from({ length: 20_000 }, () => 'same.md'));
  assert.equal(new Set(many.map((name) => name.toLowerCase())).size, 20_000);
});

void test('the info file says part n of N and the total, under a name of its own', () => {
  const info = departedExportInfo.parse({ part: 2, part_count: 3, doc_count: 40, total_doc_count: 10_040, plan: '0123456789abcdef' });
  const file = exportInfoFile(info);
  assert.equal(file.name, 'export-info-2-of-3.txt');
  for (const words of ['第 2 份，共 3 份', '40 篇', '共 10040 篇', '代碼：0123456789abcdef', '每一份都下載']) assert.ok(file.text.includes(words), words);
  assert.ok(!exportNames([file.name]).includes(file.name), 'a document never gets the info file\'s name');
  assert.equal(departedExportInfo.safeParse({ ...info, part: 4 }).success, false);
  assert.equal(departedApiPaths.export('acme'), '/api/departed/acme/export');
  assert.equal(departedExportInfo.safeParse({ ...info, plan: 'x' }).success, false);
  assert.equal(departedApiPaths.export('acme', 1, info.plan), '/api/departed/acme/export?plan=0123456789abcdef');
  assert.equal(departedApiPaths.export('acme', 2, info.plan), '/api/departed/acme/export?part=2&plan=0123456789abcdef');
});

void test('the code of a plan changes with the part, the id, the name or the order of a document, not with its size', () => {
  const twoEach = { docs: 2, bytes: 100 };
  const rows = ['a', 'b', 'c'].map((id) => ({ id, path: id + '.md', bytes: 10 }));
  const code = (changed: typeof rows) => exportPlan(changed, twoEach).code;
  const first = code(rows);
  assert.match(first, /^[0-9a-f]{16}$/);
  assert.equal(code(rows.map((row) => ({ ...row, bytes: row.bytes + 1 }))), first, 'an edit that moves no document');
  assert.equal(code(rows.map((row) => ({ ...row, path: '/' + row.path }))), first, 'the same name in the zip');
  const others = {
    cut: rows.map((row) => (row.id === 'a' ? { ...row, bytes: 95 } : row)),
    id: rows.map((row) => (row.id === 'c' ? { ...row, id: 'd' } : row)),
    name: rows.map((row) => (row.id === 'c' ? { ...row, path: 'c2.md' } : row)),
    order: rows.toReversed(),
    fewer: rows.slice(0, 2),
    none: [],
  };
  for (const [what, changed] of Object.entries(others)) assert.notEqual(code(changed), first, what);
});

void test('the hourly limit leaves room for a very large space, and one person builds one part at a time', () => {
  // 1 TB of text within the grace.
  assert.ok(departedExportPartsPerHour * 24 * personalSpaceExportGraceDays * departedExportPartBytes >= 1e12);
  const slots = slotLimiter(2);
  const first = slots.enter('a');
  assert.ok(first);
  assert.equal(slots.enter('a'), null, 'the same person twice');
  const second = slots.enter('b');
  assert.ok(second);
  assert.equal(slots.enter('c'), null, 'the process is full');
  first();
  const again = slots.enter('a');
  assert.ok(again);
  first();
  assert.equal(slots.enter('a'), null, 'giving a slot back twice does not free the next one');
});

void test('over HTTP, a client that goes away gives its place back, also before the answer; one that does not read is cut off', async () => {
  // Far more than a connection takes without a reader.
  const archive = Buffer.alloc(departedExportPartBytes, 7);
  const free = new Set<string>();
  const served = new Hono<{ Bindings: HttpBindings }>().get('/:what', async (c) => {
    const what = c.req.param('what');
    if (what === 'waiting') await once(c.env.outgoing, 'close');
    const body = sentBody(archive, () => { free.add(what); }, what === 'slow' ? 200 : undefined);
    return c.body(body, 200, { 'content-type': 'application/zip', 'content-length': String(archive.length) });
  });
  const server = serve({ fetch: served.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const ask = (what: string): ClientRequest =>
    get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: '/' + what, agent: false }).on('error', () => undefined);
  const answer = (request: ClientRequest) => new Promise<IncomingMessage>((resolve) => {
    request.once('response', (response) => { resolve(response.on('error', () => undefined)); });
  });
  const given = async (what: string) => {
    for (let tries = 0; !free.has(what) && tries < 500; tries += 1) await delay(20);
    assert.ok(free.has(what), what + ': the place is free');
  };
  try {
    const sending = await answer(ask('sending'));
    assert.equal(sending.statusCode, 200);
    assert.ok(!free.has('sending'), 'not sent yet');
    sending.destroy();
    await given('sending');

    const arrived = once(server, 'request');
    const waiting = ask('waiting');
    await arrived;
    waiting.destroy();
    await given('waiting');

    const slow = await answer(ask('slow'));
    const closed = new Promise<string>((resolve) => { slow.once('close', () => { resolve('cut off'); }); });
    await given('slow');
    slow.resume();
    assert.equal(await Promise.race([closed, delay(10_000, 'still open', { ref: false })]), 'cut off');
    assert.equal(slow.complete, false, 'not passed off as whole');
  } finally {
    server.close();
    if ('closeAllConnections' in server) server.closeAllConnections();
  }
});

/** Names and text of a zip written by apps/api/src/zip.ts. */
function unzip(bytes: Buffer): [name: string, text: string][] {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  let at = bytes.readUInt32LE(end + 16);
  return Array.from({ length: bytes.readUInt16LE(end + 10) }, () => {
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const start = local + 30 + bytes.readUInt16LE(local + 26);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString();
    const text = inflateRawSync(bytes.subarray(start, start + bytes.readUInt32LE(at + 20))).toString();
    at += 46 + nameLength;
    return [name, text];
  });
}

void test('the zip written one entry at a time holds each entry', () => {
  const zip = zipWriter();
  const entries = ['FAKE 一', '', 'FAKE '.repeat(5000)].map((text, index): [string, string] => [`檔案-${String(index)}.md`, text]);
  for (const [name, text] of entries) zip.add({ name, data: Buffer.from(text), modified: new Date(2026, 11, 13) });
  assert.deepEqual(unzip(zip.finish()), entries);
});

const when = new Date('2026-12-13T00:00:00Z');
/** A space held in memory; `asked` records what was read at once. */
function space(docs: readonly { path: string; body: string }[]) {
  const asked: { count: number; bytes: number }[] = [];
  const index = docs.map((doc, at) => ({ id: String(at), path: doc.path, bytes: Buffer.byteLength(doc.body) }));
  const read = (from: number, count: number): Promise<ExportDoc[]> => {
    const held = docs.slice(from, from + count);
    asked.push({ count, bytes: held.reduce((sum, doc) => sum + Buffer.byteLength(doc.body), 0) });
    return Promise.resolve(held.map((doc) => ({ ...doc, frontmatter: { title: 'FAKE' }, updated_at: when })));
  };
  return { index, plan: exportPlan(index, limits), read, asked, now: when };
}

void test('all parts of 5001 documents hold every document once, each with its own text', async () => {
  // Two sources can hold the same path: every tenth document repeats the one before it.
  const docs = Array.from({ length: 5001 }, (_, index) =>
    ({ path: `n/${String(index % 10 === 9 ? index - 1 : index).padStart(5, '0')}.md`, body: `FAKE 第 ${String(index)} 篇。` }));
  const { asked, ...source } = space(docs);
  const names = new Set<string>();
  const bodies: string[] = [];
  for (const number of [1, 2]) {
    const part = await buildExportPart({ ...source, held: 0, number });
    assert.ok(part);
    assert.deepEqual(part.info, { part: number, part_count: 2, doc_count: number === 1 ? 5000 : 1, total_doc_count: 5001, plan: source.plan.code });
    const [about, ...files] = unzip(part.archive);
    assert.equal(about[0], `export-info-${String(number)}-of-2.txt`);
    assert.ok(about[1].includes('共 5001 篇') && about[1].includes('代碼：' + source.plan.code));
    for (const [name, text] of files) {
      assert.ok(!names.has(name), name);
      names.add(name);
      bodies.push(text.split('\n---\n\n')[1] ?? '');
    }
  }
  assert.deepEqual(bodies, docs.map((doc) => doc.body));
  assert.ok(asked.every((each) => each.count <= exportReadLimits.docs), 'read a little at a time');
  assert.equal(await buildExportPart({ ...source, held: 0, number: 3 }), null, 'no third part');
});

void test('the text is read at most 1 MB at once; a larger document is read on its own', async () => {
  const body = 'a'.repeat(300 * 1024);
  const docs = [body, body, body, body, 'b'.repeat(exportReadLimits.bytes + 1), body].map((text, index) =>
    ({ path: String(index) + '.md', body: text }));
  const { asked, ...source } = space(docs);
  const part = await buildExportPart({ ...source, held: 0, number: 1 });
  assert.equal(part?.info.doc_count, docs.length);
  assert.deepEqual(asked.map((each) => each.count), [3, 1, 1, 1]);
  assert.ok(asked.every((each) => each.bytes <= exportReadLimits.bytes || each.count === 1));
});

void test('an export that misses a document fails instead of looking complete', async () => {
  const { plan, read, now } = space([{ path: 'a.md', body: 'FAKE a' }, { path: 'b.md', body: 'FAKE b' }]);
  const build = (changed: (docs: ExportDoc[]) => ExportDoc[]) => buildExportPart({ plan, held: 0, number: 1, now,
    read: async (from, count) => changed(await read(from, count)) });
  assert.equal((await build((docs) => docs))?.info.doc_count, 2);
  await assert.rejects(build((docs) => docs.slice(1)), /changed while reading/);
  await assert.rejects(build((docs) => docs.slice(0, -1)), /changed while reading/, 'the last one missing');
  await assert.rejects(build((docs) => docs.toReversed()), /changed while reading/);
});

void test('no documents: one part with the info file only; a part number is a plain positive whole number', async () => {
  const { asked, ...source } = space([]);
  const part = await buildExportPart({ ...source, held: 0, number: 1 });
  assert.ok(part);
  assert.deepEqual(unzip(part.archive).map(([name]) => name), ['export-info-1-of-1.txt']);
  assert.equal(asked.length, 0);
  assert.deepEqual([undefined, '1', '12'].map(exportPartNumber), [1, 1, 12]);
  for (const bad of ['', '0', '-1', '01', '1.5', '1e3', ' 1', '1\n', 'x', '９', '9999999999']) assert.equal(exportPartNumber(bad), null, JSON.stringify(bad));
});

void test('every part says how many documents are left out', async () => {
  const { asked, ...source } = space(['a.md', 'b.md', 'c.md'].map((path) => ({ path, body: 'FAKE ' + path })));
  const oneEach = { docs: 1, bytes: 1000 };
  const names = async (held: number) => {
    const all: string[][] = [];
    for (const number of [1, 2, 3]) {
      const part = await buildExportPart({ ...source, held, number, plan: exportPlan(source.index, oneEach) });
      assert.ok(part);
      assert.equal(part.info.total_doc_count, 3, 'a document left out is not counted');
      const files = unzip(part.archive);
      const note = files.find(([name]) => name === 'not-included.txt');
      if (held > 0) assert.ok(note?.[1].includes(`共有 ${String(held)} 篇文件`), note?.[1]);
      all.push(files.map(([name]) => name));
    }
    return all;
  };
  assert.deepEqual(await names(2), [
    ['export-info-1-of-3.txt', 'not-included.txt', 'a.md'],
    ['export-info-2-of-3.txt', 'not-included.txt', 'b.md'],
    ['export-info-3-of-3.txt', 'not-included.txt', 'c.md']]);
  assert.deepEqual(await names(0), [
    ['export-info-1-of-3.txt', 'a.md'], ['export-info-2-of-3.txt', 'b.md'], ['export-info-3-of-3.txt', 'c.md']]);
  assert.equal(asked.length, 6);
  assert.deepEqual(exportNames(['not-included.txt']), ['not-included.txt.md'], 'a document never gets the name of the note');
});
