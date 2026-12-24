import type { ReactNode } from 'react';

import { Badge } from '../ui/badge.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.tsx';
import type { AuditRecord } from './audit-api.ts';
import { actorWords, agentWords, channelWords, concernedPerson, objectWords } from './audit-rows.ts';
import type { AuditNames } from './audit-rows.ts';
import { eventWord, reasonWord } from './audit-words.ts';

const day = new Intl.DateTimeFormat('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit' });
const clock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

function When({ at }: { at: string }) {
  const moment = new Date(at);
  return (
    <time dateTime={at} className="block whitespace-nowrap tabular-nums">
      <span className="block">{day.format(moment)}</span>{' '}
      <span className="block text-muted-foreground text-xs">{clock.format(moment)}</span>
    </time>
  );
}

function Outcome({ record }: { record: AuditRecord }) {
  const blocked = record.result === 'blocked';
  return (
    <div className="flex flex-col items-start gap-1">
      <Badge variant={blocked ? 'destructive' : 'muted'}>{blocked ? '擋下' : '其他'}</Badge>
      {record.reason !== null && <span className="text-muted-foreground text-xs">原因：{reasonWord(record.reason)}</span>}
    </div>
  );
}

/** A line under the event, with what it is ahead of it. */
const Line = ({ name, children }: { name?: string; children: ReactNode }) =>
  <p className="text-muted-foreground text-xs">{name !== undefined && `${name}：`}{children}</p>;

function Row({ record, names, withAgent }: { record: AuditRecord; names: AuditNames; withAgent: boolean }) {
  const actor = actorWords(record, names);
  const about = objectWords(record, names);
  const person = concernedPerson(record);
  const channel = channelWords(record, names);
  const agent = agentWords(record, names);
  return (
    <TableRow>
      <TableCell><When at={record.recorded_at} /></TableCell>
      <TableCell className="hidden wrap-anywhere @2xl:table-cell">{actor}</TableCell>
      <TableCell className="wrap-anywhere">
        <p className="font-medium">{eventWord(record.action)}</p>
        {about !== undefined && <Line>{about}</Line>}
        {person !== undefined && <Line name="相關的人">{names.person(person)}</Line>}
        {channel !== undefined && <Line name="頻道">{channel}</Line>}
        <div className="mt-1 flex flex-col gap-1 @2xl:hidden">
          <Line name="誰">{actor}</Line>
          {agent !== undefined && <Line name="Agent">{agent}</Line>}
          {record.tool !== null && <Line name="工具">{record.tool}</Line>}
          <Outcome record={record} />
        </div>
      </TableCell>
      {withAgent && (
        <TableCell className="hidden wrap-anywhere @2xl:table-cell">
          {agent !== undefined && <p>{agent}</p>}
          {record.tool !== null && <Line name="工具">{record.tool}</Line>}
        </TableCell>
      )}
      <TableCell className="hidden @2xl:table-cell"><Outcome record={record} /></TableCell>
    </TableRow>
  );
}

/** One row a record. Where the page is narrow, a row has two cells and the second one holds the rest. */
export function AuditTable({ records, names }: { records: readonly AuditRecord[]; names: AuditNames }) {
  const withAgent = records.some(record => record.agent_id !== null || record.tool !== null);
  return (
    <div className="@container">
      <Table aria-label="稽核紀錄" containerClassName="rounded-lg border border-border">
        <TableHeader>
          <TableRow>
            <TableHead>時間</TableHead>
            <TableHead className="hidden @2xl:table-cell">誰</TableHead>
            <TableHead>做了什麼</TableHead>
            {withAgent && <TableHead className="hidden @2xl:table-cell">Agent 與工具</TableHead>}
            <TableHead className="hidden @2xl:table-cell">結果</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map(record => <Row key={record.id} record={record} names={names} withAgent={withAgent} />)}
        </TableBody>
      </Table>
    </div>
  );
}
