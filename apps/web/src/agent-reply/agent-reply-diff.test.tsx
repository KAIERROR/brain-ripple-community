// A diff in an Agent's reply, on a fake DOM (fake-dom.ts). FAKE data only.
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { button, installFakeDom, press } from '../agent-thread/fake-dom.ts';
import type { FakeElement } from '../agent-thread/fake-dom.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentReply } = await import('./agent-reply.tsx');

let box: FakeElement;
let root: ReturnType<typeof createRoot>;
const copied = vi.fn<(text: string) => Promise<void>>();
beforeEach(() => {
  copied.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText: copied } });
  box = page.createElement('div');
  page.body.appendChild(box);
  root = createRoot(box as unknown as Element);
});
afterEach(() => {
  act(() => { root.unmount(); });
  page.body.removeChild(box);
  vi.unstubAllGlobals();
});
const html = (language: string, lines: string[], live = false) =>
  renderToStaticMarkup(<AgentReply text={'```' + language + '\n' + lines.join('\n') + (live ? '' : '\n```')} live={live} />);
const draw = (lines: string[]) => { act(() => { root.render(<AgentReply text={'```diff\n' + lines.join('\n') + '\n```'} />); }); };
const pressed = async (name: string) => { await act(async () => { press(button(box, name)); await Promise.resolve(); }); };
const numbered = (count: number, words: string) => Array.from({ length: count }, (_, at) => words + String(at + 1));

const small = ['--- a/src/total.ts', '+++ b/src/total.ts', '@@ -13,1 +13,2 @@', '-const tax = 0.05;', '+const tax = rate(country);', '+const fee = "<b>";'];
const region = 'role="region" aria-label="改動對照，可左右捲動"';

test('a diff shows its file, how many lines change, and each line with its numbers and what happened to it', () => {
  const shown = html('diff', small);
  expect(shown).toContain(region);
  expect(shown).toContain('<bdi>src/total.ts</bdi>');
  expect(shown).toContain('<span class="sr-only">新增行數 </span>+2</span>');
  expect(shown).toContain('<span class="sr-only">刪除行數 </span>−1</span>');
  expect(shown).toContain('<div class="diff-row diff-note">@@ -13,1 +13,2 @@</div>');
  expect(shown).toContain('<span class="diff-number old" aria-hidden="true">13</span><span class="diff-number" aria-hidden="true">  </span>'
    + '<span class="diff-sign" aria-hidden="true">−</span><span class="diff-text"><span class="sr-only">刪除：</span>const tax = 0.05;</span>');
  expect(shown).toContain('<span class="diff-number old" aria-hidden="true">  </span><span class="diff-number" aria-hidden="true">14</span>'
    + '<span class="diff-sign" aria-hidden="true">+</span><span class="diff-text"><span class="sr-only">新增：</span>const fee = &quot;&lt;b&gt;&quot;;</span>');
  expect(shown).toContain('>複製</button>');
});

test('a diff of several files names each, and one that names none is called 改動', () => {
  const several = html('patch', [...small, 'diff --git a/a.md b/b.md', 'rename from a.md', 'rename to b.md', '@@ -1 +1 @@', '-a', '+b']);
  expect(several).toContain('<bdi>2 個檔案的改動</bdi>');
  expect(several).toContain('<strong class="diff-file"><bdi>src/total.ts</bdi></strong>');
  expect(several).toContain('<strong class="diff-file"><bdi>b.md（原名 a.md）</bdi></strong>');
  const none = html('diff', ['-a', '+b']);
  expect(none).toContain('<bdi>改動</bdi>');
  expect(none).not.toContain('diff-number');
});

test('text that is called a diff but is none, and other code with + and -, are shown as code', () => {
  for (const shown of [html('diff', ['nothing', 'changed']), html('js', small)]) {
    expect(shown).not.toContain(region);
    expect(shown).toContain('aria-label="程式碼，可左右捲動"');
  }
});

test('a diff that is still being written is shown so far, without a way to copy it', () => {
  const shown = html('diff', small.slice(0, 5), true);
  expect(shown).toContain(region);
  expect(shown).toContain('const tax = rate(country);');
  expect(shown).toContain('產生中…');
  expect(shown).not.toContain('>複製</button>');
});

test('more than 6 unchanged lines in a row open and close on a press, and the one next to a change stays', async () => {
  draw([...numbered(8, ' early '), '-old', '+new', ...numbered(6, ' late ')]);
  expect(box.textContent).not.toContain('early 7');
  expect(box.textContent).toContain('early 8');
  expect(box.textContent).toContain('late 6');
  await pressed('展開 7 行未改動');
  expect(box.textContent).toContain('early 1');
  expect(box.textContent).toContain('early 7');
  await pressed('收合 7 行未改動');
  expect(box.textContent).not.toContain('early 1');
});

test('a long diff opens in full on a press, and 「複製」 copies all of it as it was written either way', async () => {
  const lines = [...numbered(25, '+new '), ...numbered(8, ' late ')];
  draw(lines);
  expect(box.textContent).toContain('new 16');
  expect(box.textContent).not.toContain('new 17');
  await pressed('複製');
  expect(copied).toHaveBeenLastCalledWith(lines.join('\n'));
  await pressed('展開全部（共 33 行）');
  expect(box.textContent).toContain('new 25');
  expect(box.textContent).toContain('late 8');
  expect(button(box, '收合 7 行未改動')).toBeDefined();
  await pressed('收合');
  expect(box.textContent).not.toContain('new 17');
});
