import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { bridgePairAsked, bridgePaths } from '@brain-ripple/contracts/bridge';
import type { BridgePair } from '@brain-ripple/contracts/bridge';
import { openDb } from '../src/db.ts';

/**
 * Pairing in tests that are about something else. The person's own session asks for the pairing through the API, and
 * the row is then marked signed in and confirmed straight in the database, the way the browser page would leave it.
 * pair-confirm.integration.ts walks the real browser steps; everything else pairs through here.
 */
interface Device { device_name: string; desktop_key?: string }
/** Sends one POST with the person's session. Takes the path without /api, like most test `call` helpers. */
export type Ask = (path: string, body: object) => Promise<unknown>;

let adminDb: ReturnType<typeof openDb> | undefined;
function admin() {
  const url = process.env.DATABASE_ADMIN_TEST_URL;
  if (!url) throw new Error('Set DATABASE_ADMIN_TEST_URL to confirm pairings in tests');
  adminDb ??= openDb(url, undefined, { max: 1, name: 'pair confirm pool', exitOnIdle: true });
  return adminDb;
}

/** Answers of the `call` helpers come either as the parsed JSON or as { status, json }. */
function jsonOf(answer: unknown) {
  return answer !== null && typeof answer === 'object' && 'json' in answer && 'status' in answer
    ? (answer as { json: unknown }).json : answer;
}

/** The admin connection to the database the API under test uses. A test with its own scratch database passes its own. */
export type AdminDb = ReturnType<typeof openDb>;

/** Marks one asked pairing as signed in and confirmed. */
export async function confirmAsked(id: string, db: AdminDb = admin()) {
  const done = await sql`update bridge_pair_requests set signed_in_at = now(), confirmed_at = now()
    where id = ${id} and confirmed_at is null and expires_at > now()`.execute(db);
  assert.equal(Number(done.numAffectedRows ?? 0), 1, 'pairing ' + id + ' was not waiting');
}

/** The body POST /bridges wants for `device`, with a pairing that is already confirmed. */
export async function confirmedPair(ask: Ask, device: Device, db?: AdminDb): Promise<BridgePair> {
  const asked = bridgePairAsked.parse(jsonOf(await ask(bridgePaths.confirmations.replace(/^\/api/, ''), device)));
  await confirmAsked(asked.id, db);
  return { ...device, confirmation: { id: asked.id, secret: asked.secret } };
}
