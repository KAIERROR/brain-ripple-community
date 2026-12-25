import { Slider as SliderPrimitive } from '@base-ui/react/slider';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from './class-names.ts';

const sliderTrackVariants = cva(
  'relative grow select-none overflow-hidden rounded-full bg-muted data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full',
  {
    variants: {
      variant: {
        default:
          'data-[orientation=horizontal]:h-1 data-[orientation=vertical]:w-1',
        steps:
          'data-[orientation=horizontal]:h-5 data-[orientation=vertical]:w-5',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

const sliderThumbVariants = cva(
  'relative block shrink-0 select-none rounded-full border-primary bg-background shadow-xs outline-hidden ring-ring/50 transition-[color,box-shadow] after:absolute after:-inset-2 hover:ring-3 has-focus-visible:ring-3 active:ring-3 data-disabled:pointer-events-none',
  {
    variants: {
      variant: {
        default: 'size-3 border',
        steps: 'size-6 border-2',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

/** With more stops than this the dots would touch each other. */
const mostStops = 12;

function Slider({
  className,
  defaultValue,
  value,
  min = 0,
  max = 100,
  step = 1,
  variant = 'default',
  'aria-label': ariaLabel,
  getAriaValueText,
  ...props
}: SliderPrimitive.Root.Props &
  VariantProps<typeof sliderTrackVariants> & {
    getAriaValueText?: SliderPrimitive.Thumb.Props['getAriaValueText'];
  }) {
  const given = value ?? defaultValue;
  const thumbs = typeof given === 'object' ? given.length : 1;
  const stops = Math.floor((max - min) / step) + 1;
  const dots = variant === 'steps' && stops >= 2 && stops <= mostStops;

  return (
    <SliderPrimitive.Root
      className={cn(
        'data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full',
        className,
      )}
      data-slot="slider"
      data-variant={variant}
      defaultValue={defaultValue}
      max={max}
      min={min}
      step={step}
      thumbAlignment="edge"
      value={value}
      {...props}
    >
      <SliderPrimitive.Control
        className="relative flex w-full touch-none select-none items-center data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-40 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col data-disabled:opacity-50"
        data-slot="slider-control"
      >
        <SliderPrimitive.Track
          className={sliderTrackVariants({ variant })}
          data-slot="slider-track"
        >
          {variant === 'steps' ? null : (
            <SliderPrimitive.Indicator
              className="select-none bg-primary data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full"
              data-slot="slider-range"
            />
          )}
        </SliderPrimitive.Track>
        {dots
          ? Array.from({ length: stops }, (_, index) => (
              <span
                aria-hidden
                className="pointer-events-none absolute top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted-foreground/40"
                data-slot="slider-stop"
                key={index}
                style={{
                  left: `calc(var(--spacing) * 3 + (100% - var(--spacing) * 6) * ${String(index / (stops - 1))})`,
                }}
              />
            ))
          : null}
        {Array.from({ length: thumbs }, (_, index) => (
          <SliderPrimitive.Thumb
            className={sliderThumbVariants({ variant })}
            data-slot="slider-thumb"
            getAriaLabel={ariaLabel ? () => ariaLabel : undefined}
            getAriaValueText={getAriaValueText}
            key={index}
          />
        ))}
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

export { Slider, sliderThumbVariants, sliderTrackVariants };
