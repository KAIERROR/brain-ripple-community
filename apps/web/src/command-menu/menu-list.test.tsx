// What the jump menu lists, for whom, and what fits the words typed. FAKE data only.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';

import type { Channel, Dm, UnreadEntry } from '@brain-ripple/contracts/chat';

import { Sidebar } from '../sidebar.tsx';
import { menuList } from './menu-list.ts';
import type { MenuSource } from './menu-list.ts';

const time = '2026-12-11T00:00:00.000Z';
const channel = (id: string, name: string, extra: Partial<Channel> = {}): Channel => ({
  id, tenant_id: 'tnt_bell', name, description: '', visibility: 'private', data_level: 'internal', unit: null, archived: false,
  created_by: 'usr_alice', created_at: time, updated_at: time, my_role: 'member', member_count: 3, ...extra,
});
const dm = (id: string, other: string): Dm => ({
  id, tenant_id: 'tnt_bell', member_ids: ['usr_alice', other], created_at: time, last_message_at: time,
});
const unread = (scope: 'channel' | 'dm', id: string, count: number): [string, UnreadEntry] =>
  [id, { scope, conversation_id: id, unread_count: count, mention_count: 0, last_read_message_id: null }];

const everything: MenuSource['can'] = {
  claimWork: true, manageMembers: true, invite: true, createChannel: true, browsePublic: true, createTeamAgent: true,
  createProject: true, createDepartment: true,
};
const none: MenuSource['can'] = {
  claimWork: false, manageMembers: false, invite: false, createChannel: false, browsePublic: false, createTeamAgent: false,
  createProject: false, createDepartment: false,
};
const source = (over: Partial<MenuSource> = {}): MenuSource => ({
  me: 'usr_alice', channels: [], dms: [], members: new Map([['usr_bob', { id: 'usr_bob', name: 'Bob', image: null }]]), unread: new Map(),
  chatReading: 'ready', agents: [], agentsReading: 'ready',
  units: { status: 'ready', items: [{}] }, can: everything, ...over,
});
/** The rows by group, each with what stands at its end. */
const shown = (over: Partial<MenuSource> = {}, typed = '') => Object.fromEntries(menuList(source(over), typed).groups
  .map(({ name, entries }) => [name, entries.map(({ label, hint }) => hint ? `${label}｜${hint}` : label)]));

describe('nothing typed', () => {
  test('every page and every form, each page with its section', () => {
    expect(shown()).toEqual({
      前往: ['首頁', 'Agent', '訊息', '我負責的工作項｜工作', '可領取的工作項｜工作', '我在等的｜工作', '決策紀錄｜工作', '工作圖檢視｜工作',
        '全部排程｜排程', '知識庫', '所有資料表｜資料表', '技能庫｜Agent', '電腦與 AI 帳號｜設定', '人員與權限｜設定', '全部部門與專案｜設定'],
      動作: ['建立頻道', '新私訊', '瀏覽公開頻道', '建立我的 Agent', '建立公司 Agent', '建立專案', '建立部門', '快捷鍵'],
    });
  });

  test('what I may not do is not there', () => {
    const list = shown({ can: none, units: { status: 'ready', items: [] } });
    expect(list['前往']).toEqual(['首頁', 'Agent', '訊息', '我負責的工作項｜工作', '我在等的｜工作', '決策紀錄｜工作', '工作圖檢視｜工作',
      '全部排程｜排程', '知識庫', '所有資料表｜資料表', '技能庫｜Agent', '電腦與 AI 帳號｜設定']);
    expect(list['動作']).toEqual(['新私訊', '建立我的 Agent', '快捷鍵']);
  });

  test('邀請 is for who may invite and not manage people', () => {
    expect(shown({ can: { ...none, invite: true } })['前往']).toContain('邀請｜設定');
    expect(shown()['前往']).not.toContain('邀請｜設定');
  });

  test('全部部門與專案 is there with a channel of one that I am in, or when they could not be read', () => {
    const units = { status: 'ready', items: [] } as const;
    const site = channel('chn_site', '官網', { unit: { id: 'ou_site', kind: 'project' } });
    expect(shown({ units, channels: [site] })['前往']).toContain('全部部門與專案｜設定');
    expect(shown({ units, channels: [{ ...site, my_role: null }] })['前往']).not.toContain('全部部門與專案｜設定');
    expect(shown({ units: { status: 'error', items: [] } })['前往']).toContain('全部部門與專案｜設定');
  });

  test('what is unread comes first, five at most, and says how many are left out', () => {
    const channels = ['一', '二', '三', '四', '五'].map((name, at) => channel('chn_' + String(at), name));
    const { groups } = menuList(source({
      channels: [...channels, channel('chn_read', '讀完')], dms: [dm('dm_bob', 'usr_bob')],
      unread: new Map([...channels.map(({ id }) => unread('channel', id, 3)), unread('channel', 'chn_read', 0), unread('dm', 'dm_bob', 1)]),
    }), '');
    expect(groups[0]).toMatchObject({ name: '有未讀', more: 1 });
    expect(groups[0]?.entries.map(({ label, hint }) => [label, hint])).toEqual(['一', '二', '三', '四', '五'].map(name => ['# ' + name, '3 則']));
  });

  test('unread in a conversation the sidebar does not list is not shown', () => {
    const channels = [channel('chn_old', '舊', { archived: true }), channel('chn_other', '別人的', { my_role: null })];
    expect(shown({ channels, unread: new Map(channels.map(({ id }) => unread('channel', id, 2))) })).not.toHaveProperty('有未讀');
  });
});

