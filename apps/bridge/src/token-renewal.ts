import { rename, writeFile } from 'node:fs/promises';

import { bridgePaths, bridgeTokenNext } from '@brain-ripple/contracts/bridge';
import type { heartbeatResponse } from '@brain-ripple/contracts/bridge';
import type { z } from 'zod';

/** Keeps a next token where the next start of this Bridge reads its token. Never logs it. */
export type KeepToken = (next: string) => Promise<void>;

/** The desktop app reads this line from stdout and keeps the token in its keychain when this Bridge ends (bridge.rs). */
export const tokenLinePrefix = 'BRIDGE_TOKEN ';
export const keepForDesktop = (write: (line: string) => void): KeepToken => (next) => {
  write(tokenLinePrefix + next + '\n');
  return Promise.resolve();
};

/** Replaces the token file in one step, readable by its owner only: a cut-off write leaves the old file whole. */
export const keepInFile = (file: string): KeepToken => async (next) => {
  const fresh = file + '.next';
  await writeFile(fresh, next + '\n', { mode: 0o600 });
  await rename(fresh, file);
};

/**
 * After a heartbeat that answered token_renewal: asks for the next token, one request at a time, and hands it to `keep`.
 * This Bridge goes on with the token it started with. The service takes that one until the next one is used, which is
 * the next start; so a renewal cut off midway or a failed save leaves the working token as it was, and the service
 * offers another next token a day later.
 */
export function tokenRenewal(options: {
  apiUrl: string; token: string; keep: KeepToken; log: (line: string) => void; fetch?: typeof fetch; timeoutMs?: number;
}) {
  let asking = false;
  return (answer: Pick<z.infer<typeof heartbeatResponse>, 'token_renewal'>) => {
    if (answer.token_renewal !== true || asking) return;
    asking = true;
    void (async () => {
      const response = await (options.fetch ?? fetch)(new URL(bridgePaths.token, options.apiUrl), {
        method: 'POST', body: '{}', signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        headers: { authorization: 'Bearer ' + options.token, 'content-type': 'application/json' },
      });
      if (response.status !== 201) {
        await response.body?.cancel();
        throw new Error('HTTP ' + String(response.status));
      }
      await options.keep(bridgeTokenNext.parse(await response.json()).token);
      options.log('[bridge] 已取得下一個配對權杖，下次啟動時使用。');
    })().catch((problem: unknown) => {
      options.log('[bridge] 沒有取得下一個配對權杖（' + (problem instanceof Error ? problem.message.slice(0, 80) : 'unknown') + '）；目前的仍可用。');
    }).finally(() => { asking = false; });
  };
}
