import { z } from 'zod';

import { ApiFailure } from './api.ts';

/**
 * The number of one message. It stays with the message (in its box or in the list) until something in it changes or the
 * server refuses it: sent again under it, the message is received once. `what`: everything it was sent with. `again`: the task it is another
 * attempt at (「重試」); the server numbers those itself.
 */
export const numbered = z.object({ what: z.string(), key: z.string(), again: z.string().optional() });
export type Numbered = z.infer<typeof numbered>;

/** The number `message` goes out with: the one it was sent with before, or a new one when anything in it is different. */
export function numberFor(message: object, before?: Numbered, again?: string): Numbered {
  const what = JSON.stringify(message);
  return before?.what === what ? { ...before } : { what, key: crypto.randomUUID(), ...(again !== undefined && { again }) };
}

/** What the server is told: never both (dmSend). */
export const sentAs = ({ key, again }: Numbered) => again === undefined ? { client_key: key } : { retry_of: again };

/** 409: the server has this number, and what it has cannot be told to be this message. This send stored nothing. */
export const sentDifferently = (problem: unknown) => problem instanceof ApiFailure && problem.code === 'SENT_DIFFERENTLY';

/** Gives a message that was refused that way another number: sent once more, it goes out as a new one. */
export function renewRefused(number: Numbered, problem: unknown) {
  if (!sentDifferently(problem)) return;
  number.key = crypto.randomUUID();
  delete number.again;
}
