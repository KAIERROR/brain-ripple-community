import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { searchLimits, searchQueryProblem } from '@brain-ripple/contracts/search';

import type { AgentEntry, AgentListProps } from './agent-list.tsx';
import type { AgentConversation } from './nav/agent-conversations-api.ts';
import type { AgentFolder, AgentFolders } from './nav/agent-folders-api.ts';
import {
  AgentList, CreateActions, RowActions, agentSubtitle, listTime, messagesFailure, messagesHint, placeAgents, readFolded, visibleAgents,
} from './agent-list.tsx';
import { ApiFailure } from './api.ts';
import { foldedKey } from './nav/nav-model.ts';

const templates = new Map([['agency-product-sprint-prioritizer', '產品經理'], ['agency-engineering-code-reviewer', '程式審查員']]);
const templateName = (id: string) => templates.get(id);
const local: AgentEntry = { id: 'agt_local', name: '本機助理', kind: 'personal', runtime: 'bridge', status: 'idle' };
const cloud: AgentEntry = { id: 'agt_cloud', name: 'Cloud 助理', kind: 'personal', runtime: 'cloud', status: 'busy' };
const pm: AgentEntry = { id: 'agt_pm', name: '規劃 Agent', kind: 'team', template_id: 'agency-product-sprint-prioritizer',
  my_use: 'ask', position: 'inner', status: 'idle' };
const reviewer: AgentEntry = { id: 'agt_rev', name: 'Review Agent', kind: 'team', template_id: 'agency-engineering-code-reviewer',
  my_use: 'assign', position: 'core', status: 'busy' };
const boss: AgentEntry = { id: 'agt_boss', name: '總務 Agent', kind: 'team', template_id: null, my_use: 'approve', status: 'idle' };

const store = (kept: string | null = null) => ({ getItem: vi.fn(() => kept), setItem: vi.fn() });
const render = (props: Partial<AgentListProps> = {}) => renderToStaticMarkup(
  <AgentList route={{ view: 'staff' }} staffAttention={0} myAgents={[local, cloud]} companyAgents={[pm, reviewer, boss]}
    templateName={templateName}
    canCreateTeam={false} store={store()} onOpen={vi.fn()} {...props} />);

test('the label after a name is its job (the template\'s name), for my own and for a company Agent; no job, no label', () => {
  expect(agentSubtitle(pm, templateName)).toBe('產品經理');
  expect(agentSubtitle({ ...local, template_id: 'agency-product-sprint-prioritizer' }, templateName)).toBe('產品經理');
  expect(agentSubtitle(local, templateName)).toBeUndefined();
  expect(agentSubtitle(cloud, templateName)).toBeUndefined();
  expect(agentSubtitle(boss, templateName)).toBeUndefined();
  // Templates not read (yet, or the read failed): no line rather than an id.
  expect(agentSubtitle(pm)).toBeUndefined();
  expect(agentSubtitle({ ...pm, template_id: 'agency-unknown' }, templateName)).toBeUndefined();
});

test('a job that only repeats the name is not shown, spaces around it aside; a different one is', () => {
  expect(agentSubtitle({ ...pm, name: '產品經理' }, templateName)).toBeUndefined();
  expect(agentSubtitle({ ...pm, name: ' 產品經理 ' }, templateName)).toBeUndefined();
  expect(agentSubtitle({ ...pm, name: '產品經理二號' }, templateName)).toBe('產品經理');
  expect(agentSubtitle(pm, () => ' ')).toBeUndefined();
  const html = render({ myAgents: [], companyAgents: [{ ...pm, name: '產品經理' }] });
  expect(html).toContain('>產品經理</span></span></span>');
  expect(html).not.toContain('title="產品經理">產品經理</small>');
});

