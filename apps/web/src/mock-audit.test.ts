import { expect, test } from 'vitest';

import { createMockAudit } from './mock-audit.ts';

const api = createMockAudit({ id: 'usr_mock_alice', name: 'Alice' });

test('the fake records come newest first, 50 at a time, each once', async () => {
  const seen: string[] = [];
  let cursor: string | undefined;
  const sizes: number[] = [];
  do {
    const page = await api.list(cursor === undefined ? {} : { cursor });
    sizes.push(page.items.length);
    seen.push(...page.items.map(item => item.recorded_at));
    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);
  expect(sizes).toEqual([50, 50, 30]);
  expect(new Set(seen).size).toBe(130);
  expect([...seen].sort().reverse()).toEqual(seen);
});

test('each condition narrows the fake records as the server does', async () => {
  const blocked = await api.list({ result: 'blocked' });
  expect(blocked.items.length).toBeGreaterThan(0);
  expect(blocked.items.every(item => item.result === 'blocked')).toBe(true);
  expect(new Set((await api.list({ actor_id: 'usr_mock_dana' })).items.map(item => item.action))).toEqual(new Set(['agent.updated']));
  expect(new Set((await api.list({ action: ['auth.login_failed', 'access.denied'] })).items.map(item => item.action)))
    .toEqual(new Set(['auth.login_failed', 'access.denied']));
  expect(new Set((await api.list({ tool: 'files.delete' })).items.map(item => item.tool))).toEqual(new Set(['files.delete']));
  const [newest, second] = (await api.list({})).items;
  expect((await api.list({ from: newest?.recorded_at ?? '' })).items).toHaveLength(1);
  expect((await api.list({ to: newest?.recorded_at ?? '' })).items[0]?.id).toBe(second?.id);
});
