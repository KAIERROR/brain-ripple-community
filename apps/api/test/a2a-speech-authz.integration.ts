import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkA2aSpeech } from '../src/a2a-speech.ts';

const internalChannel = { enabled: true, guests: false, paused: false, level: 'internal', audienceCeiling: 'internal' } as const;
const speech = { channel: internalChannel, chain: 'agent_initiated', taskLevel: 'internal', body: '已完成。' } as const;

void test('WO-55b rejects Agent-initiated speech with the switch off but allows a human-started chain', () => {
  const channel = { ...internalChannel, enabled: false };
  assert.deepEqual(checkA2aSpeech({ ...speech, channel }), { outcome: 'denied', reason: 'auto_speak_off' });
  assert.deepEqual(checkA2aSpeech({ ...speech, channel, chain: 'human_requested' }), {
    outcome: 'allow', level: 'internal', mentions: [], body: speech.body,
  });
});

void test('WO-55b denies guests, public work items and paused Agents even on a human-started chain', () => {
  const input = { ...speech, chain: 'human_requested' } as const;
  assert.deepEqual(checkA2aSpeech({ ...input, channel: { ...internalChannel, guests: true } }), {
    outcome: 'denied', reason: 'guest_present',
  });
  assert.deepEqual(checkA2aSpeech({ ...input, workItemLevel: 'public' }), { outcome: 'denied', reason: 'guest_present' });
  assert.deepEqual(checkA2aSpeech({ ...input, channel: { ...internalChannel, paused: true } }), {
    outcome: 'denied', reason: 'agent_paused',
  });
});

void test('WO-55b refuses to send data beyond the audience ceiling without lowering its label', () => {
  assert.deepEqual(checkA2aSpeech({ ...speech, taskLevel: 'confidential' }), { outcome: 'denied', reason: 'permission' });
  assert.deepEqual(checkA2aSpeech({ ...speech, workItemLevel: 'secret' }), { outcome: 'denied', reason: 'permission' });
  const channel = { ...internalChannel, level: 'confidential', audienceCeiling: 'confidential' } as const;
  assert.deepEqual(checkA2aSpeech({ ...speech, channel, workItemLevel: 'internal' }), {
    outcome: 'allow', level: 'confidential', mentions: [], body: speech.body,
  });
});

void test('WO-55b never sends audience-wide mentions, including in a message needing review', () => {
  for (const body of ['＠所有人 報價 NT$1', '@頻道 已完成', '@[所有人](usr_test) 已完成', '@channel testing', '@everyone!']) {
    assert.deepEqual(checkA2aSpeech({ ...speech, body }), { outcome: 'denied', reason: 'permission' }, body);
  }
});

void test('WO-55b sends locked or unknown text to its owner for review and deduplicates personal mentions', () => {
  assert.deepEqual(checkA2aSpeech({ ...speech, body: '報價 NT$1' }), { outcome: 'review', reason: 'money' });
  assert.deepEqual(checkA2aSpeech({ ...speech, body: '請幫忙處理外部事務' }), { outcome: 'review', reason: 'unclassified' });
  const body = '@[測試成員](usr_a) @[測試成員](usr_a) 進行中。';
  assert.deepEqual(checkA2aSpeech({ ...speech, body }), {
    outcome: 'allow', level: 'internal', mentions: ['usr_a'], body: '進行中。',
  });
  assert.deepEqual(checkA2aSpeech({ ...speech, body: '@[薪資 300 元](usr_a) 進行中。' }), { outcome: 'review', reason: 'money' });
});
