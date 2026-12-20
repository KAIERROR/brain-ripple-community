// The policy checks (e2e/csp.spec.ts) in Firefox. Everything else, the built pages and the report check included, is as
// in playwright.config.ts.
import { defineConfig } from '@playwright/test';

import base from './playwright.config.ts';

export default defineConfig({
  ...base,
  use: { ...base.use, browserName: 'firefox' },
  projects: [
    { name: 'join', testMatch: '**/join.setup.ts' },
    { name: 'policy', dependencies: ['join'], testMatch: '**/csp.spec.ts' },
  ],
});
