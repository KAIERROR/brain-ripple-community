import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import type { Bridge } from './agents-api.ts';
import { NewPairingNoticeView, newPairingText, unseenPairings } from './new-pairing-notice.tsx';
import { PairingInBrowser, pairInBrowserText } from './agents-views.tsx';

const bridge = (id: string, more: Partial<Bridge> = {}): Bridge => ({ id, owner_id: 'usr_alice', device_name: `Mac ${id}`, accounts: [],
  online: false, last_seen_at: null, created_at: '2026-12-22T04:00:00.000Z', revoked_at: null, ...more });

test('only pairings not yet seen and not revoked are shown', () => {
  const list = [bridge('brg_new', { pairing_unseen: true }), bridge('brg_seen', { pairing_unseen: false }), bridge('brg_old'),
    bridge('brg_gone', { pairing_unseen: true, revoked_at: '2026-12-22T04:05:00.000Z' })];
  expect(unseenPairings(list).map(item => item.id)).toEqual(['brg_new']);
  expect(renderToStaticMarkup(<NewPairingNoticeView bridges={list.slice(1)} busy={false} error="" onSeen={vi.fn()} onRevoke={vi.fn()} />)).toBe('');
});

test('the notice names the device, says what it can do, and offers revoke next to 知道了', () => {
  const html = renderToStaticMarkup(<NewPairingNoticeView bridges={[bridge('brg_new', { pairing_unseen: true })]} busy={false} error=""
    onSeen={vi.fn()} onRevoke={vi.fn()} />);
  expect(html).toContain('role="alert"');
  expect(html).toContain('「Mac brg_new」');
  expect(newPairingText('X', 'now')).toContain('用你的身分執行');
  expect(html).toContain('撤銷這台電腦');
  expect(html).toContain('知道了，是我配對的');
});

test('the browser step links to the confirmation and keeps a cancel button', () => {
  const html = renderToStaticMarkup(<PairingInBrowser url="https://br.example.invalid/api/auth/pair/start?request=bpr_1&provider=google" onCancel={vi.fn()} />);
  expect(html).toContain(pairInBrowserText.slice(0, 10));
  expect(html).toContain('target="_blank"');
  expect(html).toContain('取消配對');
  expect(html).not.toContain('disabled');
});
