import { addDays, format, parseISO } from 'date-fns';

// How many weeks ahead the Cash Flow tab shows. The choice is remembered in this browser
// and the Excel export uses the same number.
export const WEEKS_AHEAD_OPTIONS = [8, 13, 17, 26, 52, 78, 104];
const WEEKS_AHEAD_KEY = 'payables.cashFlow.weeksAhead';
export function readWeeksAhead() {
  try {
    const n = Number(window.localStorage.getItem(WEEKS_AHEAD_KEY));
    return WEEKS_AHEAD_OPTIONS.includes(n) ? n : 13;
  } catch {
    return 13;
  }
}
export function saveWeeksAhead(n) {
  try { window.localStorage.setItem(WEEKS_AHEAD_KEY, String(n)); } catch { /* private mode */ }
}
export const weeksAheadLabel = (n) => (n >= 52 ? `${n} (${Math.round(n / 4.33)} months)` : String(n));

// Weeks for the Excel export. Data is fetched from the opening-balance week (up to 100 weeks
// back, like the Cash Flow tab) so the running balance is right. The sheets show weeks from
// the opening-balance week, or at most 26 weeks back, through the Cash Flow tab's weeks ahead.
export function exportRange(today, startingCashWeek, weeksAhead = 13) {
  const iso = (x) => format(x, 'yyyy-MM-dd');
  const d = parseISO(today);
  const currentWeek = addDays(d, -d.getDay());
  const back = (weeks) => iso(addDays(currentWeek, -7 * weeks));
  const to = iso(addDays(currentWeek, 7 * weeksAhead));
  if (!startingCashWeek || startingCashWeek >= back(4)) return { from: back(4), showFrom: back(4), to };
  const from = startingCashWeek < back(100) ? back(100) : startingCashWeek;
  const showFrom = startingCashWeek < back(26) ? back(26) : startingCashWeek;
  return { from, showFrom, to };
}
