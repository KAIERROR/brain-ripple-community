import { expect, test } from 'vitest';

import { contentSecurityPolicy, productionContentSecurityPolicy } from './csp.ts';

test('the web app\'s CSP, word for word', () => {
  expect(contentSecurityPolicy).toBe("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "
    + "font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; "
    + "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
});

test('production adds only its own wss:// origin to connect-src', () => {
  const production = productionContentSecurityPolicy('wss://brain.example.com');
  expect(production).toBe(contentSecurityPolicy.replace("connect-src 'self'", "connect-src 'self' wss://brain.example.com"));
  expect(production.split('; ').filter(part => !contentSecurityPolicy.split('; ').includes(part)))
    .toEqual(["connect-src 'self' wss://brain.example.com"]);
});
