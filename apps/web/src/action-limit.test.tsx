import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { ActionLevel } from '@brain-ripple/contracts/policy';

import { ActionLimitView, widensLimit, WiderLimitQuestion } from './action-limit.tsx';
import type { PickedLimit } from './action-limit.tsx';

const words: Record<ActionLevel, string> = { A0: 'A0 只回答', A1: 'A1 讀與草稿', A2: 'A2 內部變更', A3: 'A3 對外動作' };
interface Props { children?: ReactNode; onChange?: (event: { currentTarget: { value: string } }) => void }

function select(tree: ReactNode): Props | undefined {
  if (Array.isArray(tree)) return tree.map(item => select(item as ReactNode)).find(Boolean);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return undefined;
  const element = tree as ReactElement<Props>;
  return element.type === 'select' ? element.props : select(element.props.children);
}
const view = (value: PickedLimit, asked?: PickedLimit) => {
  const onChange = vi.fn<(next: PickedLimit) => void>();
  const onAsk = vi.fn<(next: PickedLimit | undefined) => void>();
  const tree = ActionLimitView({
    label: '動作上限', value, automatic: 'A2', automaticText: '自動（A2 內部變更）', options: ['A0', 'A1', 'A2'], words, onChange, asked, onAsk,
  });
  return { tree, onChange, onAsk, html: renderToStaticMarkup(tree) };
};

test('wider is measured against what applies now, the automatic limit included', () => {
  expect(widensLimit('A0', 'A1', 'A2')).toBe(true);
  expect(widensLimit('A0', '', 'A2')).toBe(true);
  expect(widensLimit('', 'A1', 'A2')).toBe(false);
  expect(widensLimit('', 'A2', 'A2')).toBe(false);
  expect(widensLimit('A1', 'A0', 'A2')).toBe(false);
});

test('a lower limit applies at once', () => {
  const { tree, onChange, onAsk, html } = view('');
  select(tree)?.onChange?.({ currentTarget: { value: 'A0' } });
  expect(onChange).toHaveBeenCalledWith('A0');
  expect(onAsk).toHaveBeenCalledWith(undefined);
  expect(html).not.toContain('alertdialog');
});

test('a wider limit only asks: it does not apply before the yes', () => {
  for (const next of ['A1', ''] as const) {
    const { tree, onChange, onAsk } = view('A0');
    select(tree)?.onChange?.({ currentTarget: { value: next } });
    expect(onChange, next || 'automatic').not.toHaveBeenCalled();
    expect(onAsk, next || 'automatic').toHaveBeenCalledWith(next);
  }
});

test('while it asks, the select still shows the limit that applies', () => {
  const { html } = view('A0', 'A1');
  expect(html).toContain('role="alertdialog"');
  expect(html).toMatch(/<option value="A0" selected="">/);
  // After sending, the limit is automatic again: the old question is gone.
  expect(view('', 'A1').html).not.toContain('alertdialog');
});

test('the question says in full what the wider limit allows, and the keyboard is on 取消', () => {
  const question = (next: PickedLimit) => renderToStaticMarkup(
    <WiderLimitQuestion next={next} automatic="A2" words={words} onConfirm={vi.fn()} onCancel={vi.fn()} />);
  expect(question('A1')).toContain('要改成「A1 讀與草稿」嗎？只會讀和寫草稿，不會改動或對外。');
  expect(question('')).toContain('要改成「自動（A2 內部變更）」嗎？可能改動公司內部資料，不會對外。');
  expect(question('A1')).toContain('對外動作會先問你；你先前允許過的工具或 App，可能不再問。');
  expect([...question('A1').matchAll(/<button[^>]*autofocus=""[^>]*>([^<]+)/g)].map(match => match[1])).toEqual(['取消']);
});
