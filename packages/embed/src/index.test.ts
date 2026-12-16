import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { EmbedModelMissing, createEmbedder, defaultEmbedModel, embedModels, lockProblem, similarity, verifyModelFiles } from './index.ts';

const scratch = await mkdtemp(join(tmpdir(), 'embed-test-'));
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });

const present = await verifyModelFiles(defaultEmbedModel).then(() => true, () => false);
const inference = process.env.BR_EMBED_INFERENCE;
if (inference === 'require' && !present) {
  throw new Error('BR_EMBED_INFERENCE=require but the pinned model is missing: run packages/embed/scripts/fetch-models.mjs.');
}

describe('model files', () => {
  test('the lock pins a revision and a sha256 for every file, int8 weights only', () => {
    for (const model of Object.values(embedModels)) {
      if (!model) continue;
      expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(Object.keys(model.files).sort()).toEqual(['config.json', 'onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json']);
      for (const file of Object.values(model.files)) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('a missing model refuses to start and names the fetch command', async () => {
    await expect(createEmbedder(defaultEmbedModel, { root: scratch })).rejects.toThrow(EmbedModelMissing);
    await expect(createEmbedder(defaultEmbedModel, { root: scratch })).rejects.toThrow(/fetch-models multilingual-e5-small/);
  });

  test('a file that differs from the lock (same size, other bytes) refuses to start', async () => {
    const model = embedModels[defaultEmbedModel];
    if (!model) throw new Error('no default model');
    const dir = join(scratch, defaultEmbedModel, model.revision);
    await mkdir(dir, { recursive: true });
    const config = model.files['config.json'];
    await writeFile(join(dir, 'config.json'), 'x'.repeat(config.bytes));
    await expect(verifyModelFiles(defaultEmbedModel, scratch)).rejects.toThrow(/config.json is missing or differs/);
    await expect(createEmbedder(defaultEmbedModel, { root: scratch })).rejects.toThrow(/config.json is missing or differs/);
  });

  test('an unknown model is refused', async () => {
    await expect(verifyModelFiles('some-other-model')).rejects.toThrow(EmbedModelMissing);
  });

  test('a lock entry that could leave the model folder or is not pinned to a commit is refused', () => {
    const model = embedModels[defaultEmbedModel];
    if (!model) throw new Error('no default model');
    for (const [id, entry] of Object.entries(embedModels)) if (entry) expect(lockProblem(id, entry)).toBeUndefined();
    const file = { bytes: 1, sha256: 'a'.repeat(64) };
    expect(lockProblem('..', model)).toMatch(/model id/);
    expect(lockProblem('a/b', model)).toMatch(/model id/);
    expect(lockProblem('m', { ...model, revision: 'main' })).toMatch(/revision/);
    expect(lockProblem('m', { ...model, revision: 'A'.repeat(40) })).toMatch(/revision/);
    expect(lockProblem('m', { ...model, repo: '../x' })).toMatch(/repo/);
    for (const name of ['../x', '/etc/x', 'onnx/../../x', 'a//b', 'a/./b', 'a b', 'a\\b']) {
      expect(lockProblem('m', { ...model, files: { [name]: file } })).toMatch(/file name/);
    }
    expect(lockProblem('m', { ...model, files: { 'onnx/model.onnx': file } })).toBeUndefined();
  });
});

describe.skipIf(!present || inference === 'skip')('multilingual-e5-small on the CPU', () => {
  const leaveText = '請假要提前兩個工作天在系統上申請，主管核准後生效。';
  const teaText = '每週五下午三點有下午茶。';
  const longText = '公司的資訊安全政策規定，所有員工必須每九十天更換一次密碼，密碼長度至少十二個字元，並且包含大小寫英文字母、數字與特殊符號。'
    + ' Remote work is allowed up to three days a week; core hours are 10:00 to 16:00 local time.';

  // One model load for both tests (each load reads and checks about 130 MB).
  const loading = present ? createEmbedder(defaultEmbedModel) : undefined;
  afterAll(async () => { await (await loading)?.close(); });
  const shared = async () => {
    const embedder = await loading;
    if (!embedder) throw new Error('model not present');
    return embedder;
  };

  test('unit-length 384-dimension vectors, the right passage first', async () => {
    const embedder = await shared();
    expect(embedder.model).toEqual({ name: 'multilingual-e5-small', version: embedModels[defaultEmbedModel]?.revision, dims: 384 });
    const [leave, tea] = await embedder.embed([leaveText, teaText]);
    const [question] = await embedder.embed(['想休假的話要多早跟公司說？'], 'query');
    expect(leave).toHaveLength(384);
    expect(similarity(leave, leave)).toBeCloseTo(1, 4);
    expect(similarity(question, leave)).toBeGreaterThan(similarity(question, tea));
    expect(await embedder.embed([])).toEqual([]);
  }, 60_000);

  // The index re-embeds a text only when its content hash changes, so the same text must give the same vector whatever
  // it is embedded with. The int8 model quantizes activations per call, so a padded batch would move a text's vector
  // with its neighbours (cosine 0.997 on Linux ARM64 CI); the embedder runs each text alone, which is exact.
  test('the same text gives the same vector alone, among shorter and longer texts, again, and with other thread counts', async () => {
    const embedder = await shared();
    const oneThread = await createEmbedder(defaultEmbedModel, { threads: 1 });
    try {
      const [alone] = await embedder.embed([leaveText]);
      const mixed = await embedder.embed([teaText, leaveText, longText, 'OK', leaveText]);
      const [again] = await embedder.embed([leaveText]);
      const [longAlone, single] = await oneThread.embed([longText, leaveText]);
      for (const other of [mixed[1], mixed[4], again, single]) expect(similarity(alone, other)).toBeGreaterThanOrEqual(0.9999);
      expect(similarity(longAlone, mixed[2])).toBeGreaterThanOrEqual(0.9999);
    } finally {
      await oneThread.close();
    }
  }, 60_000);
});
