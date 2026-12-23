import React, { useMemo, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { ChevronDown, ChevronRight, Landmark, Pencil, Plus, Trash2 } from 'lucide-react';
import { payablesService } from '../../services/payablesService';
import { money } from './format';

const niceDate = (d) => (d ? format(parseISO(d), 'MMM d, yyyy') : '');
const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
};
const listDays = (days) => {
  const parts = days.map((d) => (d === 31 ? 'last day' : ordinal(d)));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
};
const parseDays = (text) => [...new Set(String(text).split(/[\s,;]+/).filter(Boolean).map(Number))].sort((a, b) => a - b);
const cents = (n) => Math.round(n * 100) / 100;
const isoDay = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// What is left to spread out on a bill: still owed, less payments already scheduled in BILL.
export function leftToPlan(bill) {
  const lockedScheduled = (bill.plan?.installments || [])
    .filter((i) => i.matched_payment_id && i.status === 'scheduled')
    .reduce((s, i) => s + (Number(i.amount) || 0), 0);
  return cents(Math.max((Number(bill.due_amount) || 0) + (Number(bill.scheduled_amount) || 0) - lockedScheduled, 0));
}

// Same schedule as the database: the pay days of each month from the start date,
// equal payments, interest on the balance left. Used for the preview only.
export function loanPreview({ principal, start, months, days, rate }) {
  const count = months * days.length;
  if (!(principal > 0) || !start || !count) return null;
  const [y0, m0] = start.split('-').map(Number);
  const dates = [];
  for (let m = 0; dates.length < count && m < months + 3; m += 1) {
    const y = y0 + Math.floor((m0 - 1 + m) / 12);
    const mon = (m0 - 1 + m) % 12;
    const last = new Date(Date.UTC(y, mon + 1, 0)).getUTCDate();
    const inMonth = [...new Set(days.map((d) => Math.min(d, last)))].sort((a, b) => a - b);
    for (const d of inMonth) {
      const iso = isoDay(y, mon, d);
      if (iso >= start && dates.length < count) dates.push(iso);
    }
  }
  const i = (rate || 0) / 100 / (12 * days.length);
  const payment = i === 0 ? cents(principal / count) : cents((principal * i) / (1 - (1 + i) ** -count));
  let bal = principal;
  let interest = 0;
  let last = payment;
  dates.forEach((d, n) => {
    const int = cents(bal * i);
    const prin = n === dates.length - 1 ? bal : Math.min(Math.max(payment - int, 0), bal);
    bal = cents(bal - prin);
    interest += int;
    last = cents(prin + int);
  });
  return { count: dates.length, first: dates[0], payoff: dates[dates.length - 1], payment, last, interest: cents(interest) };
}

