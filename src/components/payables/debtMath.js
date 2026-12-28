// Debt math for the Debts tab. Plain functions, no React, so they can be tested.
// Dates are 'YYYY-MM-DD' strings; all math is in whole cents' worth of dollars.

const round2 = (n) => Math.round(n * 100) / 100;

function isoDay(y, m, day) {
  // m is 0-based. A day past the month's end becomes its last day.
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last))).toISOString().slice(0, 10);
}

// Payment dates after `after` (not on it), up to and including `until`, on `day` of each month.
export function paymentDates(after, until, day, max = 600) {
  if (!day) return [];
  const out = [];
  const [y0, m0] = after.split('-').map(Number);
  for (let i = 0; out.length < max && i < max + 2; i += 1) {
    const d = isoDay(y0, m0 - 1 + i, day);
    if (d <= after) continue;
    if (until && d > until) break;
    out.push(d);
  }
  return out;
}

// One month of interest at `apr` percent a year, then the payment.
function step(balance, apr, payment) {
  const interest = round2(balance * (Number(apr) || 0) / 1200);
  const pay = Math.min(payment, round2(balance + interest));
  return { interest, pay, balance: round2(balance + interest - pay) };
}

// The balance today: the saved balance, less the payments due since its date.
export function balanceToday(debt, today) {
  let bal = Number(debt.balance) || 0;
  const payment = Number(debt.payment) || 0;
  if (!payment || !debt.payment_day || !debt.balance_as_of) return round2(bal);
  for (const _d of paymentDates(debt.balance_as_of, today, debt.payment_day)) {
    if (bal <= 0) break;
    bal = step(bal, debt.apr, payment).balance;
  }
  return round2(Math.max(0, bal));
}

// Payments from today on, until the debt is paid off (at most 50 years).
// Returns { balance, payments: [{date, amount, interest}], payoff, interestLeft, neverPaysOff }.
export function schedule(debt, today) {
  const start = balanceToday(debt, today);
  const payment = Number(debt.payment) || 0;
  const out = { balance: start, payments: [], payoff: debt.payoff_date || null, interestLeft: 0, neverPaysOff: false };
  if (start <= 0) return { ...out, payoff: null };
  if (!payment || !debt.payment_day) return out;
  const firstInterest = round2(start * (Number(debt.apr) || 0) / 1200);
  if (payment <= firstInterest) return { ...out, neverPaysOff: true, payoff: null };
  let bal = start;
  for (const d of paymentDates(today, null, debt.payment_day, 600)) {
    // On the lender's payoff date the last payment clears whatever is left.
    const last = debt.payoff_date && d >= debt.payoff_date;
    const s = step(bal, debt.apr, last ? Number.MAX_SAFE_INTEGER : payment);
    out.payments.push({ date: d, amount: s.pay, interest: s.interest });
    out.interestLeft = round2(out.interestLeft + s.interest);
    bal = s.balance;
    if (bal <= 0 || last) break;
  }
  if (!debt.payoff_date) out.payoff = out.payments.length ? out.payments[out.payments.length - 1].date : null;
  return out;
}

// Adds up payments by month ('YYYY-MM') for the next `months` months.
export function paymentsByMonth(lists, today, months = 12) {
  const keys = [];
  const [y, m] = today.split('-').map(Number);
  for (let i = 0; i < months; i += 1) {
    const d = new Date(Date.UTC(y, m - 1 + i, 1));
    keys.push(d.toISOString().slice(0, 7));
  }
  const totals = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const list of lists) {
    for (const p of list) {
      const k = p.date.slice(0, 7);
      if (k in totals) totals[k] = round2(totals[k] + p.amount);
    }
  }
  return keys.map((k) => ({ month: k, total: totals[k] }));
}
