import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { ActionLevel } from '@brain-ripple/contracts/policy';

import { ActionLimitField } from './action-limit.tsx';
import type { PickedLimit } from './action-limit.tsx';

const words: Record<ActionLevel, string> = { A0: 'A0 只回答', A1: 'A1 讀與草稿', A2: 'A2 內部變更', A3: 'A3 對外動作' };
const field = (value: PickedLimit, applies: ActionLevel | 'ask' | null) => renderToStaticMarkup(
  <ActionLimitField label="動作上限" value={value} applies={applies} automaticText="自動（A2 內部變更）" options={['A0', 'A1', 'A2']}
    words={words} onChange={vi.fn()} />);
const line = (html: string) => {
  const id = /<select aria-describedby="([^"]+)"/.exec(html)?.[1];
  return html.split(`<p id="${String(id)}"`)[1]?.replace(/^[^>]*>/, '').replace(/<\/p>.*$/, '');
};

test('the line under the action limit says what the limit that applies now allows, the automatic one included', () => {
  expect(line(field('A0', 'A0'))).toBe('這一則只會讀和回答，不寫入、不對外。');
  expect(line(field('A1', 'A1'))).toBe('這一則只會讀和寫草稿，不會改動或對外。');
  expect(line(field('', 'A2'))).toBe('這一則可能改動公司內部資料，不會對外。');
  expect(line(field('A1', 'ask'))).toBe('這一則只能問：不寫入、不對外。');
  expect(field('A1', 'A1')).toMatch(/<option value="A1" selected="">/);
});

test('a picked limit that cannot be used now has no line that says what it allows', () => {
  const html = field('A2', null);
  expect(html).toContain('<option value="A2" selected="">');
  expect(html).not.toContain('這一則');
  expect(html).not.toContain('aria-describedby');
});
