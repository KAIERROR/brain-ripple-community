import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** The class the styles in ui.css live under. A screen built from these parts carries it on its outermost element. */
export const uiScope = 'ui-scope';

/** Joins class names; of two that set the same thing, the later one stays. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
