// What the workspace's admin reads of the audit records. The server decides who may; anyone else sees its refusal here.
import { useState } from 'react';

import type { Agent } from '../agents-api.ts';
import { Alert, AlertAction, AlertTitle } from '../ui/alert.tsx';
import { Button } from '../ui/button.tsx';
import { uiScope } from '../ui/class-names.ts';
import { IconAlertTriangle } from '../ui/icons.tsx';
import type { AuditRecordsApi } from './audit-api.ts';
import { AuditFilters } from './audit-filters.tsx';
import { searchOf } from './audit-filter.ts';
import type { AuditFilter } from './audit-filter.ts';
import { countWords, namesOf, personChoices } from './audit-rows.ts';
import type { PersonChoice } from './audit-rows.ts';
import { AuditTable } from './audit-table.tsx';
import { useAuditRecords } from './use-audit-records.ts';
import type { AuditList } from './use-audit-records.ts';

/** What the list holds, in one line that is also read out when it changes. */
export function listWords({ loading, problem, more, stopped }: AuditList, count: number, filtered: boolean): string {
  if (loading) return '正在讀稽核紀錄…';
  if (count > 0) return countWords(count, more || stopped, stopped);
  if (more) return '查到這裡還沒有符合的紀錄，可以繼續往前查。';
  if (stopped) return '這段時間太長，沒有查完。請縮小時間範圍再查一次。';
  if (problem !== undefined) return '';
  return filtered ? '沒有符合條件的紀錄。' : '還沒有紀錄。';
}

function Problem({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <Alert variant="destructive">
      <IconAlertTriangle />
      <AlertTitle>{text}</AlertTitle>
      <AlertAction><Button variant="outline" size="sm" onClick={onRetry}>再試一次</Button></AlertAction>
    </Alert>
  );
}

export function AuditPage({ api, members, agents, channelName }: {
  api: AuditRecordsApi; members: readonly PersonChoice[]; agents: readonly Pick<Agent, 'id' | 'kind'>[];
  channelName: (id: string) => string | undefined;
}) {
  const [filter, setFilter] = useState<AuditFilter>({});
  // Kept with its name: a search that finds nothing does not name the person again.
  const [chosen, setChosen] = useState<PersonChoice>();
  const list = useAuditRecords(api, searchOf(filter));
  const { pages, problem } = list;
  const records = pages.flatMap(page => page.items);
  const people = personChoices(members, pages, chosen);
  return (
    <section className="content">
      <header className="section-header">
        <h1>稽核紀錄</h1>
        <button type="button" className="outline" onClick={list.restart}>重新整理</button>
      </header>
      <p className="muted">查誰在什麼時候做了什麼，以及哪些事被擋下。「被擋下」只列出一部分被拒絕、退回或作廢的事，找不到時可以再看「全部」。私訊的紀錄不會列在這裡。</p>
      <div className={uiScope}><div className="mt-4 flex flex-col gap-3">
        <AuditFilters filter={filter} people={people} onChange={next => {
          setFilter(next);
          setChosen(people.find(person => person.id === next.person));
        }} />
        <p role="status" className="text-muted-foreground text-sm">{listWords(list, records.length, Object.keys(filter).length > 0)}</p>
        {records.length > 0 && <AuditTable records={records} names={namesOf(pages, channelName, agents)} />}
        {problem !== undefined && <Problem text={problem} onRetry={pages.length > 0 ? list.loadMore : list.restart} />}
        {list.more && problem === undefined && (
          <Button variant="outline" className="self-center" disabled={list.loadingMore} focusableWhenDisabled onClick={list.loadMore}>
            {list.loadingMore ? '正在讀更早的紀錄…' : records.length > 0 ? '載入更早的紀錄' : '繼續往前查'}
          </Button>
        )}
      </div></div>
    </section>
  );
}

