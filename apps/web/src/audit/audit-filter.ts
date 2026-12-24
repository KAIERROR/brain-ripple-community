// What the audit page looks for, and the words of it.
import type { AuditSearch } from './audit-api.ts';
import { auditEventGroups } from './audit-words.ts';

export interface AuditFilter {
  /** The id of one group of `auditEventGroups`. */
  events?: string;
  /** Only what was stopped. */
  blocked?: true;
  /** Who did it. */
  person?: string;
  tool?: string;
  /** This moment included. */
  from?: string;
  /** This moment not included. */
  to?: string;
}

export type AuditView = 'all' | 'computer' | 'blocked';
export const auditViews: readonly { id: AuditView; label: string }[] = [
  { id: 'all', label: '全部' }, { id: 'computer', label: '電腦操作' }, { id: 'blocked', label: '被擋下' },
];

export function without(filter: AuditFilter, ...names: (keyof AuditFilter)[]): AuditFilter {
  return Object.fromEntries(Object.entries(filter).filter(([name]) => !names.some(one => one === name)));
}

/** The view whose button shows as pressed. None: the events and the outcome together are no view. */
export function viewOf(filter: AuditFilter): AuditView | undefined {
  if (filter.blocked) return filter.events === undefined ? 'blocked' : undefined;
  if (filter.events === undefined) return 'all';
  return filter.events === 'computer' ? 'computer' : undefined;
}

/** A view sets the events and the outcome; who, which tool and when stay. */
export function withView(filter: AuditFilter, view: AuditView): AuditFilter {
  const rest = without(filter, 'events', 'blocked');
  if (view === 'computer') return { ...rest, events: 'computer' };
  return view === 'blocked' ? { ...rest, blocked: true } : rest;
}

export const eventsLabel = (id: string): string => auditEventGroups.find(group => group.id === id)?.label ?? '其他事件';

export function searchOf(filter: AuditFilter): AuditSearch {
  const group = auditEventGroups.find(one => one.id === filter.events);
  return {
    ...(group && { action: Object.keys(group.words) }),
    ...(filter.blocked && { result: 'blocked' as const }),
    ...(filter.person !== undefined && { actor_id: filter.person }),
    ...(filter.tool !== undefined && { tool: filter.tool }),
    ...(filter.from !== undefined && { from: filter.from }),
    ...(filter.to !== undefined && { to: filter.to }),
  };
}

const shortTime = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short' });
export const timeWords = (iso: string): string => shortTime.format(new Date(iso));

export function rangeLabel({ from, to }: AuditFilter): string | undefined {
  if (from !== undefined && to !== undefined) return `從 ${timeWords(from)}，早於 ${timeWords(to)}`;
  if (from !== undefined) return `從 ${timeWords(from)} 起`;
  return to === undefined ? undefined : `早於 ${timeWords(to)}`;
}

const hour = 3_600_000;
export const auditRanges: readonly { label: string; ms: number }[] = [
  { label: '最近 24 小時', ms: 24 * hour }, { label: '最近 7 天', ms: 7 * 24 * hour }, { label: '最近 30 天', ms: 30 * 24 * hour },
];
export const since = (filter: AuditFilter, ms: number, now: number): AuditFilter =>
  ({ ...without(filter, 'to'), from: new Date(now - ms).toISOString() });

/** A moment as `<input type="datetime-local">` holds it: this computer's own time, without a zone. */
export function localTime(iso: string | undefined): string {
  if (iso === undefined) return '';
  const at = new Date(iso);
  return new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** The two fields of the time form read back. A string is what is wrong with them. */
export function readRange(from: string, to: string): Pick<AuditFilter, 'from' | 'to'> | string {
  const start = from === '' ? undefined : new Date(from);
  const end = to === '' ? undefined : new Date(to);
  if ([start, end].some(at => at !== undefined && Number.isNaN(at.getTime()))) return '時間看不懂，請重新選一次。';
  if (start && end && start >= end) return '「從」要早於「早於」的時間。';
  return { ...(start && { from: start.toISOString() }), ...(end && { to: end.toISOString() }) };
}
