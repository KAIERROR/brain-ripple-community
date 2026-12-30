// The buttons of a laid-out reply, and a reply that cannot be laid out, on a fake DOM (fake-dom.ts). FAKE data only.
import { act, createElement } from 'react';
import type * as StreamdownPackage from 'streamdown';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { button, installFakeDom, press } from '../agent-thread/fake-dom.ts';
import type { FakeElement } from '../agent-thread/fake-dom.ts';

vi.mock('streamdown', async original => {
  const real = await original<typeof StreamdownPackage>();
  return { ...real, Streamdown: (props: StreamdownPackage.StreamdownProps) => {
    if (typeof props.children === 'string' && props.children.includes('FAKE broken')) throw new Error('FAKE: cannot be laid out');
    return createElement(real.Streamdown, props);
  } };
});
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentReply } = await import('./agent-reply.tsx');
const { mostAddressCharacters } = await import('./reply-marks.ts');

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
  vi.restoreAllMocks();
});
const draw = (text: string, live = false) => { act(() => { root.render(<AgentReply key={text} text={text} live={live} />); }); };
const pressed = async (name: string) => { await act(async () => { press(button(box, name)); await Promise.resolve(); }); };

test('「複製表格」copies cells for a spreadsheet, with names instead of marks', async () => {
  draw('| 誰 | 公式 | 變化 |\n| --- | --- | --- |\n| @[小研](agt_fake) | =1+1 | -3.5% |');
  await pressed('複製表格');
  expect(copied).toHaveBeenCalledExactlyOnceWith("誰\t公式\t變化\n'@小研\t'=1+1\t-3.5%");
  await vi.waitFor(() => { expect(button(box, '已複製')).toBeDefined(); });
});

test('「複製」copies all of the code, also the lines that are not shown', async () => {
  const code = Array.from({ length: 25 }, (_, at) => 'line ' + String(at + 1)).join('\n');
  draw('```\n' + code + '\n```');
  expect(box.textContent).not.toContain('line 25');
  await pressed('複製');
  expect(copied).toHaveBeenCalledExactlyOnceWith(code);
  await pressed('展開全部（共 25 行）');
  expect(box.textContent).toContain('line 25');
  await pressed('收合');
  expect(box.textContent).not.toContain('line 25');
});

test('a copy that fails says so and what to do', async () => {
  copied.mockRejectedValue(new Error('FAKE: denied'));
  draw('![圖](https://picture.example/a.png)');
  await pressed('複製網址');
  await vi.waitFor(() => { expect(box.textContent).toContain('複製失敗，請選取文字自己複製。'); });
  expect(button(box, '複製網址')).toBeDefined();
});

test('a reply that cannot be laid out is shown as it was written', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  draw('FAKE broken **reply**');
  expect(box.textContent).toBe('排版失敗，先顯示原文。FAKE broken **reply**');
});

test('a reply that uses an address written elsewhere in it more than the limit allows is shown as it was written', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(100 * 100).toBe(mostAddressCharacters);
  expect(73 * 137).toBe(mostAddressCharacters + 1);
  for (const [used, shown] of [['[甲][1] ', '甲（https://other.example/'], ['![甲][1] ', '外部圖片沒有載入']] as const) {
    // The address and its uses, in one quote.
    const reply = (uses: number, length: number) => '> ' + used.repeat(uses) + '\n>\n> [1]: ' + 'https://other.example/'.padEnd(length, 'a');
    for (const live of [false, true]) {
      draw(reply(100, 100), live);
      expect(box.textContent).not.toContain('排版失敗');
      expect(box.textContent.split(shown).length - 1).toBe(100);
      draw(reply(73, 137), live);
      expect(box.textContent).toContain('排版失敗，先顯示原文。');
      expect(box.textContent).not.toContain(shown);
    }
  }
});
