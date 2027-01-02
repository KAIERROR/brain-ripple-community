// One step as a person sees it: its words, its reason and its buttons. Drawn without a page; FAKE data.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { stepReasonLabels } from '@brain-ripple/contracts/dm';

import type { LiveStep } from '../agent-thread/thread-model.ts';
import { StepRows, stepsSummary } from './step-row.tsx';

const at = '2026-12-24T01:00:00.000Z';
const draw = (more: Partial<LiveStep>, seeCard?: () => () => void) => {
  const html = renderToStaticMarkup(
    <StepRows steps={[{ seq: 1, label: '寄出郵件', at, ...more }]} task="running" {...(seeCard && { seeCard })} />,
  );
  return { html, text: html.replace(/<time.*?<\/time>/g, '').replace(/<[^>]+>/g, '|').split('|').filter(Boolean) };
};
/** Words that say more than is known: a step that ended may not have reached what it was for. */
const promises = /成功|完成|已寫入/;

test('a step that is done is read out as ended, and promises no more', () => {
  const { html, text } = draw({ state: 'done' });
  expect(text).toEqual(['✓', '寄出郵件', '結束', '時間：']);
  expect(html).toContain('<span class="sr-only">結束</span>');
  expect(html).not.toMatch(promises);
});

test('a step without a state says nothing of how it stands, not even to a screen reader', () => {
  expect(draw({}).text).toEqual(['·', '寄出郵件', '時間：']);
});

test('a step that goes on or did not end well has a mark and a word of its own', () => {
  const expected = [['running', '◌', '進行中'], ['denied', '⊘', '被拒絕'], ['failed', '✕', '失敗'], ['interrupted', '■', '被中斷']] as const;
  for (const [state, mark, word] of expected) expect(draw({ state }).text.slice(0, 3)).toEqual([mark, '寄出郵件', word]);
});

test('each reason is told in its own sentence', () => {
  for (const reason of ['rejected', 'not_allowed', 'too_long', 'taken_over', 'tool_error'] as const) {
    expect(draw({ state: 'failed', reason }).text).toContain(`原因：${stepReasonLabels[reason]}`);
  }
  expect(new Set(Object.values(stepReasonLabels)).size).toBe(5);
});

test('a step that did not end well and gives no reason says that there is none', () => {
  for (const state of ['denied', 'failed', 'interrupted'] as const) expect(draw({ state }).text.join('')).toContain('沒有說明原因。');
});

test('an interrupted step says that what it did is not undone', () => {
  expect(draw({ state: 'interrupted', reason: 'taken_over' }).text).toContain(`原因：${stepReasonLabels.taken_over}已做完的動作不會復原。`);
  expect(draw({ state: 'failed', reason: 'tool_error' }).html).not.toContain('復原');
});

test('a waiting step says for what it waits', () => {
  expect(draw({ state: 'waiting', waiting_for: 'approval' }).text).toContain('等你核准');
  expect(draw({ state: 'waiting', waiting_for: 'decision' }).text).toContain('等你決定');
  expect(draw({ state: 'waiting', waiting_for: 'takeover' }).text).toContain('等人接手瀏覽器');
});

test('a waiting step that does not say for what has no way to a card', () => {
  const see = () => () => undefined;
  const { html, text } = draw({ state: 'waiting', approval_id: 'apr_1' }, see);
  expect(text).toEqual(['⏸', '寄出郵件', '等待中', '時間：']);
  expect(html).not.toContain('<button');
  expect(draw({ state: 'waiting', waiting_for: 'approval', approval_id: 'apr_1' }, see).html).toContain('看核准卡</button>');
});

test('the steps are counted, and each way of not ending well for itself', () => {
  const steps = (['done', 'failed', 'denied', 'failed', 'interrupted', 'waiting'] as const).map((state, index) => ({ seq: index + 1, label: '步驟', at, state }));
  expect(stepsSummary(steps, 'running')).toBe('6 個步驟，2 個失敗、1 個被拒絕、1 個被中斷、1 個等待中');
  expect(stepsSummary(steps.slice(0, 1), 'running')).toBe('1 個步驟');
});
