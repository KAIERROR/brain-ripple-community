type Tone = 'destructive' | 'warning';

export const statusFill: Record<Tone, string> = {
  destructive: 'bg-destructive/20',
  warning: 'bg-warning/20',
};

export const statusWash: Record<Tone, string> = {
  destructive: 'bg-destructive/10',
  warning: 'bg-warning/10',
};

export const statusWashHover: Record<Tone, string> = {
  destructive: 'hover:bg-destructive/20',
  warning: 'hover:bg-warning/20',
};

export const statusInk: Record<Tone, string> = {
  destructive: 'bg-destructive/10 text-destructive',
  warning: 'bg-warning/10 text-warning',
};
