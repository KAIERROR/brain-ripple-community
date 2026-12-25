import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from './class-names.ts';

const badgeVariants = cva(
  'inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-normal whitespace-nowrap transition-[color,background-color,border-color,box-shadow,opacity] motion-reduce:transition-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 aria-invalid:border-destructive [&>svg]:pointer-events-none [&>svg]:size-3!',
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground [a,button]:hover:bg-primary/80',
        secondary:
          'bg-secondary text-secondary-foreground [a,button]:hover:bg-secondary/80',
        destructive:
          'bg-destructive/10 text-destructive [a,button]:hover:bg-destructive/12',
        outline:
          'border-border text-foreground [a,button]:hover:bg-muted [a,button]:hover:text-muted-foreground',
        ghost:
          '[a,button]:hover:bg-muted [a,button]:hover:text-muted-foreground',
        link: 'text-primary underline-offset-4 [a,button]:hover:underline',
        muted: 'bg-muted text-muted-foreground',
        success: 'bg-success/10 text-success [a,button]:hover:bg-success/12',
        warning: 'bg-warning/10 text-warning [a,button]:hover:bg-warning/12',
        'in-progress':
          'bg-in-progress/10 text-in-progress [a,button]:hover:bg-in-progress/12',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function Badge({
  className,
  variant = 'default',
  render,
  ...props
}: useRender.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return useRender({
    defaultTagName: 'span',
    props: mergeProps<'span'>(
      {
        className: cn(badgeVariants({ className, variant })),
      },
      props,
    ),
    render,
    state: {
      slot: 'badge',
      variant,
    },
  });
}

export { Badge, badgeVariants };
