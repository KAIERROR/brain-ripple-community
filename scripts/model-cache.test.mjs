// The one cache of the workflows holds the embedding model. ci.yml saves it on main from files that were just checked
// against models.lock.json; everything else only reads it, and every job that reads it checks the files again.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const folder = new URL('../.github/workflows/', import.meta.url);
const workflow = (name) => readFileSync(new URL(name, folder), 'utf8').replace(/^\s*#.*\n/gm, '');
const [ci, mutations, listed] = ['ci.yml', 'mutations.yml', 'listed-checks.yml'].map(workflow);

const pin = '55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0';
// Exactly these inputs: no restore-keys, which would take the files of another lock, and no other folder.
const inputs = `        with:
          path: \${{ runner.temp }}/models
          key: embedding-models-\${{ hashFiles('packages/embed/models.lock.json') }}
`;
const restore = (condition = '') => `      - name: Embedding model from the cache
${condition}        uses: actions/cache/restore@${pin}
${inputs}`;
const fetchStep = (condition, more) => `      - name: Embedding model
${condition}        run: |
          echo "BRAIN_RIPPLE_MODELS_DIR=$RUNNER_TEMP/models" >> "$GITHUB_ENV"
${more}          BRAIN_RIPPLE_MODELS_DIR="$RUNNER_TEMP/models" node packages/embed/scripts/fetch-models.mjs multilingual-e5-small
`;

test('Mutations restores the model by the hash of its lock and always checks it', () => {
  const unit = "        if: matrix.env == 'unit'\n";
  expect(mutations).toContain(restore(unit) + fetchStep(unit, '          echo "BR_EMBED_INFERENCE=require" >> "$GITHUB_ENV"\n'));
});

test('Mutations and Listed checks may not save a cache', () => {
  for (const text of [mutations, listed]) {
    expect(text.match(/.*cache-mode.*/g)).toEqual(['cache-mode: read']);
  }
});

test.each(['bridge-sandbox-macos.yml', 'flaky.yml', 'nightly.yml'])('%s may not save a cache', (file) => {
  expect(workflow(file).match(/.*cache-mode.*/g)).toEqual(['cache-mode: read']);
});

test('CI restores the model by the hash of its lock and always checks it', () => {
  expect(ci).toContain(restore() + fetchStep('', ''));
});

test('CI saves the model only on main, right after the check and before the tests', () => {
  expect(ci).toContain(fetchStep('', '') + `      - name: Save the embedding model
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        uses: actions/cache/save@${pin}
${inputs}      - run: pnpm test `);
});

test('only the unit job of CI may save a cache', () => {
  expect(ci.match(/.*cache-mode.*/g)).toEqual(['cache-mode: read', '    cache-mode: write']);
  expect(ci).toMatch(/\n {2}unit:\n(?: {4}.*\n)* {4}cache-mode: write\n/);
});

test('no other workflow uses a cache', () => {
  const uses = readdirSync(folder).sort().flatMap((name) => (workflow(name).match(/actions\/cache.*/g) ?? []).map((action) => name + ' ' + action));
  expect(uses).toEqual([`ci.yml actions/cache/restore@${pin}`, `ci.yml actions/cache/save@${pin}`, `mutations.yml actions/cache/restore@${pin}`]);
});
