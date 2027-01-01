import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';

/** Raise together with DESKTOP_PROTOCOL in apps/desktop/src-tauri/src/server.rs. */
export const DESKTOP_PROTOCOL = 14;

export type DesktopReady = 'web' | 'checking' | 'ready' | 'update_app' | 'update_server';

let checked: Promise<DesktopReady> | undefined;

/** 'web' outside the desktop app. Asked once per page load. */
export function desktopReady(): Promise<DesktopReady> {
  if (!isTauri()) return Promise.resolve('web');
  checked ??= invoke('desktop_protocol', { page: DESKTOP_PROTOCOL }).then(
    version => typeof version !== 'number' ? 'update_app'
      : version === DESKTOP_PROTOCOL ? 'ready'
      : version < DESKTOP_PROTOCOL ? 'update_app' : 'update_server',
    () => 'update_app' as const,
  );
  return checked;
}

/** Tests only: forget the answer. */
export function resetDesktopReady() { checked = undefined; }

export class DesktopMismatch extends Error {
  constructor(readonly ready: DesktopReady) { super(desktopMismatchText(ready)); }
}

export const desktopMismatchText = (ready: DesktopReady) =>
  ready === 'update_server'
    ? '這個桌面版比伺服器新，桌面功能先停用。請管理者更新伺服器。'
    : '桌面版需要更新才能使用這些功能。請下載最新的 Brain Ripple 桌面版。';

/** Every call to the desktop app goes through here: nothing is sent unless the versions match. */
export async function desktopInvoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> {
  const ready = await desktopReady();
  if (ready !== 'ready') throw new DesktopMismatch(ready);
  return invoke<T>(command, args);
}

/** the person signed out (or tried to), or the session ended, so the app ends the Agent's browser. Nothing to wait for. */
export function desktopSignedOut() { void desktopInvoke('desktop_signed_out').catch(() => undefined); }

/** Who is signed in, so the Agent's browser starts only for the person this Mac is paired for. Nothing to wait for. */
export function desktopSignedIn(who: { tenant_id: string; user_id: string }) {
  void desktopInvoke('desktop_signed_in', { ...who }).catch(() => undefined);
}

export function useDesktopReady(): DesktopReady {
  const [ready, setReady] = useState<DesktopReady>(() => isTauri() ? 'checking' : 'web');
  useEffect(() => {
    let active = true;
    void desktopReady().then(value => { if (active) setReady(value); });
    return () => { active = false; };
  }, []);
  return ready;
}

/** Shown where desktop features would be, when the versions differ. */
export function DesktopMismatchNotice({ ready }: { ready: DesktopReady }) {
  if (ready !== 'update_app' && ready !== 'update_server') return null;
  return <p className="notice" role="alert">{desktopMismatchText(ready)}</p>;
}

