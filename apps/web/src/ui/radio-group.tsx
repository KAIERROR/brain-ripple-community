import { Radio as RadioPrimitive } from '@base-ui/react/radio';
import { RadioGroup as RadioGroupPrimitive } from '@base-ui/react/radio-group';

import { cn } from './class-names.ts';

function RadioGroup({ className, ...props }: RadioGroupPrimitive.Props) {
  return (
    <RadioGroupPrimitive
      data-slot="radio-group"
      className={cn('grid w-full gap-2', className)}
      {...props}
    />
  );
}

function RadioGroupItem({ className, ...props }: RadioPrimitive.Root.Props) {
  return (
    <RadioPrimitive.Root
      data-slot="radio-group-item"
      className={cn(
        'group/radio peer flex aspect-square size-4 shrink-0 items-center justify-center rounded-full border-1 border-muted-foreground outline-none transition-[background-color,border-color,box-shadow] duration-150 ease-out data-unchecked:hover:not-data-disabled:not-aria-invalid:border-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring aria-invalid:border-destructive data-checked:border-primary aria-invalid:data-checked:border-destructive data-checked:hover:not-data-disabled:not-aria-invalid:border-primary/80 data-checked:not-aria-invalid:focus-visible:border-ring data-disabled:cursor-not-allowed data-disabled:opacity-50 aria-invalid:bg-destructive/20',
        className,
      )}
      {...props}
    >
      <RadioPrimitive.Indicator
        data-slot="radio-group-indicator"
        className="size-2 rounded-full bg-primary transition-colors duration-150 ease-out group-hover/radio:group-not-data-disabled/radio:group-not-aria-invalid/radio:bg-primary/80 group-aria-invalid/radio:bg-destructive"
      />
    </RadioPrimitive.Root>
  );
}

export { RadioGroup, RadioGroupItem };
