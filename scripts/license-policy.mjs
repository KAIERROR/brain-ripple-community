// License rules for scripts/license-scan.mjs, kept apart so they can be unit tested (scripts/license-policy.test.mjs).

// Licenses we may elect from a plain SPDX "A OR B". Only well-known permissive licenses: an unknown or commercial
// alternative ("GPL-3.0 OR Commercial") never makes a package pass.
export const electable = new Set([
  '0BSD', 'Apache-2.0', 'BlueOak-1.0.0', 'BSD-2-Clause', 'BSD-3-Clause', 'CC0-1.0', 'ISC', 'MIT', 'MIT-0',
  'Python-2.0', 'Unlicense', 'Zlib',
]);

// A plain SPDX "A OR B" lets us choose: elect an alternative from the permissive list and say which (
// node-forge is "BSD-3-Clause OR GPL-2.0"; we use it under BSD-3-Clause). AND / WITH / nested expressions are not
// elected and fall through to the single-license rules, which block any GPL in them.
export function policy(license) {
  const inner = license.trim().replace(/^\((.*)\)$/, '$1');
  const alternatives = inner.split(/\s+OR\s+/i).map(alternative => alternative.trim());
  if (alternatives.length > 1 && !/[()]|\s(?:AND|WITH)\s/i.test(inner)) {
    const elected = alternatives.find(alternative => electable.has(alternative));
    return elected ? `PASS: elected ${elected}` : single(inner);
  }
  return single(license);
}

export function single(license) {
  if (/(?:^|[^a-z0-9])(?:A?GPL(?=-|\b)|SSPL\b|BUSL\b|Elastic-2\.0\b|ELv2\b)/i.test(license)) {
    return 'BLOCK';
  }
  if (!license.trim() ||
      /\b(?:unknown|unlicensed|none|noassertion|unlicense[d]? license|licenseref|see license|custom|proprietary|commercial)\b/i.test(license)) {
    return 'MISSING';
  }
  if (/(?:^|[^a-z0-9])LGPL(?=-|\b)/i.test(license)) return 'WARN';
  return 'PASS';
}
