import { graphUnfinishedStatuses } from './graph-api.ts';
import type { GraphApi, GraphRow, GraphType } from './graph-api.ts';

interface Seed { row: Omit<GraphRow, 'id' | 'updated_at'> & { id?: string }; visible: boolean }
const prefixes: Record<GraphType, string> = { work_item: 'wi', wait: 'wait', decision: 'dec', run_record: 'run' };

export function createMockGraph(me: { id: string }): GraphApi {
  // Someone else from the fake member list, so the names resolve like the real ones.
  const other = me.id === 'usr_mock_alice' ? 'usr_mock_carol' : 'usr_mock_alice';
  const seeds: Seed[] = [];
  const add = (type: GraphType, title: string, status: string, owner: string | null,
    extra: Partial<GraphRow> = {}, visible = true) => {
    seeds.push({ visible, row: {
      type, title, status, owner_id: owner, owner_external: null, created_by: me.id,
      data_level: type === 'work_item' ? 'internal' : null, detail: '示範內容：' + title + '。',
      parent_title: null, task_id: null, ...extra,
    } });
  };
  add('work_item', '整理使用者訪談', 'in_progress', me.id);
  add('work_item', '更新新版官網首頁文案', 'open', me.id);
  add('work_item', '核對 12 月報價單', 'in_review', other, { created_by: other });
  add('work_item', '準備季度回顧簡報', 'done', me.id);
  add('work_item', '整理競品比較表', 'waiting', me.id);
  add('work_item', '人事調整草案', 'open', other, { data_level: 'secret', created_by: other }, false);
  add('wait', '等法務確認合約條款', 'waiting', null,
    { owner_external: '外部法務', parent_title: '核對 12 月報價單', detail: '等外部法務回覆第 4 條。' });
  add('wait', '等小安補上訪談逐字稿', 'resolved', other, { parent_title: '整理使用者訪談' });
  add('decision', '個人 AI 帳號到機密為止', 'decided', me.id, { id: 'dec_mock_new', detail: '個人 AI 帳號可以讀到機密為止。' });
  add('decision', '先做部門與專案', 'proposed', other, { id: 'dec_mock_draft' });
  add('decision', '個人 AI 帳號只到內部', 'superseded', me.id, { id: 'dec_mock_old' });
  add('decision', '薪資級距調整', 'proposed', other, { created_by: other }, false);
  add('run_record', '研究助理整理訪談重點', 'succeeded', me.id, { parent_title: '整理使用者訪談', detail: '整理出 5 個主題。' });
  add('run_record', '週報助理寄送週報草稿', 'failed', me.id, { detail: '收件人清單讀不到，已停下。' });
  add('run_record', '小安的助理整理私人行程', 'succeeded', other, {}, false);
  for (let index = 1; index <= 24; index += 1) {
    add('work_item', `示範工作 ${String(index).padStart(2, '0')}`, index % 3 === 0 ? 'done' : 'open', index % 2 ? me.id : other);
  }
  const at = Date.now();
  const rows = seeds.map((seed, index) => ({
    visible: seed.visible,
    row: { ...seed.row, id: seed.row.id ?? `${prefixes[seed.row.type]}_demo_${String(index).padStart(3, '0')}`,
      updated_at: new Date(at - index * 3_600_000).toISOString() } satisfies GraphRow,
  }));

  return query => Promise.resolve().then(() => {
    const matching = rows.filter(({ visible, row }) => visible
      && (query.type === 'all' || row.type === query.type)
      && (!query.mine || row.owner_id === me.id)
      && (query.status === 'all' || (query.status === 'unfinished'
        ? graphUnfinishedStatuses[row.type].includes(row.status) : row.status === query.status)))
      .map(({ row }) => row)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
    const start = query.after ? matching.findIndex(row => row.id === query.after) + 1 : 0;
    const items = matching.slice(start, start + query.limit);
    const more = start + query.limit < matching.length;
    return { items, total: matching.length, next_after: more ? items.at(-1)?.id ?? null : null };
  });
}
