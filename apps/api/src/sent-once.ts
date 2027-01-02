import { sql } from 'kysely';
import type { Handoff } from '@brain-ripple/contracts/a2a';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError } from './http.ts';

// A message with a key is received once: an app gives it one (client_key) and sends it again with that key when it did not
// see the answer. Every route that takes one does the same, in this order: sign-in, rate limit, may the caller still use
// this place; then lockSent; then, in a statement of its own, the look for an earlier message with the key. Found and the
// same as what is stored now: that is the answer (200) and nothing is made. Not the same, or nobody can tell: 409.
// A channel or direct message that was edited or deleted since is not compared: it is the answer.
// Not found: the message is stored with the key. The unique indexes of migration 241 are the last line behind this.

/**
 * Held to the end of the transaction: two sends of one message wait for each other here, before anything else is locked.
 * READ COMMITTED: only a statement that starts after this one sees what the first send stored.
 */
export async function lockSent(tx: DbTransaction, session: DbSession, place: string, key: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${['sent', session.tenantId, session.userId, place, key].join(':')}, 0))`
    .execute(tx);
}

/** 409: this key was received with something else in it, or it cannot be told. Says nothing of what was stored. */
export const sentDifferently = () => new ApiError('SENT_DIFFERENTLY');

export const sameList = (one: readonly string[], other: readonly string[]) =>
  one.length === other.length && one.every((value, index) => value === other[index]);
/** In any order; an id counts as often as it is there. */
export const sameSet = (one: readonly string[], other: readonly string[]) => sameList([...one].sort(), [...other].sort());

export const sameContext = (one: Handoff['context'], other: Handoff['context']) =>
  one.channel_id === other.channel_id && one.topic === other.topic && one.work_item_id === other.work_item_id
  && sameList(one.message_ids, other.message_ids) && sameList(one.source_ids, other.source_ids);
