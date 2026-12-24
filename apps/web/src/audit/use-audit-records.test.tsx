// How the list of audit records is read: page by page, and what stays on the screen when a read fails. Made-up records only.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { openPage } from '../test-page.ts';
import type { AuditPageOfRecords, AuditRecordsApi, AuditSearch } from './audit-api.ts';

const pageOf = (id: string, next: string | null = null): AuditPageOfRecords => ({
  items: [{ id, recorded_at: '2026-12-24T00:07:31.000Z', action: 'auth.login', actor_id: 'usr_bob', object: null, agent_id: null,
    conversation_id: null, result: 'other', reason: null, details: {} }],
  people: [], agents: [], next_cursor: next, scan_stopped: false,
});

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
afterEach(() => { close(); close = () => undefined; });

type Failure = new (status: number) => Error;
/** The list on a page that runs. `answers` are given one for each question, in turn; `asked` holds the questions, `signals` what gives each one up. */
async function openList(opened: AuditSearch, answers: (failure: Failure) => (Promise<AuditPageOfRecords> | AuditPageOfRecords)[]) {
  const page = openPage('#/audit');
  const { createRoot } = await import('react-dom/client');
  const { QueryAndParts: Around } = await import('../ui/query-and-parts.tsx');
  const { useAuditRecords } = await import('./use-audit-records.ts');
  const { ApiFailure } = await import('../api.ts');
  const asked: AuditSearch[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const left = [...answers(ApiFailure)];
  const api: AuditRecordsApi = {
    list(question, signal) {
      asked.push(question);
      signals.push(signal);
      const answer = left.shift();
      return answer ? Promise.resolve(answer) : Promise.reject(new Error('Not expected'));
    },
  };
  function List({ search }: { search: AuditSearch }) {
    const list = useAuditRecords(api, search);
    return (
      <div>
        <p>{list.pages.flatMap(one => one.items).map(item => item.id).join(' ')}</p>
        <p>{list.loading ? '讀取中' : list.problem ?? '讀好了'}</p>
        <p>{list.more ? '還有更早的' : '沒有更早的'}</p>
        <button type="button" onClick={list.loadMore}>更早</button>
        <button type="button" onClick={list.restart}>重讀</button>
      </div>
    );
  }
  const root = createRoot(page.root);
  close = () => { root.unmount(); };
  const choose = (search: AuditSearch) => { root.render(<Around><List search={search} /></Around>); };
  choose(opened);
  return { asked, signals, choose, press: (name: string) => { page.press(name); }, shows: (...texts: string[]) => vi.waitFor(() => { for (const text of texts) expect(page.shown()).toContain(text); }), shown: page.shown };
}
const refused = (failure: Failure, status: number) => {
  const answer = Promise.reject<AuditPageOfRecords>(new failure(status));
  // Held until its question comes; without this Node would call it unhandled before that.
  answer.catch(() => undefined);
  return answer;
};
const first = pageOf('aud_new', 'aud_new');

test('older records are added below, asked for with the same conditions and the cursor of the page before', async () => {
  const { asked, press, shows } = await openList({ actor_id: 'usr_bob' }, () => [first, pageOf('aud_old')]);
  await shows('aud_new', '還有更早的');
  press('更早');
  await shows('aud_new aud_old', '沒有更早的');
  expect(asked).toEqual([{ actor_id: 'usr_bob' }, { actor_id: 'usr_bob', cursor: 'aud_new' }]);
});

test.each([
  [401, '登入已失效'], [403, '沒有執行這項操作的權限'], [503, '服務暫時忙碌'],
])('an answer of %i takes the records already listed off the screen', async (status, words) => {
  const { press, shows, shown } = await openList({}, failure => [first, refused(failure, status)]);
  await shows('aud_new');
  press('更早');
  await shows(words, '沒有更早的');
  expect(shown()).not.toContain('aud_new');
});

test('when older records cannot be read, the list stays and the same page can be asked for again', async () => {
  const { asked, press, shows } = await openList({}, failure => [first, refused(failure, 500), pageOf('aud_old')]);
  await shows('aud_new');
  press('更早');
  await shows('讀不到稽核紀錄，請再試一次。', 'aud_new', '還有更早的');
  press('更早');
  await shows('aud_new aud_old', '讀好了');
  expect(asked.map(question => question.cursor)).toEqual([undefined, 'aud_new', 'aud_new']);
});

test('reading again starts at the newest record and shows nothing old until the answer comes', async () => {
  let answer: (page: AuditPageOfRecords) => void = () => undefined;
  const { asked, press, shows, shown } = await openList({}, () => [first, new Promise<AuditPageOfRecords>(resolve => { answer = resolve; })]);
  await shows('aud_new');
  press('重讀');
  await shows('讀取中');
  expect(shown()).not.toContain('aud_new');
  answer(pageOf('aud_newest'));
  await shows('aud_newest', '讀好了');
  expect(asked).toEqual([{}, {}]);
});

test('a search left while older records were on their way starts over when it is chosen again', async () => {
  let older: (page: AuditPageOfRecords) => void = () => undefined;
  let again: (page: AuditPageOfRecords) => void = () => undefined;
  const { asked, signals, choose, press, shows, shown } = await openList({}, () => [
    first, new Promise<AuditPageOfRecords>(resolve => { older = resolve; }),
    pageOf('aud_blocked'), new Promise<AuditPageOfRecords>(resolve => { again = resolve; }),
  ]);
  await shows('aud_new');
  press('更早');
  await vi.waitFor(() => { expect(asked).toHaveLength(2); });
  choose({ result: 'blocked' });
  await shows('aud_blocked');
  expect(signals.map(signal => signal?.aborted)).toEqual([false, true, false]);
  choose({});
  await shows('讀取中');
  expect(shown()).not.toContain('aud_new');
  older(pageOf('aud_old'));
  again(pageOf('aud_latest'));
  await shows('aud_latest', '讀好了');
  expect(shown()).not.toContain('aud_old');
  expect(asked).toEqual([{}, { cursor: 'aud_new' }, { result: 'blocked' }, {}]);
});

test('a cursor that comes back unchanged is an error, not the same page over and over', async () => {
  const { press, shows, shown } = await openList({}, () => [first, first]);
  await shows('aud_new');
  press('更早');
  await shows('讀不到稽核紀錄，請再試一次。');
  expect(shown()).not.toContain('aud_new aud_new');
});
