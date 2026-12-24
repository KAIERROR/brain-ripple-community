import { auditRecordQuery } from '@brain-ripple/contracts/audit-records';
import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from '../ui/button.tsx';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '../ui/dropdown-menu.tsx';
import { IconChevronDown } from '../ui/icons.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../ui/popover.tsx';
import {
  auditRanges, auditViews, eventsLabel, localTime, rangeLabel, readRange, since, viewOf, without, withView,
} from './audit-filter.ts';
import type { AuditFilter } from './audit-filter.ts';
import type { PersonChoice } from './audit-rows.ts';
import { auditEventGroups } from './audit-words.ts';

type Change = (filter: AuditFilter) => void;

/** The button of one condition: dashed while the condition is not set. */
const conditionButton = (set: boolean) =>
  <Button variant="outline" size="sm" className={set ? 'max-w-full' : 'max-w-full border-dashed'} />;
const Shown = ({ name, value }: { name: string; value: string | undefined }) =>
  <><span className="truncate">{name}：{value ?? '不限'}</span><IconChevronDown /></>;

const anything = 'any';

function OneOf({ name, value, shown, choices, onValue }: {
  name: string; value: string | undefined; shown: string | undefined; choices: readonly PersonChoice[];
  onValue: (value: string | undefined) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={conditionButton(value !== undefined)}><Shown name={name} value={shown} /></DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto max-w-72">
        <DropdownMenuRadioGroup value={value ?? anything}
          onValueChange={(next: string) => { onValue(next === anything ? undefined : next); }}>
          <DropdownMenuRadioItem value={anything} closeOnClick>不限</DropdownMenuRadioItem>
          {choices.map(choice => <DropdownMenuRadioItem key={choice.id} value={choice.id} closeOnClick>{choice.name}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A condition with a small form. The form is made anew each time it opens, from the condition as it is then. */
function Form({ name, value, children }: { name: string; value: string | undefined; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); }}>
      <PopoverTrigger render={conditionButton(value !== undefined)}><Shown name={name} value={value} /></PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8}>
        <PopoverTitle>{name}</PopoverTitle>
        {children(() => { setOpen(false); })}
      </PopoverContent>
    </Popover>
  );
}

function ToolForm({ filter, onDone }: { filter: AuditFilter; onDone: Change }) {
  const [draft, setDraft] = useState(filter.tool ?? '');
  const [problem, setProblem] = useState('');
  const field = useId();
  return (
    <form className="flex flex-col gap-2.5" onSubmit={event => {
      event.preventDefault();
      const tool = draft.trim();
      if (tool === '') onDone(without(filter, 'tool'));
      else if (auditRecordQuery.shape.tool.safeParse(tool).success) onDone({ ...filter, tool });
      else setProblem('工具的名稱只有英文、數字、點、底線和減號，最多 128 個字。');
    }}>
      <Label htmlFor={field}>完整的工具名稱</Label>
      <Input id={field} value={draft} autoComplete="off" spellCheck={false} aria-invalid={problem !== ''}
        onChange={event => { setDraft(event.target.value); }} />
      {problem && <p role="alert" className="text-destructive text-xs">{problem}</p>}
      <Button type="submit" size="sm">套用</Button>
    </form>
  );
}

function TimeForm({ filter, onDone }: { filter: AuditFilter; onDone: Change }) {
  const [from, setFrom] = useState(() => localTime(filter.from));
  const [to, setTo] = useState(() => localTime(filter.to));
  const [problem, setProblem] = useState('');
  const field = useId();
  return (
    <form className="flex flex-col gap-2.5" onSubmit={event => {
      event.preventDefault();
      const range = readRange(from, to);
      if (typeof range === 'string') setProblem(range);
      else onDone({ ...without(filter, 'from', 'to'), ...range });
    }}>
      <div className="flex flex-wrap gap-1.5">
        {auditRanges.map(({ label, ms }) =>
          <Button key={ms} variant="secondary" size="sm" onClick={() => { onDone(since(filter, ms, Date.now())); }}>{label}</Button>)}
      </div>
      <Label htmlFor={field + 'from'}>從</Label>
      <Input id={field + 'from'} type="datetime-local" value={from} onChange={event => { setFrom(event.target.value); }} />
      <Label htmlFor={field + 'to'}>早於</Label>
      <Input id={field + 'to'} type="datetime-local" value={to} onChange={event => { setTo(event.target.value); }} />
      {problem && <p role="alert" className="text-destructive text-xs">{problem}</p>}
      <Button type="submit" size="sm">套用</Button>
    </form>
  );
}

export function AuditFilters({ filter, people, onChange }: { filter: AuditFilter; people: readonly PersonChoice[]; onChange: Change }) {
  const view = viewOf(filter);
  const choose = (name: 'events' | 'person') => (value: string | undefined) => {
    onChange({ ...without(filter, name), ...(value !== undefined && { [name]: value }) });
  };
  const form = (close: () => void): Change => next => { onChange(next); close(); };
  return (
    <div className="flex flex-col gap-2">
      <div role="group" aria-label="看哪些紀錄" className="flex flex-wrap gap-1">
        {auditViews.map(({ id, label }) => (
          <Button key={id} size="sm" variant={id === view ? 'secondary' : 'ghost'} aria-pressed={id === view}
            onClick={() => { onChange(withView(filter, id)); }}>{label}</Button>
        ))}
      </div>
      <div role="group" aria-label="篩選條件" className="flex flex-wrap items-center gap-1.5">
        <OneOf name="事件" value={filter.events} shown={filter.events === undefined ? undefined : eventsLabel(filter.events)}
          choices={auditEventGroups.map(({ id, label }) => ({ id, name: label }))} onValue={choose('events')} />
        <OneOf name="誰" value={filter.person} shown={people.find(person => person.id === filter.person)?.name}
          choices={people} onValue={choose('person')} />
        <Form name="工具" value={filter.tool}>{close => <ToolForm filter={filter} onDone={form(close)} />}</Form>
        <Form name="時間" value={rangeLabel(filter)}>{close => <TimeForm filter={filter} onDone={form(close)} />}</Form>
        {Object.keys(filter).length > 0 && <Button variant="ghost" size="sm" onClick={() => { onChange({}); }}>清除篩選</Button>}
      </div>
    </div>
  );
}
