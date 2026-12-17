import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import type { ActionLevel } from '@brain-ripple/contracts/policy';

import { ScheduleLimitField } from './schedules-views.tsx';

const field = (level: ActionLevel) => renderToStaticMarkup(<ScheduleLimitField level={level} onPick={() => undefined} />);

describe('the action limit in the new schedule form', () => {
  test('A1 says what it allows, and that every later run uses it without asking', () => {
    expect(field('A1')).toContain('<p id="schedule-limit-note" role="status">只會讀和寫草稿，不會改動或對外。之後每次執行都用這個上限，不會再問。</p>');
    expect(field('A1')).toContain('aria-describedby="schedule-limit-note"');
  });

  test('A2 says what it allows, and that every later run uses it without asking', () => {
    expect(field('A2')).toContain('<p id="schedule-limit-note" role="status">可能改動公司內部資料，不會對外。之後每次執行都用這個上限，不會再問。</p>');
    expect(field('A2')).toContain('aria-describedby="schedule-limit-note"');
  });

  test('A0, where the form starts, says nothing more', () => {
    expect(field('A0')).toContain('<option value="A0" selected="">');
    expect(field('A0')).not.toContain('schedule-limit-note');
    expect(field('A0')).not.toContain('不會再問');
  });
});
