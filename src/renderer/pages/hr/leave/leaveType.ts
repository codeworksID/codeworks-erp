/** A leave type's own name, or the translated name of a built-in one. */
export function leaveTypeName(
  t: (key: string) => string,
  type: { key: string | null; name: string | null }
): string {
  return type.name ?? (type.key ? t(`hr.leaveType.${type.key}`) : '')
}

/** Whole or half days, more than zero: "3", "0.5", "2.50". */
export const isLeaveDays = (text: string): boolean =>
  /^\d{1,3}(\.(0|5)0?)?$/.test(text) && Number(text) > 0

/** Calendar days from start to end, both included; null when not a range. */
export function calendarSpan(start: string, end: string): number | null {
  const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1
  return days >= 1 ? days : null
}
