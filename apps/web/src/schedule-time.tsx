// When a schedule runs: one reading of its cron (`cronShape` in the contracts) for the words on the
// 排程 page and an Agent's page, for the fields of the form, and for what an edit sends back.
import { useId, useState } from 'react';
import type { SubmitEvent } from 'react';
import { cronShape } from '@brain-ripple/contracts/schedules';

import type { Schedule, ScheduleUpdateInput } from './s5a-api.ts';

const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
const homeZone = 'Asia/Taipei';
const pad = (value: number) => String(value).padStart(2, '0');
const upTo = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);

/** A cron in plain words for the common shapes. Anything else is shown as is. The time zone is named only when it is not
 *  Taipei. */
export function cronWords(cron: string, timezone = homeZone): string {
  const zone = timezone === homeZone ? '' : `（${timezone} 時間）`;
  const shape = cronShape(cron);
  if (!shape) return `自訂時間（${cron}）` + zone;
  if (shape.kind === 'hourly') return `每小時的第 ${String(shape.minute)} 分` + zone;
  const time = `${pad(shape.hour)}:${pad(shape.minute)}` + zone;
  switch (shape.kind) {
    case 'daily': return `每天 ${time}`;
    case 'weekdays': return `平日（週一到週五） ${time}`;
    case 'weekly': return `每週${weekdays[shape.weekday] ?? ''} ${time}`;
    case 'monthly': return `每月 ${String(shape.day)} 日 ${time}` + (shape.day > 28 ? '，沒有這天的月份不會跑' : '');
  }
}

/** What the form shows. `repeat` is `hourly`, `daily`, `weekdays`, `monthly`, a weekday from 0 (Sunday) to 6, or `custom`
 *  for a stored cron the form cannot show. The other fields keep their value while `repeat` does not use them. */
export interface TimePick { repeat: string; time: string; minute: number; day: number }

/** A new schedule starts on Mondays at nine. The minute of an hourly one starts at the present minute, so that not every
 *  hourly schedule runs on the hour. */
export const firstPick = (now = new Date()): TimePick => ({ repeat: '1', time: '09:00', minute: now.getMinutes(), day: 1 });

export function pickOf(cron: string, now = new Date()): TimePick {
  const first = firstPick(now);
  const shape = cronShape(cron);
  if (!shape) return { ...first, repeat: 'custom' };
  if (shape.kind === 'hourly') return { ...first, repeat: 'hourly', minute: shape.minute };
  const time = `${pad(shape.hour)}:${pad(shape.minute)}`;
  if (shape.kind === 'monthly') return { ...first, repeat: 'monthly', time, day: shape.day };
  return { ...first, repeat: shape.kind === 'weekly' ? String(shape.weekday) : shape.kind, time };
}

/** The two form values that `cronFor` reads. */
export const pickFields = (pick: TimePick) => ({
  repeat: pick.repeat === 'monthly' ? 'monthly-' + String(pick.day) : pick.repeat,
  time: pick.repeat === 'hourly' ? '00:' + pad(pick.minute) : pick.time,
});

/** The time picker as a five-field cron. `repeat` is a weekday field, or `daily`, `weekdays`, `hourly` (only the minute of
 *  `time` counts) or `monthly-<day>`. */
export function cronFor(repeat: string, time: string) {
  const [hour = '9', minute = '0'] = time.split(':');
  if (repeat === 'hourly') return `${String(Number(minute))} * * * *`;
  const at = `${String(Number(minute))} ${String(Number(hour))}`;
  if (repeat.startsWith('monthly-')) return `${at} ${repeat.slice('monthly-'.length)} * *`;
  const weekday = repeat === 'daily' ? '*' : repeat === 'weekdays' ? '1-5' : repeat;
  return `${at} * * ${weekday}`;
}
const cronOf = (pick: TimePick) => { const { repeat, time } = pickFields(pick); return cronFor(repeat, time); };

export interface ScheduleDraft { title: string; instructions: string; pick: TimePick }

/** Only what the person changed. A time that was not changed is not sent, so the server keeps the stored rule as it is. A
 *  changed one keeps its time zone. An event, condition or webhook trigger is never sent. */
export function schedulePatch(schedule: Pick<Schedule, 'title' | 'instructions' | 'trigger'>, draft: ScheduleDraft): ScheduleUpdateInput {
  const title = draft.title.trim();
  const instructions = draft.instructions.trim();
  const { trigger } = schedule;
  const moved = trigger.kind === 'cron' && draft.pick.repeat !== 'custom' && cronOf(draft.pick) !== cronOf(pickOf(trigger.cron))
    ? { ...trigger, cron: cronOf(draft.pick) } : undefined;
  return {
    ...title !== schedule.title && { title }, ...instructions !== schedule.instructions && { instructions },
    ...moved && { trigger: moved },
  };
}