export function LoanDialog({ loan, bills, vendorId: initialVendor, today, onClose, onSaved }) {
  const vendors = useMemo(() => {
    const m = new Map();
    for (const b of bills) {
      if (b.vendor_id && leftToPlan(b) > 0) m.set(b.vendor_id, b.vendor_name);
    }
    if (loan) m.set(loan.vendor_id, loan.vendor_name);
    return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [bills, loan]);

  const [vendorId, setVendorId] = useState(loan?.vendor_id || initialVendor || '');
  const vendorBills = useMemo(() => bills
    .filter((b) => b.vendor_id === vendorId && (leftToPlan(b) > 0 || loan?.bill_ids?.includes(b.id)))
    .filter((b) => !b.loan || b.loan.id === loan?.id)
    .sort((a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999')), [bills, vendorId, loan]);
  const otherLoanCount = bills.filter((b) => b.vendor_id === vendorId && b.loan && b.loan.id !== loan?.id).length;

  const [picked, setPicked] = useState(() => new Set(loan ? loan.bill_ids : []));
  const [touched, setTouched] = useState(!!loan);
  const shownPicked = touched ? picked : new Set(vendorBills.map((b) => b.id));
  const firstOfNextMonth = today ? (() => { const [y, m] = today.split('-').map(Number); return isoDay(y + Math.floor(m / 12), m % 12, 1); })() : '';
  const [form, setForm] = useState({
    name: loan?.name || '',
    start: loan ? (loan.start_date < today ? firstOfNextMonth : loan.start_date) : firstOfNextMonth,
    months: String(loan?.months || 24),
    days: loan?.days_of_month?.join(', ') || '1',
    rate: String(Number(loan?.annual_rate || 0)),
    notes: loan?.notes || '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  const chosen = vendorBills.filter((b) => shownPicked.has(b.id));
  const principal = cents(chosen.reduce((s, b) => s + leftToPlan(b), 0));
  const months = Number(form.months);
  const days = parseDays(form.days);
  const rate = Number(String(form.rate).replace(/[%\s]/g, ''));
  const daysOk = days.length >= 1 && days.length <= 4 && days.every((d) => Number.isInteger(d) && d >= 1 && d <= 31);
  const preview = daysOk && Number.isInteger(months) && months >= 1 && months <= 120 && rate >= 0 && rate <= 50
    ? loanPreview({ principal, start: form.start, months, days, rate }) : null;

  function toggle(id) {
    const next = new Set(shownPicked);
    if (next.has(id)) next.delete(id); else next.add(id);
    setPicked(next);
    setTouched(true);
  }

  async function save() {
    setError('');
    if (!vendorId) return setError('Pick a vendor');
    if (!chosen.length) return setError('Pick at least one invoice');
    if (!(principal > 0)) return setError('Nothing is left to plan on these invoices');
    if (!form.start || (today && form.start < today)) return setError('Pick a start date of today or later');
    if (!Number.isInteger(months) || months < 1 || months > 120) return setError('Enter 1 to 120 months');
    if (!daysOk) return setError('Enter 1 to 4 pay days from 1 to 31, for example 1 or 1, 15');
    if (!(rate >= 0 && rate <= 50)) return setError('Enter an interest rate from 0 to 50');
    setBusy(true);
    try {
      const result = await payablesService.saveLoan({
        // Paid-off invoices of the loan drop out of the list above but stay in the loan.
        id: loan?.id, vendorId, billIds: [...new Set([...chosen.map((b) => b.id), ...(loan?.bill_ids || []).filter((id) => !vendorBills.some((b) => b.id === id))])],
        startDate: form.start, months,
        daysOfMonth: days, annualRate: rate, name: form.name, notes: form.notes, today,
      });
      onSaved(result);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  const field = 'mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white focus:border-teal-500 focus:outline-none [color-scheme:dark]';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4" onClick={onClose}>
      <div role="dialog" aria-label={loan ? 'Edit loan plan' : 'Make a loan plan'} className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-5" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-base font-semibold text-white">{loan ? 'Edit loan plan' : 'Make a loan plan'}</h3>
        <p className="mt-1 text-sm text-slate-400">
          Package a vendor&apos;s open invoices into one repayment schedule. Each payment pays down the invoices oldest first,
          and each invoice gets an ordinary pay plan, so the Calendar, Cash Flow and releasing to BILL work as usual.
          Payments already scheduled or paid in BILL are kept.
        </p>

        <label className="mt-4 block text-sm text-slate-300">Vendor
          <select value={vendorId} disabled={!!loan} onChange={(e) => { setVendorId(e.target.value); setPicked(new Set()); setTouched(false); }} className={field}>
            <option value="">Pick a vendor</option>
            {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </label>

        {vendorId && (
          <div className="mt-3">
            <p className="text-sm text-slate-300">Invoices in the loan</p>
            <div className="mt-1 max-h-56 overflow-y-auto rounded-lg border border-slate-700">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-800 text-left text-xs uppercase tracking-wider text-slate-400">
                  <tr><th className="w-8 px-3 py-2" /><th className="px-3 py-2">Invoice</th><th className="px-3 py-2">Due</th><th className="px-3 py-2 text-right">Left to plan</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-800 text-slate-200">
                  {vendorBills.map((b) => (
                    <tr key={b.id}>
                      <td className="px-3 py-1.5">
                        <input type="checkbox" aria-label={`Include ${b.invoice_number || 'invoice'}`} checked={shownPicked.has(b.id)} onChange={() => toggle(b.id)}
                          className="h-4 w-4 rounded border-slate-500 bg-slate-900 accent-teal-500" />
                      </td>
                      <td className="px-3 py-1.5">
                        {b.invoice_number || 'No invoice #'}
                        {loan && !loan.bill_ids.includes(b.id) && <span className="ml-2 rounded-full bg-sky-500/15 px-2 py-0.5 text-xs text-sky-300">New</span>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-1.5">{niceDate(b.due_date)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{money(leftToPlan(b), { cents: true })}</td>
                    </tr>
                  ))}
                  {!vendorBills.length && <tr><td colSpan={4} className="px-3 py-4 text-center text-slate-500">No open invoices for this vendor.</td></tr>}
                </tbody>
              </table>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {chosen.length} of {vendorBills.length} invoices · {money(principal, { cents: true })} to spread out.
              {otherLoanCount > 0 && ` ${otherLoanCount} more ${otherLoanCount === 1 ? 'is' : 'are'} in another loan.`}
            </p>
          </div>
        )}

        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <label className="block text-sm text-slate-300">First payment on or after
            <input type="date" value={form.start} min={today || undefined} onChange={set('start')} className={field} />
          </label>
          <label className="block text-sm text-slate-300">Months
            <input value={form.months} onChange={set('months')} inputMode="numeric" className={field} />
          </label>
          <label className="block text-sm text-slate-300">Pay days
            <input value={form.days} onChange={set('days')} placeholder="1 or 1, 15" className={field} />
          </label>
          <label className="block text-sm text-slate-300">Yearly interest %
            <input value={form.rate} onChange={set('rate')} inputMode="decimal" className={field} />
          </label>
        </div>
        <p className="mt-1 text-xs text-slate-500">Pay days are days of the month; use 31 for the last day. Use 0% for no interest.</p>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="block text-sm text-slate-300">Name (optional)
            <input value={form.name} onChange={set('name')} maxLength={80} placeholder={vendors.find((v) => v.id === vendorId)?.name ? `${vendors.find((v) => v.id === vendorId).name} loan` : 'Loan'} className={field} />
          </label>
          <label className="block text-sm text-slate-300">Note (optional)
            <input value={form.notes} onChange={set('notes')} maxLength={200} className={field} />
          </label>
        </div>

        {preview && (
          <div className="mt-3 rounded-lg bg-indigo-500/10 px-3 py-2 text-sm text-indigo-100">
            {preview.count} payments of {money(preview.payment, { cents: true })}
            {` on the ${listDays(days)} of each month`},
            from {niceDate(preview.first)} to {niceDate(preview.payoff)}.
            {Math.abs(preview.last - preview.payment) >= 0.01 && ` The last one is ${money(preview.last, { cents: true })}.`}
            {preview.interest > 0 ? ` Interest: ${money(preview.interest, { cents: true })} in all.` : ' No interest.'}
          </div>
        )}
        {loan && <p className="mt-2 text-xs text-amber-200/80">Saving replaces the loan&apos;s planned payments that are not in BILL yet with a new schedule for what is left.</p>}
        {error && <p className="mt-2 text-sm text-red-300">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-300 hover:bg-slate-800">Cancel</button>
          <button type="button" disabled={busy || !preview || !chosen.length} onClick={save}
            className="rounded-lg bg-teal-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-teal-400 disabled:opacity-50">{busy ? 'Saving…' : loan ? 'Save loan' : 'Make loan plan'}</button>
        </div>
      </div>
    </div>
  );
}

// The Loans section on the Pay Plan tab.
export function LoanList({ loans, onAdd, onEdit, onDelete }) {
  const [open, setOpen] = useState(null);
  return (
    <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold text-white"><Landmark className="h-4 w-4 text-indigo-300" />Loans</h3>
          <p className="text-xs text-slate-500">A vendor&apos;s invoices packaged into one repayment schedule.</p>
        </div>
        <button type="button" onClick={onAdd}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-600 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700">
          <Plus className="h-3.5 w-3.5" />Make a loan plan
        </button>
      </div>
      {!loans.length && <p className="text-sm text-slate-500">No loans yet.</p>}
      <div className="space-y-3">
        {loans.map((l) => {
          const pct = Number(l.original_principal) > 0 ? Math.min(100, (Number(l.paid) / Number(l.original_principal)) * 100) : 0;
          const isOpen = open === l.id;
          return (
            <div key={l.id} className="rounded-lg border border-indigo-500/30 bg-indigo-500/5 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-medium text-white">{l.name}</p>
                  <p className="text-xs text-slate-400">
                    {l.bill_ids.length} {l.bill_ids.length === 1 ? 'invoice' : 'invoices'} · {l.payments} payments of {money(l.payment, { cents: true })} on the {listDays(l.days_of_month)} of each month
                    {Number(l.annual_rate) > 0 ? ` · ${Number(l.annual_rate)}% interest` : ' · no interest'}
                    {l.notes ? ` · ${l.notes}` : ''}
                  </p>
                </div>
                <div className="flex gap-1">
                  <button type="button" onClick={() => onEdit(l)} title="Edit loan" className="rounded p-1.5 text-slate-300 hover:bg-slate-700 hover:text-white"><Pencil className="h-4 w-4" /></button>
                  <button type="button" onClick={() => onDelete(l)} title="Remove loan" className="rounded p-1.5 text-slate-300 hover:bg-slate-700 hover:text-red-300"><Trash2 className="h-4 w-4" /></button>
                </div>
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-2 text-sm sm:grid-cols-5">
                <div><dt className="text-xs text-slate-500">Loan total</dt><dd className="tabular-nums text-slate-200">{money(l.original_principal, { cents: true })}</dd></div>
                <div><dt className="text-xs text-slate-500">Paid</dt><dd className="tabular-nums text-emerald-300">{money(l.paid, { cents: true })}</dd></div>
                <div><dt className="text-xs text-slate-500">Still owed</dt><dd className="tabular-nums text-slate-200">{money(l.still_owed, { cents: true })}{Number(l.interest_left) > 0 && <span className="block text-xs text-slate-500">+ {money(l.interest_left, { cents: true })} interest</span>}</dd></div>
                <div><dt className="text-xs text-slate-500">Next payment</dt><dd className="tabular-nums text-slate-200">{l.next_date ? `${money(l.next_amount, { cents: true })} · ${niceDate(l.next_date)}` : '·'}</dd></div>
                <div><dt className="text-xs text-slate-500">Paid off</dt><dd className="text-slate-200">{niceDate(l.payoff_date)}</dd></div>
              </dl>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-700" aria-label={`${Math.round(pct)}% paid`}>
                <div className="h-full bg-emerald-400" style={{ width: `${pct}%` }} />
              </div>
              {Number(l.missed) > 0 && <p className="mt-2 text-xs text-red-300">{l.missed} planned {l.missed === 1 ? 'payment was' : 'payments were'} missed. See Needs attention above.</p>}
              <button type="button" onClick={() => setOpen(isOpen ? null : l.id)} className="mt-2 inline-flex items-center gap-1 text-xs text-indigo-300 hover:text-indigo-200">
                {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}Payment schedule
              </button>
              {isOpen && (
                <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-slate-700">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-slate-800 text-left uppercase tracking-wider text-slate-400">
                      <tr><th className="px-3 py-1.5">#</th><th className="px-3 py-1.5">Date</th><th className="px-3 py-1.5 text-right">Payment</th><th className="px-3 py-1.5 text-right">Principal</th><th className="px-3 py-1.5 text-right">Interest</th><th className="px-3 py-1.5 text-right">Balance after</th></tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800 tabular-nums text-slate-200">
                      {l.schedule.map((s) => (
                        <tr key={s.seq}>
                          <td className="px-3 py-1">{s.seq}</td><td className="px-3 py-1">{niceDate(s.pay_date)}</td>
                          <td className="px-3 py-1 text-right">{money(s.payment, { cents: true })}</td><td className="px-3 py-1 text-right">{money(s.principal, { cents: true })}</td>
                          <td className="px-3 py-1 text-right">{money(s.interest, { cents: true })}</td><td className="px-3 py-1 text-right">{money(s.balance, { cents: true })}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
