import { addDays, format, parseISO } from 'date-fns';

// Weeks for the Excel export. Data is fetched from the opening-balance week (up to 100 weeks
// back, like the Cash Flow tab) so the running balance is right. The sheets show weeks from
// the opening-balance week, or at most 26 weeks back, through 13 weeks ahead.
export function exportRange(today, startingCashWeek) {
  const iso = (x) => format(x, 'yyyy-MM-dd');
  const d = parseISO(today);
  const currentWeek = addDays(d, -d.getDay());
  const back = (weeks) => iso(addDays(currentWeek, -7 * weeks));
  const to = iso(addDays(currentWeek, 7 * 13));
  if (!startingCashWeek || startingCashWeek >= back(4)) return { from: back(4), showFrom: back(4), to };
  const from = startingCashWeek < back(100) ? back(100) : startingCashWeek;
  const showFrom = startingCashWeek < back(26) ? back(26) : startingCashWeek;
  return { from, showFrom, to };
}
