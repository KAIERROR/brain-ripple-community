import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { desktopProofMessage, type DesktopProofFields } from '@brain-ripple/contracts/desktop';
import { desktopProofValid } from '../src/desktop-proof.ts';

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  return { key: raw, prove: (fields: DesktopProofFields) => sign(null, Buffer.from(desktopProofMessage(fields)), privateKey).toString('base64url') };
};
const fields: DesktopProofFields = {
  kind: 'approval', id: 'apr_1', answer: 'approve', scope: 'once', bridge_id: 'brg_1', tenant_id: 'tnt_1', user_id: 'usr_1',
  issued_at: '2026-12-12T00:00:00.000Z',
};
const mac = pair();

void test('takes the registered key\'s own signature over these fields', () => {
  assert.equal(desktopProofValid(mac.key, fields, mac.prove(fields)), true);
});

void test('refuses a proof made for anything else', () => {
  const proof = mac.prove(fields);
  const others: Partial<DesktopProofFields>[] = [
    { kind: 'decision' }, { kind: 'takeover' }, { id: 'apr_2' }, { answer: 'reject' }, { scope: 'conversation_app' }, { bridge_id: 'brg_2' },
    { tenant_id: 'tnt_2' }, { user_id: 'usr_2' }, { issued_at: '2026-12-12T00:00:01.000Z' },
  ];
  for (const other of others) assert.equal(desktopProofValid(mac.key, { ...fields, ...other }, proof), false, JSON.stringify(other));
});

void test('refuses another key, no key, no proof and malformed ones, without throwing', () => {
  const proof = mac.prove(fields);
  assert.equal(desktopProofValid(pair().key, fields, proof), false);
  for (const key of [null, undefined, '', 'A'.repeat(42), 'A'.repeat(43)]) assert.equal(desktopProofValid(key, fields, proof), false);
  for (const bad of [undefined, '', 'A'.repeat(85), 'A'.repeat(86), proof + '=']) assert.equal(desktopProofValid(mac.key, fields, bad), false);
});
