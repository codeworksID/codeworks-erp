/**
 * Dates and times in a named time zone (the company's region), used by
 * attendance in main and on the screens. The formatter is built once per
 * `zonedClock`: a punch import converts thousands of rows.
 */

export interface ZonedClock {
  /** `YYYY-MM-DD` of an instant. */
  dateOf(epoch: number): string
  /** `HH:MM` of an instant. */
  timeOf(epoch: number): string
  /**
   * Unix seconds of a local date and time. A time that occurs twice takes
   * the earlier instant; one skipped by a clock change moves forward to the
   * first minute that exists.
   */
  toUtc(date: string, time: string): number
}

export function zonedClock(timeZone: string): ZonedClock {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = (epoch: number): Record<string, string> =>
    Object.fromEntries(format.formatToParts(new Date(epoch * 1000)).map((p) => [p.type, p.value]))
  const wallClock = (epoch: number): number => {
    const p = parts(epoch)
    return (
      Date.UTC(
        Number(p.year),
        Number(p.month) - 1,
        Number(p.day),
        Number(p.hour),
        Number(p.minute),
        Number(p.second)
      ) / 1000
    )
  }
  return {
    dateOf(epoch) {
      const p = parts(epoch)
      return `${p.year}-${p.month}-${p.day}`
    },
    timeOf(epoch) {
      const p = parts(epoch)
      return `${p.hour}:${p.minute}`
    },
    toUtc(date, time) {
      const wall = Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}.000Z`) / 1000
      for (let minute = 0; minute <= 24 * 60; minute++) {
        const target = wall + minute * 60
        // The offsets in force a day either side cover both sides of a change.
        const matches = [target - 86_400, target + 86_400]
          .map((near) => target - (wallClock(near) - near))
          .filter((instant) => wallClock(instant) === target)
        if (matches.length > 0) return Math.min(...matches)
      }
      return wall
    },
  }
}
