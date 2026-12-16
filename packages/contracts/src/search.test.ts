import { describe, expect, test } from 'vitest';

import {
  containsAll, displayText, highlightParts, messageSearchQuery, searchQueryProblem, searchSnippet, searchTerms,
} from './search.ts';

describe('search contract', () => {
  test('terms: whitespace separated, de-duplicated without case, at least two characters each, at most five', () => {
    expect(searchTerms('  預算  Budget budget 會議 ')).toEqual(['預算', 'Budget', '會議']);
    expect(searchQueryProblem('預算')).toBeNull();
    expect(searchQueryProblem('ok')).toBeNull();
    expect(searchQueryProblem('預')).toBe('每個關鍵字至少要兩個字。');
    expect(searchQueryProblem('預算 a')).toBe('每個關鍵字至少要兩個字。');
    expect(searchQueryProblem('aa bb cc dd ee ff')).toBe('最多 5 個關鍵字。');
    expect(searchQueryProblem('   ')).toBe('請輸入要找的字。');
    // Emoji and other astral characters count as one character each.
    expect(searchQueryProblem('😀')).toBe('每個關鍵字至少要兩個字。');
  });

  test('query: filters, cursor and limits are validated', () => {
    expect(messageSearchQuery.parse({ q: '預算' })).toMatchObject({ scope: 'all', limit: 20 });
    expect(messageSearchQuery.safeParse({ q: '預' }).success).toBe(false);
    expect(messageSearchQuery.safeParse({ q: '預算', scope: 'dms', channel_id: 'chn_x' }).success).toBe(false);
    expect(messageSearchQuery.safeParse({ q: '預算', from: '2026-12-05T00:00:00Z', to: '2026-12-04T00:00:00Z' }).success).toBe(false);
    expect(messageSearchQuery.safeParse({ q: '預算', cursor: '2026-12-05T01:02:03.123456Z|msg_a' }).success).toBe(true);
    expect(messageSearchQuery.safeParse({ q: '預算', cursor: "x' or 1=1" }).success).toBe(false);
    expect(messageSearchQuery.safeParse({ q: '預算', limit: '51' }).success).toBe(false);
    expect(messageSearchQuery.safeParse({ q: '預算', extra: '1' }).success).toBe(false);
  });

  test('matching uses the text as shown: mention tokens are names, not ids', () => {
    const body = '請 @[Bob](usr_bob) 和 @[法務](agt_legal) 看 Budget';
    expect(displayText(body)).toBe('請 @Bob 和 @法務 看 Budget');
    expect(containsAll(displayText(body), ['budget', '@bob'])).toBe(true);
    expect(containsAll(displayText(body), ['usr_bob'])).toBe(false);
  });

  test('snippet: around the first match, on one line, never splitting characters', () => {
    const long = '前'.repeat(60) + '預算會議' + '後'.repeat(100);
    const snippet = searchSnippet(long, ['預算'], 10);
    expect(snippet).toBe('…' + '前'.repeat(10) + '預算會議' + '後'.repeat(16) + '…');
    expect(searchSnippet('短\n訊息 預算', ['預算'])).toBe('短 訊息 預算');
    expect(searchSnippet('😀'.repeat(50) + 'ok', ['ok'], 3)).toBe('…😀😀😀ok');
  });

  test('highlight: every match of every term, any case, longest term first', () => {
    expect(highlightParts('Budget 預算 budget', ['BUDGET', '預算'])).toEqual([
      { text: 'Budget', match: true }, { text: ' ', match: false }, { text: '預算', match: true },
      { text: ' ', match: false }, { text: 'budget', match: true },
    ]);
    expect(highlightParts('預算會議', ['預算', '算會'])).toEqual([{ text: '預算會', match: true }, { text: '議', match: false }]);
    expect(highlightParts('nothing', ['zz'])).toEqual([{ text: 'nothing', match: false }]);
  });
});