test('search finds a name or a job, any case; the filter keeps busy, ask-only, or the ones I may hand work to', () => {
  const all = [local, cloud, pm, reviewer, boss];
  const view = (query: string, filter: 'all' | 'busy' | 'ask' | 'assign' = 'all', sort: 'given' | 'name' = 'given') =>
    visibleAgents(all, { query, filter, sort, templateName }).map(agent => agent.id);
  expect(view('')).toEqual(['agt_local', 'agt_cloud', 'agt_pm', 'agt_rev', 'agt_boss']);
  expect(view('  review ')).toEqual(['agt_rev']);
  expect(view('CLOUD')).toEqual(['agt_cloud']);
  expect(view('產品經理')).toEqual(['agt_pm']);
  expect(view('本機')).toEqual(['agt_local']);
  expect(view('沒有這個')).toEqual([]);
  expect(view('', 'busy')).toEqual(['agt_cloud', 'agt_rev']);
  expect(view('', 'ask')).toEqual(['agt_pm']);
  // 核准 allows 交辦 too.
  expect(view('', 'assign')).toEqual(['agt_rev', 'agt_boss']);
  expect(view('agent', 'assign')).toEqual(['agt_rev', 'agt_boss']);
  // 依名稱: Traditional Chinese order (by strokes: 本 規 總), then Latin.
  expect(view('', 'all', 'name')).toEqual(['agt_local', 'agt_pm', 'agt_boss', 'agt_cloud', 'agt_rev']);
  // The given list is not reordered in place.
  expect(all.map(agent => agent.id)).toEqual(['agt_local', 'agt_cloud', 'agt_pm', 'agt_rev', 'agt_boss']);
});

const folder = (id: string, name: string, agentIds: string[], system: AgentFolder['system'] = null, position = 0): AgentFolder =>
  ({ id, name, system, position, agent_ids: agentIds });
const items = [
  folder('afd_pin', '置頂', ['agt_rev'], 'pinned'),
  folder('afd_w', '寫作', ['agt_cloud', 'agt_hidden'], null, 1),
  folder('afd_e', '空的', [], null, 2),
  folder('afd_arc', '封存', [], 'archived', 3),
];
const folders = (status: AgentFolders['status'] = 'ready', list: AgentFolder[] = items): AgentFolders => ({
  status, items: list, retry: vi.fn(),
  create: vi.fn(), rename: vi.fn(), remove: vi.fn(), file: vi.fn(), unfile: vi.fn(),
});
const now = new Date(2026, 11, 13, 21, 0);
const talk = (agentId: string, unread: number, last?: [preview: string, at: Date], extra: Partial<AgentConversation> = {}) =>
  [agentId, { agent_id: agentId, staff: false, unread, unread_more: false,
    last_message: last ? { id: 'stm_' + agentId, role: 'staff', preview: last[0], created_at: last[1].toISOString() } : null,
    ...extra }] as const satisfies [string, AgentConversation];
const talks = new Map<string, AgentConversation>([
  talk('agt_local', 2, ['週報寫好了', new Date(2026, 11, 13, 17, 3)]),
  talk('agt_pm', 1, ['排程檢查完了', new Date(2026, 11, 12, 9, 0)]),
  talk('agt_boss', 0),
]);
const sections = (html: string) => [...html.matchAll(/data-section="([a-z-]+)"/g)].map(match => match[1]);

test('the 幕僚 is pinned first as a big picture with its cards waiting on it; other pinned Agents follow', () => {
  const html = render({ staffAttention: 2, staff: { id: 'agt_staff', name: '幕僚', kind: 'staff' }, folders: folders() });
  expect(sections(html)).toEqual(['pinned', 'ungrouped', 'folder', 'folder']);
  expect(html).toMatch(/class="pinned-tile" aria-label="我的幕僚"[^>]*aria-current="page"><span class="avatar-wrap"><span class="agent-avatar av-lg" data-avatar="av01"[\s\S]*?<span class="avatar-badge" aria-hidden="true">2<\/span><\/span><span class="pinned-name">我的幕僚<\/span><small class="agent-chip">替你分派、追進度<\/small>/);
  expect(html).toContain('替你分派、追進度，2 張待核准');
  expect(html).toMatch(/aria-pressed="false"[^>]*>未讀<span class="badge" aria-label="2 則待看">2</);
  const pinned = html.slice(html.indexOf('data-section="pinned"'), html.indexOf('data-section="ungrouped"'));
  expect(pinned.indexOf('我的幕僚')).toBeLessThan(pinned.indexOf('>Review Agent<'));
  expect(html.match(/>Review Agent</g)).toHaveLength(1);
});

