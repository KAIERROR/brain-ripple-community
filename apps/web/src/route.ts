// Hash routes, so the Tauri shell and the browser share one URL scheme and a DM link can be opened directly.
/** 「工作」's lists besides my own unfinished work; `all` also has the decisions. */
const workLists = ['claimable', 'waiting', 'done', 'all'] as const;
type WorkList = typeof workLists[number];

export type Route =
  | { view: 'home' | 'staff' | 'new-channel' | 'browse' | 'new-dm' | 'settings' | 'invites' | 'kb' }
  | { view: 'people'; tab?: 'advanced' }
  | { view: 'decisions' | 'skills' | 'schedules' | 'tables' }
  | { view: 'graph' }
  | { view: 'audit' }
  | { view: 'work-items'; list?: WorkList }
  | { view: 'decision'; id: string }
  | { view: 'work-removal'; target: 'output' | 'attachment'; id: string }
  | { view: 'kb-doc'; id: string; anchor?: string }
  | { view: 'channel'; id: string; topic?: string; focus?: string }
  | { view: 'dm'; id: string; focus?: string }
  | { view: 'search'; query: string }
  | { view: 'agent' | 'agent-dm'; id: string }
  | { view: 'new-agent'; kind: 'personal' | 'team' }
  | { view: 'org-units' }
  | { view: 'org-unit'; id: string }
  | { view: 'new-org-unit'; kind: 'department' | 'project' };

const simple = new Set([
  'home', 'staff', 'new-channel', 'browse', 'new-dm', 'settings', 'invites', 'kb', 'decisions', 'skills', 'schedules', 'graph', 'audit',
  'org-units', 'tables',
]);

/** The old 「成員」 page (#/members): its parts are in 人員與權限 now, so the old address opens that page. */
export const movedAddress = (hash: string) => /^#\/?members(\/|$)/.test(hash);

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').map(part => {
    try { return decodeURIComponent(part); } catch { return ''; }
  });
  const [view = '', id = '', extra, fourth] = parts;
  // #/channel/<id>[/<topic>[/<message id to show>]]; #/dm/<id>[/<message id>] (search results jump there).
  if (view === 'channel' && id) return { view, id, ...(extra ? { topic: extra } : {}), ...(fourth ? { focus: fourth } : {}) };
  if (view === 'dm' && id) return extra ? { view, id, focus: extra } : { view, id };
  if (view === 'decision' && id) return { view, id };
  if (view === 'work-removal') {
    const known = id === 'output' || id === 'attachment';
    return { view, target: known ? id : 'output', id: known ? extra ?? '' : '' };
  }
  if (view === 'search') return { view, query: id };
  if (view === 'work-items') {
    const list = workLists.find(item => item === id);
    return list ? { view, list } : { view };
  }
  if (view === 'kb-doc' && id) return extra ? { view, id, anchor: extra } : { view, id };
  if ((view === 'agent' || view === 'agent-dm') && id) return { view, id };
  if (view === 'new-agent') return { view, kind: id === 'team' ? 'team' : 'personal' };
  if (view === 'org-unit' && id) return { view, id };
  if (view === 'people') return id === 'advanced' ? { view, tab: id } : { view };
  if (view === 'members') return { view: 'people' };
  if (view === 'new-org-unit') return { view, kind: id === 'department' ? 'department' : 'project' };
  if (simple.has(view)) return { view: view as 'home' };
  return { view: 'home' };
}

export function routeHash(route: Route): string {
  if (route.view === 'channel') {
    const focus = route.focus ? '/' + encodeURIComponent(route.focus) : '';
    return `#/channel/${encodeURIComponent(route.id)}` + (route.topic || focus ? '/' + encodeURIComponent(route.topic ?? '') : '') + focus;
  }
  if (route.view === 'dm') return `#/dm/${encodeURIComponent(route.id)}` + (route.focus ? '/' + encodeURIComponent(route.focus) : '');
  if (route.view === 'decision') return `#/${route.view}/${encodeURIComponent(route.id)}`;
  if (route.view === 'work-removal') return `#/work-removal/${route.target}/${encodeURIComponent(route.id)}`;
  if (route.view === 'work-items') return '#/work-items' + (route.list ? '/' + route.list : '');
  if (route.view === 'search') return '#/search' + (route.query ? '/' + encodeURIComponent(route.query) : '');
  if (route.view === 'kb-doc') {
    return `#/kb-doc/${encodeURIComponent(route.id)}` + (route.anchor ? '/' + encodeURIComponent(route.anchor) : '');
  }
  if (route.view === 'org-unit') return `#/org-unit/${encodeURIComponent(route.id)}`;
  if (route.view === 'new-org-unit') return `#/new-org-unit/${route.kind}`;
  if (route.view === 'agent' || route.view === 'agent-dm') return `#/${route.view}/${encodeURIComponent(route.id)}`;
  if (route.view === 'new-agent') return `#/new-agent/${route.kind}`;
  if (route.view === 'people') return '#/people' + (route.tab ? '/' + route.tab : '');
  return `#/${route.view}`;
}

// Sidebar highlight ignores the topic inside a channel.
export function sameRoute(a: Route, b: Route) {
  if (a.view !== b.view) return false;
  if ('id' in a && 'id' in b) {
    return a.id === b.id;
  }
  if (a.view === 'new-agent' && b.view === 'new-agent') return a.kind === b.kind;
  if (a.view === 'new-org-unit' && b.view === 'new-org-unit') return a.kind === b.kind;
  if (a.view === 'work-items' && b.view === 'work-items') return a.list === b.list;
  return true;
}

