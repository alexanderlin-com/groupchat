/** Local clock and calendar for the Author's Note. Pure apart from the default `now`. */

/** [startHour, endHour) in the pack's time zone. start > end wraps past midnight (22-2). */
export type HourRange = [start: number, end: number];

export interface ClockInfo {
  weekday: string;   // "Friday"
  monthDay: string;  // "November 28"
  time: string;      // "11:24 PM"
  zone: string;      // "Pacific", "Central European Time"; said after the time
  hour: number;      // 0-23, local
  partOfDay: string; // "late night"
  occasion?: string; // "Thanksgiving weekend"
  isoDate: string;   // "2026-11-29", local; keys once-per-day work such as agendas
}

/** The time in `timeZone` (an IANA name, from the pack's `time_zone:`). */
export function localClock(timeZone: string, now: Date = new Date()): ClockInfo {
  const fmt = (opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { timeZone, ...opts }).format(now);

  const hour = Number(fmt({ hour: "numeric", hourCycle: "h23" })) % 24;
  const year = Number(fmt({ year: "numeric" }));
  const month = Number(fmt({ month: "numeric" }));
  const day = Number(fmt({ day: "numeric" }));
  return {
    weekday: fmt({ weekday: "long" }),
    monthDay: fmt({ month: "long", day: "numeric" }),
    time: fmt({ hour: "numeric", minute: "2-digit", hour12: true }),
    zone: zoneLabel(timeZone, now),
    hour,
    partOfDay: partOfDay(hour),
    occasion: occasion(year, month, day),
    isoDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  };
}

/** How people say the zone: "Pacific Time" -> "Pacific", "Central European Time", "GMT". */
function zoneLabel(timeZone: string, now: Date): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" })
    .formatToParts(now)
    .find((part) => part.type === "timeZoneName")!.value;
  return name.replace(/^(\p{L}+) Time$/u, "$1").replace(/^GMT\+00:00$/, "GMT");
}

/** True when `hour` falls in any of the ranges. */
export function inHours(hour: number, ranges: HourRange[]): boolean {
  return ranges.some(([start, end]) => (start < end ? hour >= start && hour < end : hour >= start || hour < end));
}

export function partOfDay(hour: number): string {
  if (hour < 5) return "late night";
  if (hour < 9) return "early morning";
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  if (hour < 21) return "evening";
  return "night";
}

/** Day of November that is US Thanksgiving (fourth Thursday). */
function thanksgivingDay(year: number): number {
  const firstWeekday = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  return 1 + ((4 - firstWeekday + 7) % 7) + 21;
}

/** month is 1-12. */
export function occasion(year: number, month: number, day: number): string | undefined {
  if (month === 10 && day === 31) return "Halloween";
  if (month === 11) {
    const tg = thanksgivingDay(year);
    if (day === tg) return "Thanksgiving Day";
    if (day > tg && day <= tg + 3) return "Thanksgiving weekend";
    if (day > tg + 3) return "the start of the Christmas season";
  }
  if (month === 12) {
    if (day < 24) return "the Christmas season";
    if (day === 24) return "Christmas Eve";
    if (day === 25) return "Christmas Day";
    if (day < 31) return "the week between Christmas and New Year's";
    return "New Year's Eve";
  }
  if (month === 1 && day === 1) return "New Year's Day";
  if (month === 2 && day === 14) return "Valentine's Day";
  return undefined;
}
