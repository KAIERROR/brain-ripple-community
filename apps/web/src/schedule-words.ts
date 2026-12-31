// What starts a schedule and where it stands, in words: the same on the 排程 page and under 「固定工作」 on an Agent's page.
import type { Schedule } from '@brain-ripple/contracts/schedules';

export const weekdays = ['日', '一', '二', '三', '四', '五', '六', '日'];
const pad = (value: string) => value.padStart(2, '0');

/** A cron in plain words for the common shapes; anything else is shown as is. */
export function cronWords(cron: string): string {
  const [minute = '', hour = '', day = '', month = '', weekday = ''] = cron.trim().split(/\s+/);
  const plain = /^\d{1,2}$/;
  if (!plain.test(minute) || !plain.test(hour) || day !== '*' || month !== '*') return `自訂時間（${cron}）`;
  const time = `${pad(hour)}:${pad(minute)}`;
  if (weekday === '*') return `每天 ${time}`;
  if (weekday === '1-5') return `平日（週一到週五） ${time}`;
  if (/^[0-7]$/.test(weekday)) return `每週${weekdays[Number(weekday)] ?? ''} ${time}`;
  return `自訂時間（${cron}）`;
}

const eventWords = {
  'work_item.status_changed': '工作項狀態改變時', 'decision.superseded': '決策被取代時', 'task.succeeded': 'Agent 工作完成時',
} as const;
const conditionWords = { 'work_item.done': '指定的工作項完成時', 'work_items.all_done_in_space': '空間裡的工作項都完成時' } as const;

/** What has to happen before it runs; the time of a cron is said apart. */
export function startWords(trigger: Exclude<Schedule['trigger'], { kind: 'cron' }>): string {
  switch (trigger.kind) {
    case 'event': return eventWords[trigger.event];
    case 'condition': return conditionWords[trigger.condition];
    case 'webhook': return '收到 Webhook 時';
  }
}

const disabledWords: Record<NonNullable<Schedule['disabled_reason']>, string> = {
  by_person: '已關閉', completed: '已達完成條件，自動停用', owner_lost_access: '設定的人已經沒有權限，自動停用',
  emergency_stop: '按停止時暫停，要設定的人按恢復',
};
/** A schedule 「停止」 paused stays off until its owner turns it back on; the owner is told it is theirs to do. */
export function scheduleStateWords(schedule: Pick<Schedule, 'enabled' | 'disabled_reason' | 'completed_at'>, mine: boolean) {
  if (schedule.enabled) return '開啟中';
  if (schedule.completed_at) return disabledWords.completed;
  if (schedule.disabled_reason === 'emergency_stop' && mine) return '按停止時暫停，需要你按恢復';
  return disabledWords[schedule.disabled_reason ?? 'by_person'];
}
