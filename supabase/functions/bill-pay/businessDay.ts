// BILL only accepts a payment process date on a bank business day: not a
// Saturday, Sunday or Federal Reserve holiday. Dates are 'YYYY-MM-DD' strings.

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, day: number) => new Date(Date.UTC(y, m, day));

// The nth weekday (0 = Sunday) of a month (0-based); n = -1 is the last one.
function nthWeekday(y: number, m: number, weekday: number, n: number): string {
  if (n > 0) {
    const first = utc(y, m, 1).getUTCDay();
    return ymd(utc(y, m, 1 + ((weekday - first + 7) % 7) + 7 * (n - 1)));
  }
  const last = utc(y, m + 1, 0);
  return ymd(utc(y, m, last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7)));
}

// Federal Reserve holidays. A holiday on a Sunday is kept on the Monday after;
// on a Saturday the banks stay open the Friday before, so nothing moves.
export function bankHolidays(y: number): Set<string> {
  const fixed = [[0, 1], [5, 19], [6, 4], [10, 11], [11, 25]].map(([m, d]) => {
    const date = utc(y, m, d);
    return date.getUTCDay() === 0 ? ymd(utc(y, m, d + 1)) : ymd(date);
  });
  return new Set([
    ...fixed,
    nthWeekday(y, 0, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(y, 1, 1, 3), // Presidents Day
    nthWeekday(y, 4, 1, -1), // Memorial Day
    nthWeekday(y, 8, 1, 1), // Labor Day
    nthWeekday(y, 9, 1, 2), // Columbus Day
    nthWeekday(y, 10, 4, 4), // Thanksgiving
  ]);
}

export function isBusinessDay(date: string): boolean {
  const d = new Date(`${date}T00:00:00Z`);
  const wd = d.getUTCDay();
  return wd !== 0 && wd !== 6 && !bankHolidays(d.getUTCFullYear()).has(date);
}

// The date itself if it is a business day, otherwise the next one.
export function nextBusinessDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  for (let i = 0; i < 10 && !isBusinessDay(ymd(d)); i += 1) d.setUTCDate(d.getUTCDate() + 1);
  return ymd(d);
}
