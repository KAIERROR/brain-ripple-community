import { expect, test } from 'vitest';

import { createMockAudit } from './mock-audit.ts';

interface ServerRules {
  auditShownRule(action: string): { object: string | null } | undefined;
  auditOutcome(action: string, metadata: Record<string, unknown>): string;
  auditParts(action: string, metadata: Record<string, unknown>): {
    agentId: string | null; conversationId: string | null; reason: string | null; details: (readonly [string, unknown])[];
  } | undefined;
}
// The server's own rules. A plain import would check that package with the stricter type settings of this one.
const [server] = Object.values(import.meta.glob<ServerRules>('../../../packages/audit/src/visibility.ts', { eager: true }));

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

test('each fake record has only what the server gives for its action, and the names are those of its page', async () => {
  const { items } = await api.list({ limit: 100 });
  for (const { action, object, agent_id, conversation_id, reason, details, result } of items) {
    const metadata = { ...details, agent_id, conversation_id, channel_id: conversation_id, reason };
    const parts = server?.auditParts(action, metadata);
    expect({ kind: object?.kind ?? null, agent_id, conversation_id, reason, details, result }, action).toEqual({
      kind: server?.auditShownRule(action)?.object, agent_id: parts?.agentId, conversation_id: parts?.conversationId,
      reason: parts?.reason, details: Object.fromEntries(parts?.details ?? []), result: server?.auditOutcome(action, metadata),
    });
  }
  const ofBob = await api.list({ actor_id: 'usr_mock_bob', result: 'blocked' });
  expect(ofBob.people.map(person => person.name)).toEqual(['Bob']);
  expect(ofBob.agents).toEqual([]);
});

test('each condition narrows the fake records as the server does', async () => {
  const blocked = await api.list({ result: 'blocked' });
  expect(blocked.items.length).toBeGreaterThan(0);
  expect(blocked.items.every(item => item.result === 'blocked')).toBe(true);
  expect(new Set((await api.list({ actor_id: 'usr_mock_dana' })).items.map(item => item.action))).toEqual(new Set(['agent.updated']));
  expect(new Set((await api.list({ action: ['auth.login_failed', 'access.denied'] })).items.map(item => item.action)))
    .toEqual(new Set(['auth.login_failed', 'access.denied']));
  const [newest, second] = (await api.list({})).items;
  expect((await api.list({ from: newest?.recorded_at ?? '' })).items).toHaveLength(1);
  expect((await api.list({ to: newest?.recorded_at ?? '' })).items[0]?.id).toBe(second?.id);
});