describe('something typed', () => {
  const channels = [
    channel('chn_a', 'ＡＢＣ 專案'), channel('chn_b', 'abc 討論'), channel('chn_c', 'abc 結案', { archived: true, unit: { id: 'ou_c', kind: 'project' } }),
    channel('chn_d', 'abc 封存', { archived: true }), channel('chn_e', 'abc 沒加入', { my_role: null }),
  ];
  const agents = [
    { id: 'agt_staff', name: '小助理', kind: 'staff' as const }, { id: 'agt_mine', name: 'Abc 週報', kind: 'personal' as const, title: '寫週報' },
    { id: 'agt_team', name: '客服 abc', kind: 'team' as const },
  ];

  test('names that hold the words, whatever the case or the width', () => {
    const found = { Agent: ['Abc 週報｜寫週報', '客服 abc'], '頻道、私訊': ['# ＡＢＣ 專案', '# abc 討論'] };
    for (const typed of ['abc', 'ABC', ' ａｂｃ ']) expect(shown({ channels: channels.slice(0, 2), agents }, typed)).toEqual(found);
  });

  test('a channel I am not in is not found, nor a closed one unless it is of a department or project', () => {
    expect(shown({ channels: channels.slice(2) }, 'abc')).toEqual({ '頻道、私訊': ['# abc 結案｜已封存'] });
  });

  test('my 幕僚 is found by the name the sidebar gives it, and opens its page', () => {
    const { groups } = menuList(source({ agents }), '幕僚');
    expect(groups.flatMap(({ entries }) => entries)).toMatchObject([{ label: '我的幕僚', to: { view: 'staff' } }]);
    expect(shown({ agents }, '小助理')).toEqual({});
  });

  test('a direct message is found by the other person', () => {
    const { groups } = menuList(source({ dms: [dm('dm_bob', 'usr_bob')] }), 'bob');
    expect(groups.flatMap(({ entries }) => entries)).toMatchObject([{ label: 'Bob', to: { view: 'dm', id: 'dm_bob' } }]);
  });

  test('five of a group at most, and how many more there are', () => {
    const many = Array.from({ length: 7 }, (_, at) => channel('chn_' + String(at), '週會 ' + String(at)));
    const [group] = menuList(source({ channels: many }), '週會').groups;
    expect([group?.entries.length, group?.more]).toEqual([5, 2]);
  });

  test('the last row searches the messages for the words; without words there is none', () => {
    const query = new URLSearchParams({ q: 'A&B 週報' }).toString();
    expect(menuList(source(), ' A&B 週報 ').search).toMatchObject({ label: '搜尋訊息：「A&B 週報」', to: { view: 'search', query } });
    expect(menuList(source(), '  ').search).toBeUndefined();
  });

  test('nothing fits: it says so only when every list was there to look through', () => {
    const state = (over: Partial<MenuSource>) => {
      const { nothing, missing, groups, search } = menuList(source(over), '沒有這個');
      return { nothing, missing, loading: groups.filter(({ loading }) => loading).map(({ name }) => name), search: search !== undefined };
    };
    expect(state({})).toEqual({ nothing: true, missing: [], loading: [], search: true });
    expect(state({ chatReading: 'loading' })).toEqual({ nothing: false, missing: [], loading: ['頻道、私訊'], search: true });
    expect(state({ agentsReading: 'loading' })).toEqual({ nothing: false, missing: [], loading: ['Agent'], search: true });
    expect(state({ chatReading: 'error', agentsReading: 'error' })).toEqual({ nothing: false, missing: ['chat', 'agents'], loading: [], search: true });
  });
});

test.each([['everything', everything], ['nothing', none]])('the sidebar has the same names, for who may do %s', (_who, can) => {
  const units = { status: 'ready' as const, items: [], retry: () => undefined };
  const names = (section: 'work' | 'schedules' | 'files' | 'tables' | 'settings') => [...renderToStaticMarkup(
    <Sidebar route={{ view: 'home' }} section={section} me="usr_alice" channels={[]} dms={[]} members={new Map()} unread={new Map()}
      companyAgents={[]} units={units} canClaimWork={can.claimWork} canManageMembers={can.manageMembers} canInvite={can.invite}
      canCreateProject={can.createProject} canCreateDepartment={can.createDepartment} onNavigate={() => undefined} />,
  ).matchAll(/class="nav-item"[^>]*><span class="label">＋?([^<]+)<\/span>/g)].map(match => match[1]);
  const inSidebar = (['work', 'schedules', 'files', 'tables', 'settings'] as const).flatMap(names);
  // On the rail, in 「更多」 or beside a list, not in these columns.
  const elsewhere = ['首頁', 'Agent', '訊息', '技能庫', '建立頻道', '新私訊', '瀏覽公開頻道', '建立我的 Agent', '建立公司 Agent', '快捷鍵'];
  const inMenu = menuList(source({ units, can }), '').groups.flatMap(({ entries }) => entries.map(({ label }) => label));
  expect(inMenu.filter(label => !elsewhere.includes(label))).toEqual(inSidebar);
});
