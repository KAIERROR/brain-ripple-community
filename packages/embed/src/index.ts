import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { Tokenizer } from '@huggingface/tokenizers';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import lockFile from '../models.lock.json' with { type: 'json' };

export interface LockedModel {
  repo: string;
  revision: string;
  upstream: string;
  license: string;
  dims: number;
  max_tokens: number;
  query_prefix: string;
  passage_prefix: string;
  files: Record<string, { bytes: number; sha256: string }>;
}

export const embedModels: Readonly<Partial<Record<string, LockedModel>>> = lockFile;
export type EmbedModelId = keyof typeof lockFile;
export const defaultEmbedModel: EmbedModelId = 'multilingual-e5-small';

/** `query` for a question, `passage` for indexed text (e5 is trained with these two prefixes). */
export type EmbedKind = 'query' | 'passage';

export interface Embedder {
  /** Stored next to every vector; a vector from another model or revision must never be compared with these. */
  readonly model: { name: string; version: string; dims: number };
  /** One unit-length vector per text, in order. */
  embed(texts: readonly string[], kind?: EmbedKind): Promise<Float32Array[]>;
  close(): Promise<void>;
}

export class EmbedModelMissing extends Error {}

export const modelsDir = () => process.env.BRAIN_RIPPLE_MODELS_DIR ?? join(homedir(), '.cache', 'brain-ripple', 'models');

async function sha256(path: string) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

export function lockProblem(id: string, model: LockedModel): string | undefined {
  const plain = /^[A-Za-z0-9._-]+$/;
  if (!plain.test(id) || id === '.' || id === '..') return 'model id ' + JSON.stringify(id);
  if (!/^[0-9a-f]{40}$/.test(model.revision)) return 'revision of ' + id + ' is not a 40-character commit sha';
  const repo = model.repo.split('/');
  if (repo.length !== 2 || repo.some((part) => !plain.test(part) || part === '.' || part === '..')) return 'repo of ' + id;
  for (const name of Object.keys(model.files)) {
    const parts = name.split('/');
    if (!/^[A-Za-z0-9._/-]+$/.test(name) || parts.some((part) => part === '' || part === '.' || part === '..')) {
      return 'file name ' + JSON.stringify(name) + ' of ' + id;
    }
  }
  return undefined;
}

function lockedModel(id: string) {
  const model = embedModels[id];
  if (!model) throw new EmbedModelMissing('Unknown embedding model ' + id);
  const problem = lockProblem(id, model);
  if (problem) throw new EmbedModelMissing('models.lock.json: unsafe ' + problem);
  return model;
}

const missing = (id: string, name: string) => new EmbedModelMissing('Embedding model file ' + id + '/' + name
  + ' is missing or differs from models.lock.json. Run: pnpm --filter @brain-ripple/embed fetch-models ' + id);

/** Every file present with the locked size and sha256, or EmbedModelMissing naming the fix. */
export async function verifyModelFiles(id: string, root = modelsDir()) {
  const model = lockedModel(id);
  const dir = join(root, id, model.revision);
  for (const [name, file] of Object.entries(model.files)) {
    const path = join(dir, name);
    const size = await stat(path).then((info) => info.size, () => -1);
    if (size !== file.bytes || await sha256(path) !== file.sha256) throw missing(id, name);
  }
  return { model, dir };
}

async function readModelFiles(id: string, root = modelsDir()) {
  const model = lockedModel(id);
  const dir = join(root, id, model.revision);
  const files = new Map<string, Buffer>();
  for (const [name, file] of Object.entries(model.files)) {
    const bytes = await readFile(join(dir, name)).catch(() => undefined);
    if (bytes?.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
      throw missing(id, name);
    }
    files.set(name, bytes);
  }
  const read = (name: string) => {
    const bytes = files.get(name);
    if (!bytes) throw missing(id, name);
    return bytes;
  };
  return { model, read };
}

/** Loads a verified model. `threads` caps the CPU threads ONNX Runtime uses for one call. */
export async function createEmbedder(id: string = defaultEmbedModel, options: { root?: string; threads?: number } = {}):
  Promise<Embedder> {
  const { model, read } = await readModelFiles(id, options.root);
  // The package's published types point at a file it does not ship (static/types), so the encoding is typed here.
  const TokenizerClass = Tokenizer as unknown as new (json: object, config: object) => { encode(text: string): { ids: number[] } };
  const tokenizer = new TokenizerClass(JSON.parse(read('tokenizer.json').toString('utf8')) as object,
    JSON.parse(read('tokenizer_config.json').toString('utf8')) as object);
  const session = await InferenceSession.create(read('onnx/model_quantized.onnx'), {
    executionProviders: ['cpu'], intraOpNumThreads: options.threads ?? 2, interOpNumThreads: 1,
    graphOptimizationLevel: 'all',
  });
  const wantsTypes = session.inputNames.includes('token_type_ids');

  // One text per model run, never a padded batch. The int8 model quantizes its activations on the fly
  // (DynamicQuantizeLinear: one scale for the whole [batch, tokens, 384] tensor), so in a batch every text's vector
  // depends on its neighbours and on the padding: cosine 0.9957-0.9976 to the same text alone on Linux ARM64,
  // 0.9994-0.9996 on macOS. Alone, a text gives the same vector bit for bit on every run and with any thread count,
  // which the index relies on (content hash unchanged = not embedded again). It is also faster: no padded tokens.
  async function one(text: string) {
    const all = tokenizer.encode(text).ids;
    // Keep the first tokens and the closing special token when a text is longer than the model takes.
    const row = all.length <= model.max_tokens ? all : [...all.slice(0, model.max_tokens - 1), all[all.length - 1] ?? 0];
    const shape = [1, row.length];
    const feeds: Record<string, Tensor> = {
      input_ids: new Tensor('int64', BigInt64Array.from(row, (token) => BigInt(token)), shape),
      attention_mask: new Tensor('int64', new BigInt64Array(row.length).fill(1n), shape),
    };
    if (wantsTypes) feeds.token_type_ids = new Tensor('int64', new BigInt64Array(row.length), shape);
    const output = await session.run(feeds);
    const name = session.outputNames.includes('last_hidden_state') ? 'last_hidden_state' : session.outputNames.at(0);
    const hidden = name === undefined ? undefined : output[name] as Tensor | undefined;
    if (!hidden) throw new Error('Embedding model returned no hidden state');
    const data = hidden.data as Float32Array;
    const dims = model.dims;
    // Mean over the tokens, then unit length: cosine similarity becomes a dot product (the 1/n of the mean cancels).
    const vector = new Float32Array(dims);
    for (let c = 0; c < row.length; c++) {
      for (let d = 0; d < dims; d++) vector[d] = (vector[d] ?? 0) + (data[c * dims + d] ?? 0);
    }
    let norm = 0;
    for (let d = 0; d < dims; d++) norm += (vector[d] ?? 0) ** 2;
    const scale = 1 / (Math.sqrt(norm) || 1);
    for (let d = 0; d < dims; d++) vector[d] = (vector[d] ?? 0) * scale;
    return vector;
  }

  return {
    model: { name: id, version: model.revision, dims: model.dims },
    async embed(texts, kind = 'passage') {
      const prefix = kind === 'query' ? model.query_prefix : model.passage_prefix;
      const vectors: Float32Array[] = [];
      for (const text of texts) vectors.push(await one(prefix + text));
      return vectors;
    },
    close: () => session.release(),
  };
}

/** Dot product of two unit vectors (cosine similarity). */
export function similarity(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}
