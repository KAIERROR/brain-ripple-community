import { afterEach, expect, test, vi } from 'vitest';

import { httpMemberRequestsApi } from './member-requests-api.ts';

// FAKE: made-up people and answers.
const time = '2026-12-17T01:00:00.000Z';
const id = (letter: string) => 'mcr_' + letter.repeat(32);
const own = (letter: string) => ({ view: 'requester', id: id(letter), subject: { id: 'usr_carol', name: 'Carol' }, to_tier: 'inner',
  state: 'open', created_at: time, decided_at: null });

const answers = (...list: { status?: number; body?: unknown }[]) => {
  const asked: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
    asked.push({ method: init.method ?? 'GET', path, body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined });
    const { status = 200, body = {} } = list[asked.length - 1] ?? { status: 500 };
    return Promise.resolve(new Response(status === 204 ? null : JSON.stringify(body), { status }));
  }));
  return asked;
};
const refused = (message: string) => ({ error: { code: 'CONFLICT', message, retryable: false } });

afterEach(() => { vi.unstubAllGlobals(); });

test('the list is read to its last page; core asks for the open ones only, others for all of theirs', async () => {
  const asked = answers({ body: { items: [own('a')], next_before: id('a') } }, { body: { items: [own('b')], next_before: null } });
  expect((await httpMemberRequestsApi.list(false)).map(item => item.id)).toEqual([id('a'), id('b')]);
  expect(asked.map(item => item.path)).toEqual(['/api/member-requests', '/api/member-requests?before=' + id('a')]);
  const core = answers({ body: { items: [], next_before: null } });
  await httpMemberRequestsApi.list(true);
  expect(core.map(item => item.path)).toEqual(['/api/member-requests?state=open']);
});

test('a refused decision says what the server said, a request that is gone says so', async () => {
  answers({ status: 409, body: refused('這筆申請已經結案。') });
  await expect(httpMemberRequestsApi.decline(id('a'))).rejects.toMatchObject({ status: 409, message: '這筆申請已經結案。' });
  answers({ status: 403, body: refused('只有頻道擁有者可以把人加進這個頻道。') });
  await expect(httpMemberRequestsApi.preview(id('a'), 'chn_x')).rejects.toMatchObject({ message: '只有頻道擁有者可以把人加進這個頻道。' });
  answers({ status: 404 });
  await expect(httpMemberRequestsApi.detail(id('a'))).rejects.toMatchObject({ message: '看不到這筆申請了，可能已經刪除，或你的身分變了。' });
});

test('deciding later and taking a comment away go to the request they belong to', async () => {
  const asked = answers({ body: { snoozed_until: time } }, { status: 204 });
  await httpMemberRequestsApi.later(id('a'));
  await httpMemberRequestsApi.removeComment(id('a'), 'mcc_' + 'c'.repeat(32));
  expect(asked.map(({ method, path }) => method + ' ' + path)).toEqual([
    `POST /api/member-requests/${id('a')}/later`, `DELETE /api/member-requests/${id('a')}/comments/mcc_${'c'.repeat(32)}`,
  ]);
});
