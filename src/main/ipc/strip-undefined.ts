/**
 * Drop keys whose value is `undefined` from a zod-parsed request so it
 * can be passed to a service whose input uses optional properties under
 * `exactOptionalPropertyTypes`. (Zod types optional keys as `T | undefined`.)
 */
export type StripUndefined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K]
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>
}

export function stripUndefined<T extends object>(value: T): StripUndefined<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = v
  return out as StripUndefined<T>
}
