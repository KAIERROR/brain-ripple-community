// How much a small reply, one of 8,000 characters and one of 20,000 put on the screen, on a fake DOM (fake-dom.ts). FAKE data only.
// The time is printed and decides nothing. The long timeouts are for a slow machine.
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { installFakeDom } from '../agent-thread/fake-dom.ts';
import type { FakeElement } from '../agent-thread/fake-dom.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentReply } = await import('./agent-reply.tsx');
const { mostAddressCharacters, mostSigns } = await import('./reply-marks.ts');

const failed = '排版失敗，先顯示原文。';
const print = (what: string, start: number) => { console.log(what + ' took ' + String(Math.round(performance.now() - start)) + ' ms'); };

let box: FakeElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  box = page.createElement('div');
  page.body.appendChild(box);
  root = createRoot(box as unknown as Element);
});
afterEach(() => {
  act(() => { root.unmount(); });
  page.body.removeChild(box);
  vi.restoreAllMocks();
});

/** Half of the reply uses one address, and the other half is that address, in one quote. */
const oneAddress = (use: string) => (characters: number) => {
  const start = '> ' + use.repeat(Math.floor(characters / 2 / use.length)) + '\n>\n> [1]: ';
  return start + 'https://other.example/'.padEnd(characters - start.length, 'a');
};
/** Parts of 200 characters, with 11 pictures and their address in each. One part is far below the limit on addresses. */
const inParts = (gap: string) => (characters: number) =>
  ('> ' + '![甲][1] '.repeat(11) + '\n>\n> [1]:' + gap + 'https://other.example/'.padEnd(98, 'a') + '\n\n').repeat(characters / 200);
const replies = {
  'a very wide table': (characters: number) =>
    '甲|'.repeat(characters / 8) + '\n' + '-|'.repeat(characters / 8) + '\n' + '乙\n'.repeat(characters / 4 - 2) + '\n後',
  'links to one long address': oneAddress('[甲][1] '),
  'pictures from one long address': oneAddress('![甲][1] '),
  'pictures in parts of 200 characters': inParts(' '),
  'pictures in parts of 200 characters, set out another way': inParts('\t'),
};

for (const [what, write] of Object.entries(replies)) {
  test.each([8_000, 20_000])(`a reply of %i characters with ${what} keeps what it shows within the limit`, (characters) => {
    const reply = write(characters);
    expect(reply.length).toBe(characters);
    for (const live of [false, true]) {
      const start = performance.now();
      act(() => { root.render(<AgentReply key={String(live)} text={reply} live={live} />); });
      print(`${what}, ${String(characters)} characters, ${live ? 'still being written' : 'finished'}`, start);
      const shown = box.textContent;
      expect(shown.length).toBeLessThanOrEqual(characters + mostAddressCharacters);
      expect(shown.startsWith(failed)).toBe(true);
    }
  }, 120_000);

  test(`a small reply with ${what} is laid out`, () => {
    for (const live of [false, true]) {
      act(() => { root.render(<AgentReply key={String(live)} text={write(200)} live={live} />); });
      expect(box.textContent).toContain('甲');
      expect(box.textContent).not.toMatch(/排版失敗|\||\[1\]/);
    }
  });
}

test('a reply full of signs of emphasis is laid out at the limit, and shown as it was written far above it', () => {
  for (const [reply, laidOut] of [['*a_'.repeat(mostSigns / 2), true], ['*a_'.repeat(7_000), false]] as const) {
    const start = performance.now();
    const html = renderToStaticMarkup(<AgentReply text={reply} />);
    print(`${String(reply.length)} characters full of signs`, start);
    expect(html.includes(failed)).toBe(!laidOut);
  }
}, 120_000);
