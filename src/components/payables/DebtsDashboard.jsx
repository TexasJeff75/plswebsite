import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { payablesService } from '../../services/payablesService';
import { money } from './format';
import { paymentsByMonth, schedule } from './debtMath';

// Debts tab: everything the business owes and pays back each month.
// Debts outside BILL (bank loans, cards, loans from people) are kept in ap_debts and
// edited here. Loan plans made from BILL invoices come from the Pay Plan tab.

const KIND_LABEL = { loan: 'Loan', card: 'Credit card', line: 'Line of credit', other: 'Other' };
const niceDate = (d) => (d ? format(parseISO(d), 'MMM d, yyyy') : '');
const monthLabel = (k) => format(parseISO(`${k}-01`), 'MMM yyyy');
const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
};
const todayIso = () => format(new Date(), 'yyyy-MM-dd');
const EMPTY = { id: null, name: '', lender: '', kind: 'loan', balance: '', balance_as_of: todayIso(), apr: '', payment: '', payment_day: '', payoff_date: '', original_amount: '', notes: '', in_cash_flow: true };

function Kpi({ title, value, note }) {
  return (
    <div className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
      <p className="text-xs font-medium uppercase tracking-wider text-slate-400">{title}</p>
      <p className="mt-2 text-2xl font-bold tabular-nums text-white">{value}</p>
      {note && <p className="mt-1 text-xs text-slate-500">{note}</p>}
    </div>
  );
}