test('rows: picture, name and job, no tags, dots or tier headings; 執行中 only for screen readers; the tooltip is the full name', () => {
  const html = render({ folders: folders() });
  for (const gone of ['agent-tag', 'use-level', 'agent-dot', '職位：', '>外圈<', '>內圈<', '▾', '▸', '>核准<', '>提問<', '>交辦<']) {
    expect(html, gone).not.toContain(gone);
  }
  expect(html).toMatch(/aria-labelledby="([^"]+)-n-agt_pm" aria-describedby="\1-d-agt_pm" title="規劃 Agent"><span class="avatar-wrap"><span class="agent-avatar av-lg" data-avatar="av05"[\s\S]*?<span class="agent-line-top"><span id="\1-n-agt_pm" class="label agent-name">規劃 Agent<\/span><small class="agent-chip" title="產品經理">產品經理<\/small><\/span><\/span><span id="\1-d-agt_pm" class="sr-only">產品經理<\/span>/);
  // Cloud 助理 is busy: said in words, not drawn.
  expect(html).toContain('title="Cloud 助理"');
  expect(html).toMatch(/class="sr-only">執行中</);
  // While the conversations are not read there is no second line and no time (not 「還沒有訊息」 for an Agent that may have some).
  expect(html).not.toContain('agent-preview');
  expect(html).not.toContain('還沒有訊息');
  expect(html).not.toContain('<time');
  // Each row has its own menu button, named 其他動作 and described by the Agent's name.
  expect(html).toMatch(/aria-label="其他動作" title="其他動作" aria-describedby="[^"]+-n-agt_pm" aria-expanded="false"/);
});

test('未分組 (n) and the person\'s own groups; hidden Agents never show, nor count', () => {
  const html = render({ folders: folders() });
  // agt_hidden is in 寫作 on the server's list but not among the Agents I can see: not shown, not counted.
  expect(html).not.toContain('agt_hidden');
  expect(html).toMatch(/aria-expanded="true" aria-controls="[^"]+-g-ungrouped-list">未分組<span class="group-count"> \(3\)<\/span>/);
  const order = ['未分組', '本機助理', '規劃 Agent', '總務 Agent', '>寫作<', 'Cloud 助理', '>空的<'].map(text => html.indexOf(text));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order.every(index => index > 0)).toBe(true);
  // Groups are bold headings with a folder button on the right that opens 改名／刪除.
  expect(html).toContain('aria-label="「寫作」分組選項"');
  expect(html).toMatch(/aria-label="「寫作」分組選項"[^>]*><span aria-hidden="true"><svg/);
  // 封存 shows only when something is in it; 置頂 is the tiles, never a heading.
  expect(html).not.toContain('>封存<');
  expect(html).not.toMatch(/group-toggle[^>]*>置頂/);
});

const offered = (canCreateTeam: boolean, canAddFolder: boolean) => [...renderToStaticMarkup(
  <CreateActions canCreateTeam={canCreateTeam} canAddFolder={canAddFolder} onAgent={vi.fn()} onFolder={vi.fn()} />)
  .matchAll(/<button[^>]*>([^<]*)</g)].map(match => match[1]);

test('「＋」 offers a company Agent only to who may make one, and a new group only once the groups are read', () => {
  expect(offered(false, true)).toEqual(['建立我的 Agent', '新增分組']);
  expect(offered(true, true)).toEqual(['建立我的 Agent', '建立公司 Agent', '新增分組']);
  expect(offered(true, false)).toEqual(['建立我的 Agent', '建立公司 Agent']);
  expect(offered(false, false)).toEqual(['建立我的 Agent']);
  // One closed button holds them all: nothing of it is in the list itself.
  const html = render({ canCreateTeam: true, folders: folders() });
  expect(html.match(/aria-label="建立或新增分組"/g)).toHaveLength(1);
  expect(html).toMatch(/aria-label="建立或新增分組" title="建立或新增分組" aria-expanded="false"/);
  for (const inside of ['建立我的 Agent', '建立公司 Agent', '>新增分組<']) expect(html, inside).not.toContain(inside);
});

test('one search box, named for what it finds; 全部／未讀, 排序 and 只看 are behind one icon with a name', () => {
  const alone = render();
  expect(alone.match(/type="search"/g)).toHaveLength(1);
  expect(alone).toMatch(/<input type="search" aria-label="搜尋 Agent"/);
  const html = render({ messages: {} as AgentListProps['messages'] });
  expect(html.match(/type="search"/g)).toHaveLength(1);
  expect(html).toMatch(/role="search" aria-label="搜尋 Agent 和訊息"/);
  expect(html).toMatch(/<input type="search" aria-label="搜尋 Agent 和訊息"/);
  // Nothing typed: nothing to clear, no results.
  expect(html).not.toContain('清除搜尋');
  expect(html).not.toContain('found-messages');
  const menu = /<details class="agent-filter">([\s\S]*?)<\/details>/.exec(html)?.[1] ?? '';
  expect(menu).toMatch(/<summary title="篩選"><svg[\s\S]*?<span class="sr-only">篩選<\/span><\/summary>/);
  for (const inside of ['全部</button>', '未讀</button>', '預設順序', '依名稱', '只看執行中', '只看提問', '只看交辦']) {
    expect(menu, inside).toContain(inside);
  }
  // Nothing chosen: no number on the icon.
  expect(menu).not.toContain('已選');
});

