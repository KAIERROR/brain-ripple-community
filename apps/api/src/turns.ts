import { setImmediate as nextTurn } from 'node:timers/promises';

// While a loop works without waiting for anything, no other request of this process is answered. A loop that may be long
// asks after each small step whether its time is up, and then lets the others go first.
const workMs = 10;
let lastTurn = 0;

/** Asked apart from taking the turn, so that a step that is in time costs no await. */
export const turnDue = () => performance.now() - lastTurn >= workMs;

export async function takeTurn() {
  await nextTurn();
  lastTurn = performance.now();
}

