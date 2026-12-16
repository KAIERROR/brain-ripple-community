import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { graphViewPage } from '@brain-ripple/contracts/work-graph';

import { graphUnfinishedStatuses, graphSearch } from './graph-api.ts';
import type { GraphQuery, GraphRow } from './graph-api.ts';
import { GraphPage } from './graph-view.tsx';
import { createMockGraph } from './mock-graph.ts';
import { sectionsOf } from './nav/nav-model.ts';
import { parseRoute, routeHash } from './route.ts';

const me = { id: 'usr_mock_bob', name: 'Bob' };
const names: Record<string, string> = { usr_mock_bob: 'Bob', usr_mock_alice: 'Alice' };
const memberName = (id: string) => names[id] ?? '成員';
const all: GraphQuery = { type: 'all', status: 'all', mine: false, limit: 100 };

async function everything(query: Omit<GraphQuery, 'limit' | 'after'>, limit = 7) {
  const api = createMockGraph(me);
  const rows: GraphRow[] = [];
  let page = await api({ ...query, limit });
  rows.push(...page.items);
  while (page.next_after) {
    page = await api({ ...query, limit, after: page.next_after });
    rows.push(...page.items);
  }
  return { rows, total: page.total };
}

test('rows the reader may not see are neither listed nor counted', async () => {
  const page = await createMockGraph(me)(all);
  const titles = page.items.map(row => row.title);
  expect(titles).not.toContain('人事調整草案');
  expect(titles).not.toContain('薪資級距調整');
  expect(titles).not.toContain('小安的助理整理私人行程');
  expect(page.total).toBe(page.items.length);
});

test('paging walks every visible row once, and the count matches the rows', async () => {
  for (const query of [
    { type: 'all', status: 'all', mine: false },
    { type: 'work_item', status: 'unfinished', mine: true },
    { type: 'decision', status: 'all', mine: false },
  ] as const) {
    const { rows, total } = await everything(query);
    expect(rows).toHaveLength(total);
    expect(new Set(rows.map(row => row.id)).size).toBe(total);
    const sorted = [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    expect(rows).toEqual(sorted);
  }
});

test('type, 未結束 and 只看我負責的 filters', async () => {
  const api = createMockGraph(me);
  const waits = await api({ type: 'wait', status: 'all', mine: false, limit: 100 });
  expect(waits.items.every(row => row.type === 'wait')).toBe(true);
  const open = await api({ type: 'all', status: 'unfinished', mine: false, limit: 100 });
  expect(open.items.every(row => graphUnfinishedStatuses[row.type].includes(row.status))).toBe(true);
  const mine = await api({ type: 'all', status: 'all', mine: true, limit: 100 });
  expect(mine.items.length).toBeGreaterThan(0);
  expect(mine.items.every(row => row.owner_id === me.id)).toBe(true);
  const failed = await api({ type: 'run_record', status: 'failed', mine: false, limit: 100 });
  expect(failed.items.map(row => row.title)).toEqual(['週報助理寄送週報草稿']);
});

test('工作圖檢視 is a work page with its own link', () => {
  expect(parseRoute('#/graph')).toEqual({ view: 'graph' });
  expect(routeHash({ view: 'graph' })).toBe('#/graph');
  expect(sectionsOf({ view: 'graph' })).toEqual(['work']);
});

test('without a server contract the page says so instead of listing anything', () => {
  const html = renderToStaticMarkup(<GraphPage api={undefined} onOpen={() => undefined} memberName={memberName} />);
  expect(html).toContain('這個檢視還沒接上伺服器');
  expect(html).not.toContain('<table');
});

test('the preview answers in the server\'s own shape, and the client asks with the server\'s own query', async () => {
  const page = await createMockGraph(me)({ ...all, limit: 50 });
  expect(graphViewPage.parse(page)).toEqual(page);
  expect(page.items.find(row => row.title === '等法務確認合約條款')).toMatchObject({ owner_id: null, owner_external: '外部法務' });
  expect(graphSearch({ type: 'decision', status: 'proposed', mine: true, limit: 20 }))
    .toBe('type=decision&status=proposed&mine=true&limit=20');
  expect(graphSearch({ type: 'all', status: 'unfinished', mine: false, limit: 20, after: 'MjAyNi0xMi0xMXx3aV94' }))
    .toBe('type=all&status=unfinished&mine=false&limit=20&after=MjAyNi0xMi0xMXx3aV94');
});
