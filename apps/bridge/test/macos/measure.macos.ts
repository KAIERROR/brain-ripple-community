// Not for merging: prints how long a question about a folder takes on a Mac, and what the answer is for ordinary folders.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

test('ordinary folders on a Mac', async () => {
  const { stdout, stderr } = await promisify(execFile)('/bin/bash', [join(import.meta.dirname, 'measure/run.sh')], { timeout: 110_000 });
  console.log(stdout, stderr);
  expect(stdout).toContain('from launchd');
}, 120_000);
