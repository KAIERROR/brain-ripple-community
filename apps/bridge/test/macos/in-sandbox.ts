// Runs a command in the real macOS sandbox, for the tests in this folder.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { expect } from 'vitest';

import { claudeOptions } from '../../src/claude.ts';
import { engineEnv } from '../../src/engine.ts';

const execute = promisify(execFile);

/** What `command` prints in the real sandbox, with the file settings Claude Code gets for this run and nothing added. */
export async function inSandbox(input: Parameters<typeof claudeOptions>[0], command: string) {
  const options = await claudeOptions({ ...input, sandbox: { available: true, reason: '' } }, new AbortController());
  const filesystem = options.sandbox?.filesystem;
  // Without these the command would run with no rule for files.
  expect(filesystem?.denyRead).toContain('/');
  expect(filesystem?.allowWrite).toContain(input.cwd);
  try {
    await SandboxManager.initialize({
      network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
      filesystem: { denyRead: filesystem?.denyRead ?? [], allowRead: filesystem?.allowRead ?? [],
        allowWrite: filesystem?.allowWrite ?? [], denyWrite: filesystem?.denyWrite ?? [] },
    });
    const wrapped = await SandboxManager.wrapWithSandbox(command);
    const { stdout } = await execute('/bin/bash', ['-c', wrapped], { cwd: input.cwd, env: engineEnv() })
      .catch((error: unknown) => error as { stdout: string });
    return stdout;
  } finally {
    await SandboxManager.reset();
  }
}
