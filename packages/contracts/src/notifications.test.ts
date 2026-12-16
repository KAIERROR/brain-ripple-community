import { expect, test } from 'vitest';
import { notificationListQuery, notificationRules, storedNotificationKinds } from './notifications.ts';
import type { NotificationRule } from './notifications.ts';

const rules: [string, NotificationRule][] = Object.entries(notificationRules);

test('only done, needs_person and stuck_twice are sent at once; info only ever goes to the digest', () => {
  const routes = rules.flatMap(([kind, rule]) => [[kind, rule.category, rule.delivery],
    ...(rule.secondary ? [[kind + ' secondary', rule.secondary.category, rule.secondary.delivery]] : [])]);
  for (const [kind, category, delivery] of routes) {
    if (delivery === 'now') expect(['done', 'needs_person', 'stuck_twice'], kind).toContain(category);
    if (category === 'info') expect(delivery, kind).toBe('digest');
  }
  expect(rules.filter(([, rule]) => rule.secondary).every(([, rule]) => rule.secondary?.delivery === 'digest')).toBe(true);
});

test('cards and schedules are not stored as notifications', () => {
  for (const [kind, rule] of rules) {
    expect(storedNotificationKinds.includes(kind as never), kind).toBe(rule.delivery !== 'card' && rule.sentBy === undefined);
  }
});

test('the list query: own cursor format and a bounded page', () => {
  expect(notificationListQuery.parse({})).toEqual({ limit: 50 });
  expect(notificationListQuery.parse({ limit: '100', after: 'ntf_abc' })).toEqual({ limit: 100, after: 'ntf_abc' });
  for (const bad of [{ limit: '0' }, { limit: '101' }, { after: 'stm_abc' }, { after: 'ntf_' + 'a'.repeat(65) }, { other: '1' }]) {
    expect(notificationListQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  }
});
