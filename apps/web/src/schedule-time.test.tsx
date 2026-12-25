import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { cronShape } from '@brain-ripple/contracts/schedules';

import type { Schedule } from './s5a-api.ts';
import { cronFor, cronWords, firstPick, pickFields, pickOf, ScheduleEditForm, schedulePatch, ScheduleTimeFields } from './schedule-time.tsx';
import type { TimePick } from './schedule-time.tsx';

const nothing = () => undefined;
const at = new Date('2026-12-25T08:37:00.000Z');
/** What a create sends for these fields. */
const sent = (pick: TimePick) => { const { repeat, time } = pickFields(pick); return cronFor(repeat, time); };
const fields = (pick: TimePick, stored?: string, timezone?: string) =>
  renderToStaticMarkup(<ScheduleTimeFields pick={pick} onPick={nothing} stored={stored} timezone={timezone} />);
const values = (html: string, label: string) => {
  const list = new RegExp(label + '<select[^>]*>(.*?)</select>').exec(html)?.[1] ?? '';
  return [...list.matchAll(/<option value="([^"]*)"/g)].map(match => match[1]);
};
const chosen = (html: string, label: string) =>
  new RegExp(label + '<select[^>]*>.*?<option value="([^"]*)" selected=""').exec(html)?.[1];

const schedule = (trigger: Schedule['trigger']) => ({ title: '每日整理', instructions: '整理進度', trigger });
const cron = (expression: string, timezone = 'Asia/Taipei') => schedule({ kind: 'cron', cron: expression, timezone });
const draftOf = (expression: string, part: { title?: string; instructions?: string; pick?: Partial<TimePick> } = {}) => ({
  title: part.title ?? '每日整理', instructions: part.instructions ?? '整理進度', pick: { ...pickOf(expression, at), ...part.pick },
});

test('the list says each common time in words', () => {
  expect(cronWords('5 * * * *')).toBe('每小時的第 5 分');
  expect(cronWords('30 18 * * *')).toBe('每天 18:30');
  expect(cronWords('0 9 * * 1-5')).toBe('平日（週一到週五） 09:00');
  expect(cronWords('0 9 * * 7')).toBe('每週日 09:00');
  expect(cronWords('15 8 28 * *')).toBe('每月 28 日 08:15');
});

test('a time that is not a common one is shown as a custom time', () => {
  for (const other of ['*/5 * * * *', '0 9,18 * * *', '0 9 1 1 *', '0 9 1 * 1', '0 9 * * 1-4']) {
    expect(cronShape(other)).toBeNull();
    expect(cronWords(other)).toBe(`自訂時間（${other}）`);
  }
});

test('a monthly day after the 28th says that some months have no run', () => {
  expect(cronWords('0 9 31 * *')).toBe('每月 31 日 09:00，沒有這天的月份不會跑');
  expect(cronWords('0 9 29 * *')).toBe('每月 29 日 09:00，沒有這天的月份不會跑');
});

test('the time zone is named only when it is not Taipei', () => {
  expect(cronWords('0 9 * * *', 'Asia/Taipei')).toBe('每天 09:00');
  expect(cronWords('0 9 * * *', 'America/New_York')).toBe('每天 09:00（America/New_York 時間）');
  expect(cronWords('5 * * * *', 'Asia/Kolkata')).toBe('每小時的第 5 分（Asia/Kolkata 時間）');
  expect(cronWords('*/5 * * * *', 'America/New_York')).toBe('自訂時間（*/5 * * * *）（America/New_York 時間）');
});

test('every common time comes back from the form as the same cron', () => {
  for (const expression of ['0 * * * *', '59 * * * *', '30 18 * * *', '0 9 * * 1-5', '5 0 * * 0', '0 9 * * 6', '15 8 1 * *', '0 23 28 * *', '0 9 31 * *']) {
    expect(sent(pickOf(expression, at))).toBe(expression);
  }
});

