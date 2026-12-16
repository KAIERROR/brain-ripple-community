import { readdir, readFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join, relative } from 'node:path';

import { createEmbedder, similarity } from '../src/index.ts';

interface Question { question: string; doc: string; section: string; kind: string }
interface Chunk { doc: string; section: string; text: string }

const fixtures = new URL('../test/fixtures/', import.meta.url).pathname;
const id = process.argv[2] ?? 'multilingual-e5-small';
const threads = Number(process.argv[3] ?? 2);

/** One chunk per ## section; the text before the first ## is section ''. Title and heading lead each chunk. */
export function chunkDoc(doc: string, markdown: string): Chunk[] {
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n/, '');
  const title = /^# (.+)$/m.exec(body)?.[1]?.trim() ?? doc;
  const parts = body.split(/^## /m);
  const chunks: Chunk[] = [];
  const lead = (parts[0] ?? '').replace(/^# .+$/m, '').trim();
  if (lead) chunks.push({ doc, section: '', text: title + '\n' + lead });
  for (const part of parts.slice(1)) {
    const [heading = '', ...rest] = part.split('\n');
    chunks.push({ doc, section: heading.trim(), text: title + ' › ' + heading.trim() + '\n' + rest.join('\n').trim() });
  }
  return chunks;
}

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map((entry) => entry.isDirectory() ? walk(join(dir, entry.name))
    : Promise.resolve(entry.name.endsWith('.md') ? [join(dir, entry.name)] : [])));
  return files.flat();
}

let peakRss = process.memoryUsage().rss;
const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 20);

const corpusDir = join(fixtures, 'kb-eval');
const chunks = (await Promise.all((await walk(corpusDir)).sort().map(async (path) =>
  chunkDoc(relative(corpusDir, path), await readFile(path, 'utf8'))))).flat();
const { questions } = JSON.parse(await readFile(join(fixtures, 'kb-eval-questions.json'), 'utf8')) as { questions: Question[] };

const loadStart = performance.now();
const embedder = await createEmbedder(id, { threads });
const loadMs = performance.now() - loadStart;

// Throughput: index the corpus 10 times over (CPU time and wall time).
const cpuStart = process.cpuUsage();
const indexStart = performance.now();
let vectors: Float32Array[] = [];
for (let round = 0; round < 10; round++) vectors = await embedder.embed(chunks.map((chunk) => chunk.text), 'passage');
const indexMs = performance.now() - indexStart;
const cpu = process.cpuUsage(cpuStart);

const queryVectors = await embedder.embed(questions.map((item) => item.question), 'query');
const results = questions.map((item, index) => {
  const query = queryVectors[index];
  const ranked = chunks.map((chunk, at) => ({ chunk, score: similarity(query, vectors[at] ?? new Float32Array()) }))
    .sort((a, b) => b.score - a.score);
  const rank = ranked.findIndex(({ chunk }) => chunk.doc === item.doc && chunk.section === item.section) + 1;
  const docRank = ranked.findIndex(({ chunk }) => chunk.doc === item.doc) + 1;
  return { ...item, rank, docRank, top: ranked[0]?.chunk.doc + '#' + ranked[0]?.chunk.section };
});
clearInterval(sampler);
await embedder.close();

const rate = (list: typeof results, test: (row: (typeof results)[number]) => boolean) =>
  Math.round(1000 * list.filter(test).length / Math.max(1, list.length)) / 10;
const summary = (list: typeof results) => ({
  n: list.length,
  section_hit1: rate(list, (row) => row.rank === 1),
  section_hit3: rate(list, (row) => row.rank >= 1 && row.rank <= 3),
  doc_hit1: rate(list, (row) => row.docRank === 1),
  mrr: Math.round(1000 * list.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0) / list.length) / 1000,
});
const kinds = [...new Set(results.map((row) => row.kind))].sort();
console.log(JSON.stringify({
  model: id, version: embedder.model.version, threads, cpu: cpus()[0]?.model, cores: cpus().length,
  ram_gib: Math.round(totalmem() / 2 ** 30), chunks: chunks.length, questions: questions.length,
  load_ms: Math.round(loadMs), chunks_per_s: Math.round(10 * chunks.length / (indexMs / 1000)),
  cpu_s_per_100_chunks: Math.round(100 * (cpu.user + cpu.system) / 1e6 / (10 * chunks.length) * 1000) / 1000,
  peak_rss_mib: Math.round(peakRss / 2 ** 20),
  all: summary(results), by_kind: Object.fromEntries(kinds.map((kind) => [kind, summary(results.filter((row) => row.kind === kind))])),
  misses: results.filter((row) => row.rank !== 1).map((row) => ({ q: row.question, rank: row.rank, top: row.top })),
}));
