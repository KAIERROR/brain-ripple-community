import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { attachmentLimitMessages } from '@brain-ripple/contracts/attachments';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import { afterEach, expect, test, vi } from 'vitest';

import { httpAgentsApi } from './agents-api.ts';
import { httpDmApi } from './agent-thread/dm-api.ts';
import type { AgentsApi } from './agents-api.ts';
import { ApiFailure, apiFailure, getSession, onUnauthorized, request } from './api.ts';
import { httpChannelFiles } from './channel-files.ts';
import { httpDmChanges } from './dm-changes.ts';
import { httpS5aApi } from './s5a-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const answer = (status: number) => vi.fn(() => Promise.resolve(new Response(status === 204 ? null : '{}', { status })));

test('a 401 from any request calls the registered handler once, then rejects with the expired message', async () => {
  const handler = vi.fn();
  const off = onUnauthorized(handler);
  vi.stubGlobal('fetch', answer(401));
  const problem = await request('/api/decisions').catch((error: unknown) => error);
  expect(problem).toBeInstanceOf(ApiFailure);
  expect((problem as ApiFailure).status).toBe(401);
  expect(handler).toHaveBeenCalledOnce();
  off();
});

test('a 401 on a DM file upload (its own fetch, not request) reaches the handler too', async () => {
  const handler = vi.fn();
  const off = onUnauthorized(handler);
  vi.stubGlobal('fetch', answer(401));
  const upload = httpDmChanges.upload('00000000-0000-4000-8000-000000000001', new File(['x'], 'a.txt', { type: 'text/plain' }));
  await expect(upload).rejects.toBeInstanceOf(ApiFailure);
  expect(handler).toHaveBeenCalledOnce();
  off();
});

test('other failures and successes never call it; after unregistering a 401 does not either', async () => {
  const handler = vi.fn();
  const off = onUnauthorized(handler);
  for (const status of [400, 403, 404, 409, 500, 503]) {
    vi.stubGlobal('fetch', answer(status));
    await expect(request('/api/work-items')).rejects.toBeInstanceOf(ApiFailure);
  }
  vi.stubGlobal('fetch', answer(200));
  await request('/api/work-items');
  expect(handler).not.toHaveBeenCalled();
  off();
  apiFailure(401);
  expect(handler).not.toHaveBeenCalled();
});

test('unregistering an older handler leaves the newer one in place', () => {
  const first = vi.fn();
  const second = vi.fn();
  const offFirst = onUnauthorized(first);
  const offSecond = onUnauthorized(second);
  offFirst();
  apiFailure(401);
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledOnce();
  offSecond();
});

test('the web reads a session with any well-formed company id', async () => {
  const user = { id: 'usr_alice', name: 'Alice' };
  for (const id of ['tnt_belltech', 'tnt_Another-co_2']) {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ user, session: { activeOrganizationId: id } }))));
    expect(await getSession()).toEqual({ signedIn: true, user, tenantId: id });
  }
});

test('pairing a Mac, or saving a skill, while Computer Use may run says why, not the general 400 text', async () => {
  const refuse = (message: string) => vi.fn(() => Promise.resolve(Response.json({ error: { code: 'BAD_REQUEST', message } }, { status: 400 })));
  vi.stubGlobal('fetch', refuse(computerUseRunningText));
  await expect(httpAgentsApi.pairBridge('MacBook')).rejects.toThrow(computerUseRunningText);
  await expect(httpS5aApi.createSkill('---\nname: a\n---\nb')).rejects.toThrow(computerUseRunningText);
  // A screen with its own 400 text still shows the server's reason.
  await expect(request('/api/members/x', {}, 'PATCH', { 400: '請檢查' })).rejects.toThrow(computerUseRunningText);
  vi.stubGlobal('fetch', refuse('anything else'));
  await expect(request('/api/members/x', {}, 'PATCH', { 400: '請檢查' })).rejects.toThrow('請檢查');
});

test('text refused for a key in it says so, not the general 400 text', async () => {
  for (const message of Object.values(keyRefusalMessages)) {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ error: { code: 'KEY_IN_TEXT', message, retryable: false } }, { status: 400 }))));
    await expect(request('/api/staff/requests', { body: '整理' })).rejects.toThrow(message);
    // A screen with its own 400 text too.
    await expect(request('/api/messages/x', { body: '整理' }, 'PATCH', { 400: '請檢查' })).rejects.toThrow(message);
  }
});

test('an upload over a limit says which limit, for each kind of file', async () => {
  const file = new File(['x'], 'a.txt', { type: 'text/plain' });
  const agentDm = httpDmApi({} as AgentsApi, () => () => undefined);
  const uploads = [() => httpDmChanges.upload('dm_1', file), () => httpChannelFiles.upload('chn_1', file),
    () => agentDm.upload('agt_1', file, 'internal')];
  for (const upload of uploads) {
    for (const code of ['UPLOAD_LIMIT_MEMBER', 'UPLOAD_LIMIT_WORKSPACE'] as const) {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(
        { error: { code, message: 'not shown as received', retryable: false } }, { status: 422 }))));
      const problem = await upload().catch((error: unknown) => error);
      expect(problem).toBeInstanceOf(ApiFailure);
      expect((problem as ApiFailure).message).toBe(attachmentLimitMessages[code]);
      expect((problem as ApiFailure).status).toBe(422);
    }
  }
});
