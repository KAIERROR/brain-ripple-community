import { after } from 'node:test';
import type { AuthzOptions } from '@brain-ripple/authz';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { Authz } from '../src/authz.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import type { TestAuthzSync } from './fga-test.ts';
import { withPreviewTimes } from './preview-times.ts';
import { RecentTrouble } from './recent-trouble.ts';

/** What the permission service and the sync did lately. A call over 2 s, the product's own limit for one, is printed at
 *  the end of a green run too, so the longer limit below hides nothing. */
export const trouble = new RecentTrouble(2000);
after(() => {
  if (trouble.slow.length > 0) console.error('Slow, though within the limits:\n  ' + trouble.slow.join('\n  '));
});

// A permission call that fails is answered like a denial, so a red test needs to show which of the two it was. The client
// keeps only the text of a network error, not its code, and that text can hold an address: print nothing but these words.
const knownReasons = ['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EADDRNOTAVAIL', 'EMFILE', 'ENOTFOUND',
  'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'socket hang up', 'stream has been aborted', 'timed out', 'timeout'];

function printAuthzFailure(operation: string, error: unknown) {
  const layers = [error, error instanceof Error ? error.cause : undefined].filter((layer) => layer instanceof Error);
  const status = layers.map((layer) => 'statusCode' in layer ? layer.statusCode : undefined).find((value) => typeof value === 'number');
  const reason = knownReasons.find((known) => layers.some((layer) => layer.message.includes(known))) ?? 'no known code';
  const line = 'authz call failed: ' + operation + ', ' + layers.map((layer) => layer.name).join(' < ') + ', '
    + (status === undefined ? reason : 'HTTP ' + String(status));
  trouble.note(line);
  console.log(line);
}

/**
 * OpenFGA for a file whose tests are not about a slow permission service: they mark a change as pending, or have a call
 * refused at once. The limit then only has to stop a call that never answers. With the product's 2 s a busy machine cut
 * off a fixture's write that still landed, and the next one was refused as a duplicate. The background retry pushes the
 * same objects, so it needs the same limit: a second client for the fixtures alone would not help.
 */
export function patientFga(options: Pick<AuthzOptions, 'apiUrl' | 'apiToken' | 'storeNamespace'>): Authz {
  return trouble.authz(withPreviewTimes(openFgaAuthz({ ...options, timeoutMs: 10_000, onError: printAuthzFailure })));
}

/** Marks what a fixture changed and pushes it, once. Answers whether all of it arrived, and prints why when it did not. */
export async function pushed(sync: TestAuthzSync, tenantId: string, objects: readonly AuthzObject[]) {
  const started = performance.now();
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  const arrived = await sync.flush(tenantId, objects);
  if (!arrived) {
    console.error('The push of ' + objects.map(({ type }) => type).join(', ') + ' was not confirmed after '
      + String(Math.round(performance.now() - started)) + ' ms. Lately:\n' + trouble.report());
  }
  return arrived;
}
