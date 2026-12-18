import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { UnansweredTable, unansweredNotice } from './kb-unanswered.tsx';

const report = {
  since: '2026-11-29T00:00:00.000Z', until: '2026-12-06T00:00:00.000Z', questions: 12, with_source: 9,
  items: [
    { question: '可以答應客戶支援離線使用嗎？', count: 2, last_asked_on: '2026-12-05' },
    { question: '請假要怎麼申請？', count: 1, last_asked_on: '2026-12-04' },
  ],
};

test('lists questions without a source with their counts, and never who asked', () => {
  const html = renderToStaticMarkup(<UnansweredTable report={report} />);
  expect(html).toContain('可以答應客戶支援離線使用嗎？');
  expect(html).toContain('<td>2</td>');
  expect(html).toContain('12 題知識問答，其中 9 題找到來源');
  expect(html).toContain('不顯示是誰問的');
  expect(html).not.toMatch(/提問人|asker|usr_/);
  expect(html).toContain('<td>12/5</td>');
  expect(html).not.toMatch(/\d{1,2}:\d{2}/);
  expect(unansweredNotice()).toBe(`查不到來源的題目，會匿名給${defaultTierLabels.core}看 7 天，30 天後刪除。`);
  expect(html).toContain(unansweredNotice());
});

test('an empty week says so instead of an empty table', () => {
  const html = renderToStaticMarkup(<UnansweredTable report={{ ...report, items: [] }} />);
  expect(html).toContain('最近 7 天沒有找不到來源的題目');
  expect(html).not.toContain('<table');
});
