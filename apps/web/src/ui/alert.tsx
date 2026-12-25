import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { cn } from './class-names.ts';

/** The title names the alert, and tells it its id while it is on the page. */
interface AlertNaming {
  titleId: string;
  setTitle: (id: string | null) => void;
}

const AlertNamingContext = React.createContext<AlertNaming | null>(null);

const alertVariants = cva(
  'group/alert relative grid w-full grid-cols-[minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 rounded-lg border border-border px-4 py-3 text-left text-sm has-[>svg]:grid-cols-[auto_minmax(0,1fr)] has-data-[slot=alert-action]:grid-cols-[minmax(0,1fr)_auto] has-[>svg]:has-data-[slot=alert-action]:grid-cols-[auto_minmax(0,1fr)_auto] has-data-[slot=alert-description]:[&>svg]:row-span-2 [&>svg]:size-8 [&>svg]:shrink-0 [&>svg]:self-start [&>svg]:rounded-md [&>svg]:p-2',
  {
    variants: {
      variant: {
        default: 'bg-card text-card-foreground [&>svg]:bg-muted',
        destructive:
          'text-foreground *:data-[slot=alert-description]:text-foreground [&>svg]:bg-destructive/10 [&>svg]:text-destructive bg-destructive/20',
        success:
          'bg-success/10 text-foreground *:data-[slot=alert-description]:text-foreground [&>svg]:bg-success/10 [&>svg]:text-success',
        warning:
          'text-foreground *:data-[slot=alert-description]:text-foreground [&>svg]:bg-warning/10 [&>svg]:text-warning bg-warning/20',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function Alert({
  className,
  variant = 'default',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  const titleId = React.useId();
  const [title, setTitle] = React.useState<string | null>(null);
  const naming = React.useMemo(() => ({ titleId, setTitle }), [titleId]);
  const named =
    props['aria-label'] !== undefined || props['aria-labelledby'] !== undefined;
  return (
    <AlertNamingContext.Provider value={naming}>
      <div
        aria-labelledby={title !== null && !named ? title : undefined}
        data-slot="alert"
        data-variant={variant}
        role="alert"
        className={cn(alertVariants({ variant }), className)}
        {...props}
      />
    </AlertNamingContext.Provider>
  );
}

function AlertTitle({ className, id, ...props }: React.ComponentProps<'div'>) {
  const naming = React.useContext(AlertNamingContext);
  const titleId = id ?? naming?.titleId;
  const setTitle = naming?.setTitle;
  React.useLayoutEffect(() => {
    if (!setTitle || titleId === undefined) return undefined;
    setTitle(titleId);
    return () => { setTitle(null); };
  }, [setTitle, titleId]);
  return (
    <div
      data-slot="alert-title"
      id={titleId}
      className={cn(
        'min-w-0 font-medium group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3',
        className,
      )}
      {...props}
    />
  );
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        'min-w-0 text-muted-foreground text-sm text-pretty group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3 [&_p:not(:last-child)]:mb-4',
        className,
      )}
      {...props}
    />
  );
}

function AlertAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-action"
      className={cn(
        'col-end-[-1] row-span-2 row-start-1 flex shrink-0 items-center gap-2',
        className,
      )}
      {...props}
    />
  );
}

export { Alert, AlertAction, AlertDescription, AlertTitle };
