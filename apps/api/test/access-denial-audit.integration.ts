import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AuditInput } from '../src/audit-port.ts';
import { accessDenialAudit } from '../src/access-denial-audit.ts';
import { ApiError } from '../src/http.ts';

const session = { tenantId: 'tnt_example', userId: 'usr_example' };
const file = { kind: 'dm_file', id: 'att_example', conversationId: 'dm_example' } as const;
const missing = new ApiError('NOT_FOUND');
const read = () => Promise.reject(missing);

void test('concurrent denials use the same 404, record once and retry after ten minutes', async () => {
  let time = 0;
  const entries: AuditInput[] = [];
  const wrapped = accessDenialAudit((_, entry) => { entries.push(entry); return Promise.resolve(); }, () => time);
  const attempts = await Promise.allSettled(Array.from({ length: 5 }, () => wrapped(session, file, read)));
  assert.deepEqual(attempts, Array.from({ length: 5 }, () => ({ status: 'rejected', reason: missing })));
  assert.deepEqual(entries, [{
    tenantId: session.tenantId, actorId: session.userId, action: 'access.denied', objectId: file.id,
    metadata: { kind: 'dm_file', result: 'not_accessible', conversation_id: file.conversationId },
  }]);
  time = 599_999;
  await assert.rejects(wrapped(session, file, read), (error) => error === missing);
  assert.equal(entries.length, 1);
  time += 1;
  await assert.rejects(wrapped(session, file, read), (error) => error === missing);
  assert.equal(entries.length, 2);
});

void test('a failed audit write preserves the 404 and a later denial retries the write', async (t) => {
  const write = t.mock.fn(() => Promise.resolve());
  write.mock.mockImplementationOnce(() => Promise.reject(new Error('audit unavailable')));
  const warn = t.mock.fn();
  const wrapped = accessDenialAudit(write, Date.now, warn);
  await assert.rejects(wrapped(session, file, read), (error) => error === missing);
  await assert.rejects(wrapped(session, file, read), (error) => error === missing);
  const unavailable = new ApiError('UNAVAILABLE');
  await assert.rejects(wrapped(session, file, () => Promise.reject(unavailable)), (error) => error === unavailable);
  assert.equal(write.mock.callCount(), 2);
  assert.equal(warn.mock.callCount(), 1);
});
