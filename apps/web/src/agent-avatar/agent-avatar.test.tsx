import { readFileSync } from 'node:fs';

import { agentAvatar } from '@brain-ripple/contracts/agents';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { AgentAvatar, avatarClassName } from './agent-avatar.tsx';
import { agentAvatars, avatarFor, blinkSeconds, defaultAvatarFor, sharedAvatars } from './codes.ts';
import { reducedMotionNow } from './reduced-motion.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const shown = (markup: string) => /data-avatar="(av\d\d)"/.exec(markup)?.[1];

test('a null avatar always uses the same default for that Agent; a picked one is shown as picked', () => {
  const first = defaultAvatarFor('agt_one');
  expect(agentAvatars).toContain(first);
  expect(defaultAvatarFor('agt_one')).toBe(first);
  expect(shown(renderToStaticMarkup(<AgentAvatar agent={{ id: 'agt_one', avatar: null }} />))).toBe(first);
  expect(shown(renderToStaticMarkup(<AgentAvatar agent={{ id: 'agt_one' }} />))).toBe(first);
  expect(shown(renderToStaticMarkup(<AgentAvatar agent={{ id: 'agt_one', avatar: 'av07' }} />))).toBe('av07');
  // A code that has no picture (the list changed) falls back to the default.
  expect(avatarFor({ id: 'agt_one', avatar: 'av99' })).toBe(first);
  // Different Agents spread over the list.
  expect(new Set(Array.from({ length: 50 }, (_, index) => defaultAvatarFor('agt_' + String(index)))).size).toBeGreaterThan(5);
});

test('the default picture: staff av01, every other Agent by its id in av02 to av12', () => {
  const shownFor = (agent: { id: string; kind?: 'staff' | 'personal' | 'team' }) =>
    shown(renderToStaticMarkup(<AgentAvatar agent={agent} />));
  for (const id of ['agt_one', 'agt_two', '']) {
    expect(shownFor({ id, kind: 'staff' }), id).toBe('av01');
    expect(shownFor({ id, kind: 'personal' }), id).toBe(defaultAvatarFor(id));
    expect(avatarFor({ id, kind: 'team' }), id).toBe(defaultAvatarFor(id));
    expect(shownFor({ id }), id).toBe(defaultAvatarFor(id));
    expect(sharedAvatars).toContain(shownFor({ id, kind: 'personal' }));
  }
  // One person's own Agents do not all look the same.
  expect(new Set(['agt_a', 'agt_b', 'agt_c', 'agt_d'].map(id => shownFor({ id, kind: 'personal' }))).size).toBeGreaterThan(1);
  // A picked look still wins over the kind; one that is not in the list falls back to the kind's default.
  expect(shownFor({ id: 'agt_one', kind: 'staff', avatar: 'av05' } as never)).toBe('av05');
  expect(avatarFor({ id: 'agt_one', kind: 'personal', avatar: 'av13' })).toBe(defaultAvatarFor('agt_one'));
  expect(avatarFor({ id: 'agt_one', kind: 'staff', avatar: 'av99' })).toBe('av01');
});

test('an Agent made from a role template shows that role\'s picture by default', () => {
  const pm = 'agency-product-sprint-prioritizer';
  for (const id of ['agt_one', 'agt_two', '']) {
    expect(shown(renderToStaticMarkup(<AgentAvatar agent={{ id, kind: 'team', template_id: pm }} />)), id).toBe('av05');
    expect(avatarFor({ id, kind: 'personal', template_id: pm }), id).toBe('av05');
    expect(avatarFor({ id, kind: 'team', template_id: null }), id).toBe(defaultAvatarFor(id));
  }
  expect(avatarFor({ id: 'agt_one', kind: 'team', template_id: 'agency-engineering-code-reviewer' })).toBe('av04');
  expect(avatarFor({ id: 'agt_one', kind: 'team', template_id: 'agency-marketing-content-creator' })).toBe('av08');
  expect(avatarFor({ id: 'agt_one', kind: 'team', template_id: pm, avatar: 'av07' })).toBe('av07');
  expect(avatarFor({ id: 'agt_one', kind: 'staff', template_id: pm })).toBe('av01');
});

test('every look in the list, av09 to av12 too, is read from the server and shown as picked', () => {
  for (const code of ['av01', 'av08', 'av09', 'av10', 'av11', 'av12']) {
    const avatar = agentAvatar.nullable().catch(null).parse(code);
    const markup = renderToStaticMarkup(<AgentAvatar agent={{ id: 'agt_one', kind: 'staff', avatar }} />);
    expect(shown(markup), code).toBe(code);
    expect(markup, code).toMatch(new RegExp('<img src="[^"]*' + code + '[^"]*\\.webp"'));
  }
});

test('a code this page does not know (a newer list on the server) shows the default picture', () => {
  const fallback = defaultAvatarFor('agt_one');
  for (const unknown of ['av00', 'av13', 'av99', 'constructor', 'toString', '']) {
    const markup = renderToStaticMarkup(<AgentAvatar agent={{ id: 'agt_one', avatar: unknown }} />);
    expect(shown(markup), unknown).toBe(fallback);
    expect(markup, unknown).toMatch(new RegExp('<img src="[^"]*' + fallback));
  }
});

test('the picture is an image file, decorative, not draggable', () => {
  const markup = renderToStaticMarkup(<AgentAvatar agent={{ id: 'agt_one', avatar: 'av03' }} />);
  expect(markup).toMatch(/<span class="agent-avatar av-sm" data-avatar="av03" aria-hidden="true"><img src="[^"]*av03[^"]*\.webp" alt="" draggable="false"\/><\/span>$/);
});

test('only animated places move; busy adds the ripple; the hop comes every 3 to 7 seconds per Agent', () => {
  const busy = { id: 'agt_one', status: 'busy' };
  expect(avatarClassName(busy, 'sm', false, false)).toBe('agent-avatar av-sm');
  expect(avatarClassName({ id: 'agt_one', status: 'idle' }, 'lg', true, false))
    .toBe('agent-avatar av-lg av-moving av-blink-' + String(blinkSeconds('agt_one')));
  expect(avatarClassName(busy, 'lg', true, false).split(' ')).toContain('av-busy');
  for (let index = 0; index < 50; index += 1) expect([3, 4, 5, 6, 7]).toContain(blinkSeconds('agt_' + String(index)));
});

test('with「減少動態效果」nothing moves, even where animated and busy', () => {
  expect(avatarClassName({ id: 'agt_one', status: 'busy' }, 'xl', true, true)).toBe('agent-avatar av-xl');
});

test('the style sheet moves avatars only where the system does not ask for reduced motion', () => {
  const css = readFileSync(new URL('./agent-avatar.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const [before = '', inside = ''] = css.split('@media (prefers-reduced-motion: no-preference) {');
  const [moving = '', ...after] = inside.split('\n}\n');
  expect(moving.match(/animation:/g)).toHaveLength(2);
  expect(before + after.join('\n')).not.toMatch(/animation|transition/);
});

test('the system setting is read from the browser; without it (server render) nothing moves', () => {
  const setting = (reduce: boolean) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query === '(prefers-reduced-motion: reduce)' }));
  };
  setting(true);
  expect(reducedMotionNow()).toBe(true);
  setting(false);
  expect(reducedMotionNow()).toBe(false);
  vi.unstubAllGlobals();
  expect(renderToStaticMarkup(<AgentAvatar agent={{ id: 'agt_one', status: 'busy' }} animated />)).toContain('class="agent-avatar av-sm"');
});
