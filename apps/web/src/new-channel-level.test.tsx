import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { creatableLevels, NewChannel, pickLevel } from './chat-views.tsx';
import { createMockChat } from './mock-chat.ts';

test('levels offered follow the tier: core to 極機密, inner to 機密, outer 內部, guest 公開; unknown tier 內部 and below', () => {
  expect(creatableLevels('core')).toEqual(['public', 'internal', 'confidential', 'secret']);
  expect(creatableLevels('inner')).toEqual(['public', 'internal', 'confidential']);
  expect(creatableLevels('outer')).toEqual(['public', 'internal']);
  expect(creatableLevels('guest')).toEqual(['public']);
  expect(creatableLevels(undefined)).toEqual(['public', 'internal']);
});

test('the dialog has a 資料等級 menu with 內部 selected and no level above the creator', () => {
  const props = { api: createMockChat({ id: 'usr_me', name: '我' }), chat: {} as never, onNavigate: () => undefined };
  const inner = renderToStaticMarkup(<NewChannel {...props} tier="inner" />);
  expect(inner).toContain('資料等級');
  expect(inner).toContain('>機密</option>');
  expect(inner).not.toContain('極機密');
  expect(inner).toMatch(/<select[^>]*name="data_level"/);
  const core = renderToStaticMarkup(<NewChannel {...props} tier="core" />);
  expect(core).toContain('>極機密</option>');
});

test('the submitted level is the chosen one when allowed, else 內部 (a tampered form cannot ask for more)', () => {
  expect(pickLevel('confidential', creatableLevels('inner'))).toBe('confidential');
  expect(pickLevel('public', creatableLevels('guest'))).toBe('public');
  expect(pickLevel('secret', creatableLevels('inner'))).toBe('internal');
  expect(pickLevel('', creatableLevels('core'))).toBe('internal');
  // A guest can only create 公開: the fallback is never a level the guest cannot read.
  expect(pickLevel('', creatableLevels('guest'))).toBe('public');
  expect(pickLevel('internal', creatableLevels('guest'))).toBe('public');
});

test('a creator with one level gets a sentence and a hidden field, not a one-option menu', () => {
  const props = { api: createMockChat({ id: 'usr_me', name: '我' }), chat: {} as never, onNavigate: () => undefined };
  const guest = renderToStaticMarkup(<NewChannel {...props} tier="guest" />);
  expect(guest).toContain('你目前只能建立「公開」頻道');
  expect(guest).toMatch(/<input[^>]*type="hidden"[^>]*name="data_level"[^>]*value="public"/);
  expect(guest).not.toContain('<select');
  expect(guest).toContain('建立後不能改');
});