test('an hourly schedule starts at the present minute', () => {
  const pick = { ...firstPick(at), repeat: 'hourly' };
  expect(pick.minute).toBe(37);
  expect(sent(pick)).toBe('37 * * * *');
  expect(chosen(fields(pick), '第幾分')).toBe('37');
});

test('a new monthly schedule offers only the days every month has', () => {
  const days = values(fields({ ...firstPick(at), repeat: 'monthly' }), '哪一天');
  expect(days).toHaveLength(28);
  expect([days.at(0), days.at(-1)]).toEqual(['1', '28']);
});

test('a stored 31st stays the chosen day in the form', () => {
  const html = fields(pickOf('0 9 31 * *', at), '0 9 31 * *');
  expect(chosen(html, '哪一天')).toBe('31');
  expect(values(html, '哪一天')).toHaveLength(29);
  expect(html).toContain('沒有 31 日的月份不會跑。');
});

test('a custom time stays the chosen one in the form', () => {
  const html = fields(pickOf('*/5 * * * *', at), '*/5 * * * *');
  expect(chosen(html, '重複')).toBe('custom');
  expect(html).toContain('自訂時間（*/5 * * * *）');
  expect(html).not.toContain('type="time"');
  expect(values(fields(firstPick(at)), '重複')).not.toContain('custom');
});

test('the form says that an hourly schedule keeps using the AI quota', () => {
  const note = '每小時會一直用你的 AI 額度和每日次數。';
  expect(fields({ ...firstPick(at), repeat: 'hourly' })).toContain(note);
  expect(fields({ ...firstPick(at), repeat: 'daily' })).not.toContain(note);
});

test('the form says that an hourly run is counted on the last one while that has not ended', () => {
  const note = '上一次的工作還沒結束時，這一次會併進去，不會另外開新的。';
  expect(fields({ ...firstPick(at), repeat: 'hourly' })).toContain(note);
  expect(fields({ ...firstPick(at), repeat: 'daily' })).not.toContain(note);
});

test('changing only the title or the text does not send the time', () => {
  for (const expression of ['0 9 * * 1', '5 * * * *', '0 9 31 * *', '*/5 * * * *', '00 09 * * 7']) {
    expect(schedulePatch(cron(expression), draftOf(expression, { title: ' 新名稱 ' }))).toEqual({ title: '新名稱' });
    expect(schedulePatch(cron(expression), draftOf(expression, { instructions: '改成這樣' }))).toEqual({ instructions: '改成這樣' });
  }
  expect(schedulePatch(cron('0 9 * * 1'), draftOf('0 9 * * 1'))).toEqual({});
});

test('a changed time keeps the time zone of the schedule', () => {
  expect(schedulePatch(cron('0 9 * * *', 'America/New_York'), draftOf('0 9 * * *', { pick: { repeat: 'monthly', day: 5 } })))
    .toEqual({ trigger: { kind: 'cron', cron: '0 9 5 * *', timezone: 'America/New_York' } });
});

test('an event, condition or webhook trigger is never sent by an edit', () => {
  const others: Schedule['trigger'][] = [
    { kind: 'event', event: 'decision.superseded', object_id: 'dec_1' },
    { kind: 'condition', condition: 'work_item.done', object_id: 'wrk_1', every_minutes: 30 },
    { kind: 'webhook' },
  ];
  for (const trigger of others) {
    const draft = { title: '新名稱', instructions: '整理進度', pick: { ...firstPick(at), repeat: 'hourly' } };
    expect(schedulePatch(schedule(trigger), draft)).toEqual({ title: '新名稱' });
  }
});

test('the edit form of a webhook schedule says when it runs and offers no time', () => {
  const stored = { id: 'sch_1', ...schedule({ kind: 'webhook' }) } as Schedule;
  const html = renderToStaticMarkup(<ScheduleEditForm schedule={stored} when="收到 Webhook 時" busy={false} onSave={nothing} onCancel={nothing} />);
  expect(html).toContain('什麼時候執行：收到 Webhook 時。這裡不能改，存檔後照原本的。');
  expect(html).not.toContain('重複');
});