test('a word of one character asks for one more; the other refusals are the search page\'s own words', () => {
  expect(messagesHint('預')).toBe('再多打一個字就能搜訊息');
  expect(messagesHint('a b')).toBe('再多打一個字就能搜訊息');
  expect(messagesHint('預算 表')).toBe('再多打一個字就能搜訊息');
  expect(messagesHint(' 預算 ')).toBeNull();
  expect(messagesHint('預算 會議')).toBeNull();
  const many = Array.from({ length: searchLimits.terms + 1 }, (_, index) => 'w' + String(index)).join(' ');
  expect(messagesHint(many)).toBe(searchQueryProblem(many));
  expect(messagesHint(many)).not.toBeNull();
});

test('too many searches says so; other refusals keep the server\'s sentence; no answer at all asks to try later', () => {
  expect(messagesFailure(new ApiFailure(429))).toBe('查太快了，請稍後再試。');
  const down = new ApiFailure(502);
  expect(messagesFailure(down)).toBe(down.message);
  expect(messagesFailure(new TypeError('fetch failed'))).toBe('目前無法搜尋訊息，請稍後再試。');
});

test('folders still loading or failed: everyone is in 未分組 and nothing offers to move; a failure says so with 重試', () => {
  for (const status of ['loading', 'error'] as const) {
    const html = render({ folders: folders(status) });
    expect(html).toContain('未分組<span class="group-count"> (5)</span>');
    expect(html.includes('分組載入失敗')).toBe(status === 'error');
  }
  expect(render({ folders: undefined })).toContain('未分組<span class="group-count"> (5)</span>');
});

test('with the conversations: the time on the right, the last message under the name, unread on the picture', () => {
  const html = render({ folders: folders(), conversations: talks, now });
  // Today: the time; another day: the date. Unread 2 on the picture, said in words in the description.
  expect(html).toMatch(/本機助理<\/span><time class="agent-time" date[tT]ime="[^"]+">下午5:03<\/time><\/span><span class="agent-preview">週報寫好了<\/span>/);
  expect(html).toMatch(/<span class="avatar-badge" aria-hidden="true">2<\/span>/);
  expect(html).toContain('>2 則未讀，下午5:03，週報寫好了');
  expect(html).toContain('>12月12日</time>');
  // No message yet: 還沒有訊息, no time.
  expect(html).toMatch(/總務 Agent<\/span><\/span><span class="agent-preview no-message">還沒有訊息<\/span>/);
  expect(html).toMatch(/aria-label="3 則待看">3</);
  // The open conversation counts as read.
  const reading = render({ folders: folders(), conversations: talks, now, route: { view: 'agent-dm', id: 'agt_local' } });
  expect(reading).toMatch(/aria-label="1 則待看">1</);
  expect(reading).toMatch(/aria-labelledby="[^"]+-n-agt_local"[^>]*aria-current="page"/);
  // Its settings page does not show the messages, so they stay unread.
  expect(render({ folders: folders(), conversations: talks, now, route: { view: 'agent', id: 'agt_local' } }))
    .toMatch(/aria-label="3 則待看">3</);
});

test('an Agent the answer does not hold gets no second line; more than 99 unread reads 99+', () => {
  // Cloud 助理 is not in `talks` (just made, say): 還沒有訊息 could be untrue, so only 總務 Agent says it.
  const html = render({ folders: folders(), conversations: talks, now });
  expect(html.match(/agent-preview no-message/g)).toHaveLength(1);
  const many = render({ conversations: new Map([talk('agt_pm', 99, ['很多', now], { unread_more: true })]), now });
  expect(many).toMatch(/<span class="avatar-badge" aria-hidden="true">99\+<\/span>/);
  expect(many).toContain('99+ 則未讀');
});