function DebtForm({ initial, onClose, onSaved }) {
  const [f, setF] = useState(initial);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  async function save(e) {
    e.preventDefault();
    setError('');
    if (!f.name.trim()) return setError('Enter a name.');
    if (f.balance === '' || Number(f.balance) < 0) return setError('Enter the balance owed.');
    if (!f.balance_as_of) return setError('Enter the date of the balance.');
    if (f.payment_day !== '' && (Number(f.payment_day) < 1 || Number(f.payment_day) > 31)) return setError('Pay day must be 1 to 31.');
    setSaving(true);
    try {
      const id = await payablesService.saveDebt(f);
      // New debts start counted on Cash Flow; save the switch only when it changes.
      const on = f.in_cash_flow !== false;
      const was = f.id ? initial.in_cash_flow !== false : true;
      if (on !== was) await payablesService.setDebtCashFlow(id || f.id, on);
      onSaved();
    } catch (err) {
      setError(err.message || 'Could not save.');
      setSaving(false);
    }
  }

  const input = 'mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white focus:border-teal-400 focus:outline-none';
  const label = 'block text-xs font-medium text-slate-400';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4" onClick={onClose}>
      <form onSubmit={save} onClick={(e) => e.stopPropagation()} className="w-full max-w-lg space-y-3 rounded-xl border border-slate-700 bg-slate-800 p-5">
        <h3 className="text-lg font-semibold text-white">{f.id ? 'Edit debt' : 'Add a debt'}</h3>
        <div className="grid grid-cols-2 gap-3">
          <label className={label}>Name<input className={input} value={f.name} onChange={set('name')} placeholder="TrustMark Loan" /></label>
          <label className={label}>Lender<input className={input} value={f.lender} onChange={set('lender')} placeholder="TrustMark Bank" /></label>
          <label className={label}>Type
            <select className={input} value={f.kind} onChange={set('kind')}>
              {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label className={label}>Yearly rate (%)<input className={input} type="number" step="0.01" min="0" value={f.apr} onChange={set('apr')} placeholder="0" /></label>
          <label className={label}>Balance owed<input className={input} type="number" step="0.01" min="0" value={f.balance} onChange={set('balance')} /></label>
          <label className={label}>Balance as of<input className={input} type="date" value={f.balance_as_of} onChange={set('balance_as_of')} /></label>
          <label className={label}>Monthly payment<input className={input} type="number" step="0.01" min="0" value={f.payment} onChange={set('payment')} /></label>
          <label className={label}>Pay day of the month<input className={input} type="number" min="1" max="31" value={f.payment_day} onChange={set('payment_day')} placeholder="15" /></label>
          <label className={label}>Payoff date (if the lender gives one)<input className={input} type="date" value={f.payoff_date || ''} onChange={set('payoff_date')} /></label>
          <label className={label}>Amount first borrowed<input className={input} type="number" step="0.01" min="0" value={f.original_amount} onChange={set('original_amount')} /></label>
        </div>
        <label className={label}>Notes<input className={input} value={f.notes} onChange={set('notes')} /></label>
        <label className="flex items-start gap-2 text-sm text-slate-200">
          <input type="checkbox" className="mt-1" checked={f.in_cash_flow !== false} onChange={(e) => setF((p) => ({ ...p, in_cash_flow: e.target.checked }))} />
          <span>Count the payments on Cash Flow
            <span className="block text-xs text-slate-500">Turn this off if the payment already has its own line on Cash Flow, so it isn&apos;t counted twice.</span>
          </span>
        </label>
        <p className="text-xs text-slate-500">The balance is moved forward each month by the payment and the interest, so it only needs updating now and then, for example from a statement.</p>
        {error && <p className="text-sm text-red-300">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-600 px-4 py-2 text-sm text-slate-200 hover:bg-slate-700">Cancel</button>
          <button type="submit" disabled={saving} className="rounded-lg bg-teal-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-teal-400 disabled:opacity-50">{saving ? 'Saving...' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}

export default function DebtsDashboard() {
  const [debts, setDebts] = useState(null);
  const [loans, setLoans] = useState([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const today = todayIso();

  const load = useCallback(async () => {
    setError('');
    try {
      const [d, l] = await Promise.all([payablesService.getDebts(), payablesService.getLoans().catch(() => [])]);
      setDebts(d);
      setLoans(l);
    } catch (err) {
      setError(err.message || 'Could not load debts.');
      setDebts([]);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => {
    const out = (debts || []).filter((d) => d.active !== false).map((d) => {
      const s = schedule(d, today);
      return {
        key: d.id, debt: d, name: d.name, lender: d.lender, kind: KIND_LABEL[d.kind] || d.kind, apr: Number(d.apr) || 0,
        owed: s.balance, payment: Number(d.payment) || 0, day: d.payment_day, payoff: s.payoff, interestLeft: s.interestLeft,
        left: s.payments.length, neverPaysOff: s.neverPaysOff, payments: s.payments,
        note: `Balance ${money(d.balance, { cents: true })} on ${niceDate(d.balance_as_of)}`,
      };
    });
    for (const l of loans) {
      const future = (l.schedule || []).filter((p) => p.pay_date >= today).map((p) => ({ date: p.pay_date, amount: Number(p.payment) || 0 }));
      out.push({
        key: `loan-${l.id}`, debt: null, name: l.name, lender: 'Loan plan (Pay Plan tab)', kind: 'Loan plan', apr: Number(l.annual_rate) || 0,
        owed: Number(l.still_owed) || 0, payment: Number(l.payment) || 0, day: null, payoff: l.payoff_date, interestLeft: Number(l.interest_left) || 0,
        left: future.length, neverPaysOff: false, payments: future, note: 'Made from BILL invoices; edit it on the Pay Plan tab',
      });
    }
    return out.sort((a, b) => b.owed - a.owed);
  }, [debts, loans, today]);

  const totals = useMemo(() => {
    const owed = rows.reduce((t, r) => t + r.owed, 0);
    const monthly = rows.filter((r) => r.owed > 0).reduce((t, r) => t + r.payment, 0);
    const interest = rows.reduce((t, r) => t + r.interestLeft, 0);
    const next = rows.filter((r) => r.owed > 0 && r.payoff).sort((a, b) => a.payoff.localeCompare(b.payoff))[0];
    return { owed, monthly, interest, next };
  }, [rows]);
  const byMonth = useMemo(() => paymentsByMonth(rows.map((r) => r.payments), today, 12), [rows, today]);

  async function remove(d) {
    if (!window.confirm(`Remove ${d.name} from the Debts tab?`)) return;
    try {
      await payablesService.deleteDebt(d.id);
      load();
    } catch (err) {
      alert(err.message || 'Could not remove it.');
    }
  }

  if (debts === null) return <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div>;

  return (
    <div className="space-y-6">
      {error && <p className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">{error}</p>}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi title="Total owed today" value={money(totals.owed)} note={`${rows.filter((r) => r.owed > 0).length} debts`} />
        <Kpi title="Monthly payments" value={money(totals.monthly)} note="Usual payment of each debt" />
        <Kpi title="Interest still to pay" value={money(totals.interest)} note="If each debt is paid as planned" />
        <Kpi title="Next paid off" value={totals.next ? niceDate(totals.next.payoff) : '·'} note={totals.next ? totals.next.name : 'No payoff dates yet'} />
      </div>

      <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-white">Debts</h3>
            <p className="text-xs text-slate-500">Balances move forward each month by the payment and interest. Update a balance from a statement with Edit.</p>
          </div>
          <button type="button" onClick={() => setEditing({ ...EMPTY, balance_as_of: today })}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-600 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700">
            <Plus className="h-3.5 w-3.5" />Add a debt
          </button>
        </div>
        {!rows.length ? <p className="text-sm text-slate-500">No debts yet.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="py-1.5 pr-3">Debt</th><th className="py-1.5 pr-3 text-right">Owed today</th><th className="py-1.5 pr-3 text-right">Rate</th>
                  <th className="py-1.5 pr-3 text-right">Monthly</th><th className="py-1.5 pr-3 text-right">Payments left</th><th className="py-1.5 pr-3">Paid off</th>
                  <th className="py-1.5 pr-3 text-right">Interest left</th><th className="py-1.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800 text-slate-200">
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td className="py-2 pr-3">
                      <p className="font-medium text-white">{r.name}</p>
                      <p className="text-xs text-slate-500">{[r.kind, r.lender].filter(Boolean).join(' · ')}{r.day ? ` · pays on the ${ordinal(r.day)}` : ''}{r.debt?.in_cash_flow === false ? ' · own line on Cash Flow' : ''}</p>
                      <p className="text-xs text-slate-500">{r.note}</p>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{money(r.owed, { cents: true })}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-400">{r.apr ? `${r.apr.toFixed(2)}%` : 'None'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{r.payment ? money(r.payment, { cents: true }) : '·'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-400">{r.owed > 0 ? r.left || '·' : 'Paid'}</td>
                    <td className="whitespace-nowrap py-2 pr-3">
                      {r.neverPaysOff ? <span className="text-red-300">Never at this payment</span> : niceDate(r.payoff) || <span className="text-slate-500">Add a payment</span>}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-400">{money(r.interestLeft, { cents: true })}</td>
                    <td className="py-2 text-right">
                      {r.debt && (
                        <div className="inline-flex gap-1">
                          <button type="button" title="Edit" onClick={() => setEditing({ ...EMPTY, ...Object.fromEntries(Object.entries(r.debt).map(([k, v]) => [k, v ?? ''])) })}
                            className="rounded p-1.5 text-slate-300 hover:bg-slate-700 hover:text-white"><Pencil className="h-4 w-4" /></button>
                          <button type="button" title="Remove" onClick={() => remove(r.debt)}
                            className="rounded p-1.5 text-slate-300 hover:bg-slate-700 hover:text-red-300"><Trash2 className="h-4 w-4" /></button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t border-slate-600 font-semibold text-white">
                <tr>
                  <td className="py-2 pr-3">Total</td><td className="py-2 pr-3 text-right tabular-nums">{money(totals.owed, { cents: true })}</td><td />
                  <td className="py-2 pr-3 text-right tabular-nums">{money(totals.monthly, { cents: true })}</td><td /><td />
                  <td className="py-2 pr-3 text-right tabular-nums">{money(totals.interest, { cents: true })}</td><td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>

      <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
        <h3 className="text-base font-semibold text-white">Debt payments by month</h3>
        <p className="mb-3 mt-0.5 text-xs text-slate-500">What all debts together will take each month for the next 12 months, as each is paid down.</p>
        <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-3 lg:grid-cols-4">
          {byMonth.map((m) => (
            <div key={m.month} className="flex justify-between gap-3">
              <span className="text-slate-400">{monthLabel(m.month)}</span>
              <span className="tabular-nums text-white">{money(m.total)}</span>
            </div>
          ))}
        </div>
      </section>

      {editing && <DebtForm initial={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}
