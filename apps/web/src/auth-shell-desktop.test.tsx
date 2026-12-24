import { afterEach, expect, test, vi } from 'vitest';

const invoke = vi.fn();
let inApp = true;
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) as unknown, isTauri: () => inApp }));

const { DESKTOP_PROTOCOL, resetDesktopReady } = await import('./desktop-ipc.tsx');
const { expire, signedOut, signOutFailed } = await import('./auth-shell.tsx');

afterEach(() => { invoke.mockReset(); inApp = true; resetDesktopReady(); });

const answer = (version: unknown) => {
  invoke.mockImplementation((command: string) =>
    command === 'desktop_protocol' ? (version instanceof Error ? Promise.reject(version) : Promise.resolve(version))
      : Promise.resolve('ok'));
};

// the Agent's browser belongs to the person who signed in.
test.each(['a 401', 'a sign-out', 'a sign-out that failed'])('%s tells the app that the person signed out', async (how) => {
  answer(DESKTOP_PROTOCOL);
  const drafts = { clear: vi.fn() };
  if (how === 'a 401') expire(drafts);
  else if (how === 'a sign-out') signedOut(drafts);
  else expect(signOutFailed(new Error('offline'), drafts)).toBe('still-signed-in');
  await vi.waitFor(() => { expect(invoke.mock.calls).toEqual([['desktop_protocol', { page: DESKTOP_PROTOCOL }], ['desktop_signed_out', undefined]]); });
});

test('signing out works the same when the app is older, fails, or there is no app', async () => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    for (const how of ['older', 'fails', 'web']) {
      invoke.mockReset();
      resetDesktopReady();
      inApp = how !== 'web';
      invoke.mockImplementation((command: string) => command === 'desktop_protocol'
        ? Promise.resolve(how === 'older' ? DESKTOP_PROTOCOL - 1 : DESKTOP_PROTOCOL) : Promise.reject(new Error('failed')));
      expect(signedOut({ clear: vi.fn() })).toEqual({ user: undefined, error: '' });
      await new Promise(resolve => { setTimeout(resolve, 5); });
      expect(invoke.mock.calls.map(([command]) => command as string).filter(command => command !== 'desktop_protocol'))
        .toEqual(how === 'fails' ? ['desktop_signed_out'] : []);
    }
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});