export function ScheduleTimeFields({ pick, onPick, stored, timezone = homeZone }: {
  pick: TimePick; onPick: (next: TimePick) => void; timezone?: string | undefined;
  /** The cron being edited, if any. Its day after the 28th, or a time the form cannot show, stays a choice. */
  stored?: string | undefined;
}) {
  const noteId = useId();
  const set = (part: Partial<TimePick>) => { onPick({ ...pick, ...part }); };
  const kept = stored === undefined ? undefined : pickOf(stored);
  const days = upTo(1, 28);
  if (kept && kept.day > 28) days.push(kept.day);
  const note = pick.repeat === 'hourly'
    ? '每小時會一直用你的 AI 額度。上一次的工作還沒結束時，這一次會併進去，不會另外開新的。'
    : pick.repeat !== 'monthly' ? '' : pick.day > 28 ? `沒有 ${String(pick.day)} 日的月份不會跑。` : '可以選 1 到 28 日，每個月都有這一天。';
  return (
    <>
      <div className="form-grid">
        <label>重複
          <select value={pick.repeat} aria-describedby={note ? noteId : undefined}
            onChange={event => { set({ repeat: event.currentTarget.value }); }}>
            {stored !== undefined && kept?.repeat === 'custom' && <option value="custom">{cronWords(stored)}</option>}
            <option value="hourly">每小時</option>
            <option value="daily">每天</option>
            <option value="weekdays">平日（週一到週五）</option>
            {[1, 2, 3, 4, 5, 6, 0].map(day => <option key={day} value={String(day)}>每週{weekdays[day]}</option>)}
            <option value="monthly">每月</option>
          </select>
        </label>
        {pick.repeat === 'hourly' && (
          <label>第幾分
            <select value={pick.minute} onChange={event => { set({ minute: Number(event.currentTarget.value) }); }}>
              {upTo(0, 59).map(minute => <option key={minute} value={minute}>{minute} 分</option>)}
            </select>
          </label>
        )}
        {pick.repeat === 'monthly' && (
          <label>哪一天
            <select value={pick.day} onChange={event => { set({ day: Number(event.currentTarget.value) }); }}>
              {days.map(day => <option key={day} value={day}>{day} 日</option>)}
            </select>
          </label>
        )}
        {pick.repeat !== 'hourly' && pick.repeat !== 'custom' && (
          <label>時間（{timezone === homeZone ? '台北' : timezone}）
            <input type="time" value={pick.time} required onChange={event => { set({ time: event.currentTarget.value }); }} />
          </label>
        )}
      </div>
      {note && <p id={noteId} className="muted">{note}</p>}
    </>
  );
}

/** Change a schedule: its name, what to do and, for a fixed time, when. `when` says the trigger in words. Any other trigger
 *  is only shown. */
export function ScheduleEditForm({ schedule, when, busy, onSave, onCancel }: {
  schedule: Schedule; when: string; busy: boolean; onSave: (patch: ScheduleUpdateInput) => void; onCancel: () => void;
}) {
  const cron = schedule.trigger.kind === 'cron' ? schedule.trigger : undefined;
  const [draft, setDraft] = useState<ScheduleDraft>(() => ({
    title: schedule.title, instructions: schedule.instructions, pick: cron ? pickOf(cron.cron) : firstPick(),
  }));
  const set = (part: Partial<ScheduleDraft>) => { setDraft(current => ({ ...current, ...part })); };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSave(schedulePatch(schedule, draft));
  };
  return (
    <form className="entry-form" aria-label={'編輯排程：' + schedule.title} onSubmit={submit}>
      <label>名稱<input value={draft.title} required maxLength={200} onChange={event => { set({ title: event.currentTarget.value }); }} /></label>
      <label>要做的事<textarea value={draft.instructions} required maxLength={8000}
        onChange={event => { set({ instructions: event.currentTarget.value }); }} /></label>
      {cron
        ? <ScheduleTimeFields pick={draft.pick} onPick={pick => { set({ pick }); }} stored={cron.cron} timezone={cron.timezone} />
        : <p className="muted">什麼時候執行：{when}。這裡不能改，存檔後照原本的。</p>}
      <p className="muted">交給哪個 Agent、動作上限和什麼時候停都不會變。</p>
      <div className="form-actions">
        <button className="primary" type="submit" disabled={busy}>儲存</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}
