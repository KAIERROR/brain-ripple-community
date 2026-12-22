import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';

import { GraphDrawer } from './graph-view.tsx';
import { WorkCard } from './home-board.tsx';
import { LinedText } from './lined-text.tsx';

describe('text that keeps its lines', () => {
  test('every line is a block of its own, the empty one too', () => {
    expect(renderToStaticMarkup(<LinedText text={'一\n\n  二 <b>'} />))
      .toBe('<span class="lined-text"><span>一\n</span><span>\n</span><span>  二 &lt;b&gt;</span></span>');
    expect(renderToStaticMarkup(<LinedText text="只有一行" />)).toBe('<span class="lined-text"><span>只有一行</span></span>');
  });

  test('the card of a work item shows its text line by line', () => {
    const time = '2026-12-21T00:00:00.000Z';
    const html = renderToStaticMarkup(<WorkCard busy={false} onChange={vi.fn()} item={{
      id: 'wi_1', tenant_id: 'ten_a', created_by: 'usr_a', title: '範例', description: '第一行\n第二行', status: 'open', owner_id: 'usr_a',
      space_id: null, goal_id: null, due_at: null, claimed_by_user_id: null, claimed_agent_id: null, claimed_at: null, claim_source: null,
      created_at: time, updated_at: time,
    }} />);
    expect(html).toContain('<span class="lined-text"><span>第一行\n</span><span>第二行</span></span>');
  });

  test('the drawer of the work graph shows its content line by line', () => {
    const html = renderToStaticMarkup(<GraphDrawer memberName={id => id} onClose={vi.fn()} onOpen={vi.fn()} row={{
      type: 'decision', id: 'dec_1', title: '範例', status: 'proposed', owner_id: 'usr_a', owner_external: null, created_by: 'usr_a',
      data_level: null, updated_at: '2026-12-21T00:00:00.000Z', detail: '第一行\n第二行', parent_title: null, task_id: null,
    }} />);
    expect(html).toContain('<dd><span class="lined-text"><span>第一行\n</span><span>第二行</span></span></dd>');
  });
});
