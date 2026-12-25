import { Checkbox as CheckboxPrimitive } from '@base-ui/react/checkbox';

import { IconCheck } from './icons.tsx';
import { cn } from './class-names.ts';

function Checkbox({ className, ...props }: CheckboxPrimitive.Root.Props) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        'group/checkbox peer flex size-4 shrink-0 items-center justify-center rounded-sm border-1 border-muted-foreground outline-none transition-[background-color,border-color,box-shadow] duration-150 ease-out data-unchecked:hover:not-data-disabled:not-aria-invalid:border-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring aria-invalid:border-destructive data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-indeterminate:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground aria-invalid:data-checked:border-destructive aria-invalid:data-checked:bg-destructive aria-invalid:data-indeterminate:border-destructive aria-invalid:data-indeterminate:bg-destructive data-checked:hover:not-data-disabled:not-aria-invalid:border-primary/80 data-checked:hover:not-data-disabled:not-aria-invalid:bg-primary/80 data-indeterminate:hover:not-data-disabled:not-aria-invalid:border-primary/80 data-indeterminate:hover:not-data-disabled:not-aria-invalid:bg-primary/80 data-checked:not-aria-invalid:focus-visible:border-ring data-indeterminate:not-aria-invalid:focus-visible:border-ring data-disabled:cursor-not-allowed data-disabled:opacity-50 aria-invalid:bg-destructive/20',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="flex items-center justify-center text-current"
      >
        <IconCheck className="size-3 group-data-indeterminate/checkbox:hidden" />
        <span
          aria-hidden="true"
          className="hidden h-0.5 w-2 rounded-full bg-current group-data-indeterminate/checkbox:block"
        />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}

export { Checkbox };
