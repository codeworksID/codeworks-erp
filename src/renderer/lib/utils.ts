/**
 * Utility helpers shared by every renderer component.
 *
 * `cn` is the canonical shadcn-ui className merger: it folds
 * conditional classes with `clsx` (handles arrays, objects, falsy
 * values) and then dedupes Tailwind utilities with `tailwind-merge`
 * so e.g. `cn('p-2', 'p-4')` resolves to `'p-4'`, not both.
 */
import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
