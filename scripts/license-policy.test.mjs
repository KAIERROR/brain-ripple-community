import { describe, expect, test } from 'vitest';

import { policy } from './license-policy.mjs';

describe('license policy', () => {
  test('an OR expression passes only by electing a permissive license', () => {
    expect(policy('BSD-3-Clause OR GPL-2.0')).toBe('PASS: elected BSD-3-Clause');
    expect(policy('(MIT OR Apache-2.0)')).toBe('PASS: elected MIT');
    expect(policy('GPL-3.0 OR Commercial')).toBe('BLOCK');
    expect(policy('(GPL-3.0-only OR LicenseRef-Commercial)')).toBe('BLOCK');
    expect(policy('Commercial OR Proprietary')).toBe('MISSING');
    expect(policy('SSPL-1.0 OR BUSL-1.1')).toBe('BLOCK');
    expect(policy('LGPL-3.0 OR MPL-2.0')).toBe('WARN');
  });

  test('AND, WITH and nested expressions are never elected', () => {
    expect(policy('MIT AND GPL-3.0')).toBe('BLOCK');
    expect(policy('(MIT OR GPL-3.0) AND Apache-2.0')).toBe('BLOCK');
    expect(policy('GPL-2.0 WITH Classpath-exception-2.0 OR MIT')).toBe('BLOCK');
  });

  test('single licenses keep their rules', () => {
    expect(policy('MIT')).toBe('PASS');
    expect(policy('AGPL-3.0')).toBe('BLOCK');
    expect(policy('Commercial')).toBe('MISSING');
    expect(policy('')).toBe('MISSING');
    expect(policy('LGPL-2.1')).toBe('WARN');
  });
});
