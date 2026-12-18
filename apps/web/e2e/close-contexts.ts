import { test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';

/**
 * Closes the contexts a test opened (call it from test.afterEach). A route that reads the real answer before changing
 * it can still be busy when the test has seen what it waits for; closing the context under it throws "Response has
 * been disposed". After a passing test the routes are waited for, so an error of their own still fails the test; after
 * a failing one they are dropped, so a route held for an answer that never came does not hold up the close.
 */
export async function closeContexts(contexts: BrowserContext[]) {
  const info = test.info();
  const behavior = info.status === info.expectedStatus ? 'wait' : 'ignoreErrors';
  await Promise.all(contexts.splice(0).map(async context => {
    await Promise.all([context, ...context.pages()].map(target => target.unrouteAll({ behavior })));
    await context.close();
  }));
}