test('the 幕僚 counts its cards and its unread replies, and says which is which; its page open, only the cards', () => {
  const conversations = new Map([talk('agt_staff', 3, ['進度', now], { staff: true })]);
  const props = { staff: { id: 'agt_staff', name: '幕僚', kind: 'staff' }, staffAttention: 2, conversations, now } as const;
  const html = render({ ...props, route: { view: 'home' } });
  expect(html).toMatch(/<span class="avatar-badge" aria-hidden="true">5<\/span><\/span><span class="pinned-name">我的幕僚/);
  expect(html).toContain('替你分派、追進度，2 張待核准，3 則未讀');
  expect(html).toMatch(/aria-label="5 則待看">5</);
  expect(render(props)).toMatch(/aria-label="2 則待看">2</);
});

test('the time: today\'s clock time, another day 12月12日, another year with the year; nonsense shows nothing', () => {
  expect(listTime(new Date(2026, 11, 13, 9, 5).toISOString(), now)).toBe('上午9:05');
  expect(listTime(new Date(2026, 11, 12, 23, 59).toISOString(), now)).toBe('12月12日');
  expect(listTime(new Date(2025, 0, 2).toISOString(), now)).toBe('2025年1月2日');
  expect(listTime('not a date', now)).toBe('');
});

test('placing: pinned and archived first, then folders in order; an Agent listed twice counts once; hidden ones nowhere', () => {
  const placed = placeAgents([local, cloud, pm], [
    folder('afd_pin', '置頂', ['agt_pm', 'agt_gone'], 'pinned'),
    folder('afd_a', 'A', ['agt_pm', 'agt_cloud']),
    folder('afd_arc', '封存', [], 'archived'),
  ]);
  expect(placed.pinned.map(agent => agent.id)).toEqual(['agt_pm']);
  expect(placed.own.map(group => group.agents.map(agent => agent.id))).toEqual([['agt_cloud']]);
  expect(placed.ungrouped.map(agent => agent.id)).toEqual(['agt_local']);
  expect(placed.archived).toEqual([]);
});

test('the row menu offers my own groups for a company Agent as for a personal one, not the group it is in', () => {
  const actions = (agent: AgentEntry, props: Partial<Parameters<typeof RowActions>[0]> = {}) => [...renderToStaticMarkup(
    <RowActions agent={agent} folders={folders()} pinned={false} archived={false} nameId="n" onChange={vi.fn()} onLeave={vi.fn()}
      onOpen={vi.fn()} {...props} />).matchAll(/<button[^>]*>([^<]*)</g)].map(match => match[1]);
  const everything = ['置頂', '移到「寫作」', '移到「空的」', '封存', 'Agent 設定'];
  expect(actions(boss)).toEqual(everything);
  expect(actions(local)).toEqual(everything);
  expect(actions(boss, { inFolder: items[1] })).toEqual(['置頂', '移到「空的」', '移出「寫作」', '封存', 'Agent 設定']);
  expect(actions(boss, { pinned: true })[0]).toBe('取消置頂');
  // While the groups are not read there is nowhere to move.
  expect(actions(boss, { folders: undefined })).toEqual(['Agent 設定']);
});

test('folded groups stay folded in this browser; what it keeps is read with care', () => {
  const folded = render({ folders: folders(), store: store('["afd_w"]') });
  expect(folded).toMatch(/aria-expanded="false" aria-controls="[^"]+-g-afd_w-list">寫作/);
  expect(folded).toMatch(/<ul id="[^"]+-g-afd_w-list" class="agent-rows" hidden="">/);
  // Its folder button shows a closed folder; an open group's (空的) an open one.
  const icon = (html: string, name: string) => new RegExp(`aria-label="「${name}」分組選項"[^>]*><span aria-hidden="true"><svg[^>]*data-folder="(\\w+)"`).exec(html)?.[1];
  expect([icon(folded, '寫作'), icon(folded, '空的')]).toEqual(['closed', 'open']);
  expect(readFolded(store('["ungrouped","afd_w",3]'))).toEqual(['ungrouped', 'afd_w']);
  expect(readFolded(store('{"ungrouped":true}'))).toEqual([]);
  expect(readFolded(store('not json'))).toEqual([]);
  expect(readFolded(undefined)).toEqual([]);
  const kept = store();
  render({ store: kept });
  expect(kept.getItem).toHaveBeenCalledWith(foldedKey);
});
