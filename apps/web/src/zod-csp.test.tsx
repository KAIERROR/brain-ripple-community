import { expect, test } from 'vitest';
import { z } from 'zod';

import { contentSecurityPolicy } from '../vite.config.ts';
import './zod-csp.ts';

test('zod runs without Function, and the policy allows no inline code, eval or other origins', () => {
  expect(z.config().jitless).toBe(true);
  expect(contentSecurityPolicy).not.toMatch(/unsafe-|\*|https?:/);
  expect(contentSecurityPolicy).toContain("script-src 'self'");
  expect(contentSecurityPolicy).toContain("style-src 'self'");
  expect(contentSecurityPolicy).toContain("frame-ancestors 'none'");
});
