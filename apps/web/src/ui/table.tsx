import type * as React from 'react';

import {
  IconArrowDown,
  IconArrowsVertical,
  IconArrowUp,
} from './icons.tsx';
import { cn } from './class-names.ts';

function Table({
  className,
  containerClassName,
  ...props
}: React.ComponentProps<'table'> & { containerClassName?: string }) {
  return (
    <div
      data-slot="table-container"
      className={cn('relative w-full overflow-auto', containerClassName)}
    >
      <table
        data-slot="table"
        className={cn('w-full caption-bottom text-sm', className)}
        {...props}
      />
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<'thead'>) {
  return (
    <thead
      data-slot="table-header"
      className={cn(
        'sticky top-0 z-10 bg-muted [&_tr]:border-b-0 [&_tr]:hover:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<'tbody'>) {
  return (
    <tbody
      data-slot="table-body"
      className={cn('[&_tr:last-child]:border-0', className)}
      {...props}
    />
  );
}

function TableRow({ className, ...props }: React.ComponentProps<'tr'>) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        'border-border border-b transition-colors hover:bg-muted/50',
        className,
      )}
      {...props}
    />
  );
}

function TableHead({ className, ...props }: React.ComponentProps<'th'>) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        'h-10 whitespace-nowrap px-3 text-left align-middle font-normal text-muted-foreground text-xs',
        className,
      )}
      {...props}
    />
  );
}

function TableSortButton({
  className,
  children,
  sort = false,
  ...props
}: React.ComponentProps<'button'> & {
  sort?: 'ascending' | 'descending' | false;
}) {
  const Arrow =
    sort === 'ascending'
      ? IconArrowUp
      : sort === 'descending'
        ? IconArrowDown
        : IconArrowsVertical;
  return (
    <button
      data-slot="table-sort-button"
      data-sort={sort || undefined}
      type="button"
      className={cn(
        '-mx-1.5 inline-flex h-6 items-center gap-1 rounded-md border border-transparent px-1.25 align-middle outline-none transition-colors duration-150 ease-out hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&>svg]:size-3.5 [&>svg]:shrink-0 data-sort:[&>svg]:text-foreground',
        className,
      )}
      {...props}
    >
      {children}
      <Arrow aria-hidden="true" />
    </button>
  );
}

function TableCell({ className, ...props }: React.ComponentProps<'td'>) {
  return (
    <td
      data-slot="table-cell"
      className={cn('px-3 py-2 align-top', className)}
      {...props}
    />
  );
}

export {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableSortButton,
};
