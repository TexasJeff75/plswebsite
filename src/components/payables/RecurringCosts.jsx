import React, { useEffect, useMemo, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { Pencil, Plus, Repeat, Trash2 } from 'lucide-react';
import { payablesService } from '../../services/payablesService';
import { money } from './format';

const FREQ_LABEL = { monthly: 'Monthly', weekly: 'Every week', biweekly: 'Every two weeks' };
const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
};
const niceDate = (d) => (d ? format(parseISO(d), 'MMM d, yyyy') : '');
const listDays = (days) => {
  const parts = days.map((d) => (d === 31 ? 'last day' : ordinal(d)));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
};
const parseDays = (text) => [...new Set(String(text).split(/[\s,;]+/).filter(Boolean).map(Number))].sort((a, b) => a - b);

// Plain-language summary, e.g. "$1,500.00 on the 1st and 15th of each month ($3,000.00 a month)".
export function describeRecurring(r) {
  const amount = Number(r.amount) || 0;
  if (r.frequency === 'monthly') {
    const days = r.days_of_month || [];
    if (!days.length) return '';
    if (days.length === 1) return `${money(amount, { cents: true })} on the ${listDays(days)} of each month`;
    return `${money(amount / days.length, { cents: true })} on the ${listDays(days)} of each month (${money(amount, { cents: true })} a month)`;
  }
  const start = r.start_date ? format(parseISO(r.start_date), 'EEEE') : '';
  return `${money(amount, { cents: true })} ${r.frequency === 'biweekly' ? 'every other' : 'every'} ${start}`;
}

export function RecurringDialog({ cost, vendorId, onClose, onSave }) {
  const [vendors, setVendors] = useState([]);
  const [form, setForm] = useState({
    vendorId: cost?.vendor_id || vendorId || '',
    amount: cost ? String(Number(cost.amount)) : '',
    frequency: cost?.frequency || 'monthly',
    days: cost?.days_of_month?.length ? cost.days_of_month.join(', ') : '1, 15',
    start: cost?.start_date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }),
    end: cost?.end_date || '',
    notes: cost?.notes || '',
    active: cost ? cost.active !== false : true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  useEffect(() => {
    payablesService.getFilterOptions().then((o) => setVendors(o?.vendors || [])).catch((err) => setError(err.message));
  }, []);

  const amount = Number(String(form.amount).replace(/[$,\s]/g, ''));
  const days = parseDays(form.days);
  const preview = amount > 0 ? describeRecurring({ amount, frequency: form.frequency, days_of_month: days, start_date: form.start }) : '';

  async function save() {
    setError('');
    if (!form.vendorId) return setError('Pick a vendor');
    if (!(amount > 0)) return setError('Enter an amount above zero');
    if (form.frequency === 'monthly' && (!days.length || days.length > 4 || days.some((d) => !Number.isInteger(d) || d < 1 || d > 31))) {
      return setError('Enter 1 to 4 pay days from 1 to 31, for example 1, 15');
    }
    if (!form.start) return setError('Pick a start date');
    setBusy(true);
    try {
      await onSave({
        id: cost?.id, vendorId: form.vendorId, amount, frequency: form.frequency,
        daysOfMonth: form.frequency === 'monthly' ? days : [], startDate: form.start, endDate: form.end || null,
        notes: form.notes, active: form.active,
      });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  const field = 'mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white focus:border-teal-500 focus:outline-none';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4" onClick={onClose}>
      <div role="dialog" aria-label={cost ? 'Edit recurring cost' : 'Add recurring cost'} className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-base font-semibold text-white">{cost ? 'Edit recurring cost' : 'Add a recurring cost'}</h3>
        <p className="mt-1 text-sm text-slate-400">A fixed cost that shows on the Cash Flow grid before any invoice is in BILL.</p>
        <label className="mt-4 block text-sm text-slate-300">Vendor
          <select value={form.vendorId} onChange={set('vendorId')} className={field}>
            <option value="">Pick a vendor</option>
            {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </label>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="block text-sm text-slate-300">How often
            <select value={form.frequency} onChange={set('frequency')} className={field}>
              <option value="monthly">Monthly</option>
              <option value="biweekly">Every two weeks</option>
              <option value="weekly">Every week</option>
            </select>
          </label>
          <label className="block text-sm text-slate-300">{form.frequency === 'monthly' ? 'Amount per month' : 'Amount per payment'}
            <input value={form.amount} onChange={set('amount')} inputMode="decimal" placeholder="3000" className={field} />
          </label>
        </div>
        {form.frequency === 'monthly' && (
          <label className="mt-3 block text-sm text-slate-300">Pay days of the month
            <input value={form.days} onChange={set('days')} placeholder="1, 15" className={field} />
            <span className="mt-1 block text-xs text-slate-500">Up to 4 days. The monthly amount is split evenly. Use 31 for the last day of the month.</span>
          </label>
        )}
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="block text-sm text-slate-300">{form.frequency === 'monthly' ? 'Starts' : 'First payment'}
            <input type="date" value={form.start} onChange={set('start')} className={field} />
          </label>
          <label className="block text-sm text-slate-300">Ends (optional)
            <input type="date" value={form.end} onChange={set('end')} className={field} />
          </label>
        </div>
        <label className="mt-3 block text-sm text-slate-300">Note (optional)
          <input value={form.notes} onChange={set('notes')} maxLength={200} className={field} />
        </label>
        {cost && (
          <label className="mt-3 flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" checked={form.active} onChange={set('active')} /> Active (show it on the grid)
          </label>
        )}
        {preview && <p className="mt-3 rounded-lg bg-pink-500/10 px-3 py-2 text-sm text-pink-200">{preview}</p>}
        {error && <p className="mt-2 text-sm text-red-300">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-300 hover:bg-slate-800">Cancel</button>
          <button type="button" disabled={busy} onClick={save}
            className="rounded-lg bg-teal-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-teal-400 disabled:opacity-50">{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
}

// The list of recurring costs, under the Cash Flow grid.
export function RecurringList({ costs, onAdd, onEdit, onDelete }) {
  const sorted = useMemo(() => costs || [], [costs]);
  const monthly = sorted.filter((r) => r.active).reduce((s, r) => {
    const a = Number(r.amount) || 0;
    if (r.frequency === 'monthly') return s + a;
    return s + (a * 52) / (r.frequency === 'biweekly' ? 2 : 1) / 12;
  }, 0);
  return (
    <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold text-white"><Repeat className="h-4 w-4 text-pink-300" />Recurring costs</h3>
          <p className="text-xs text-slate-400">
            Fixed costs forecast before invoices arrive. They show in the vendor&apos;s own row (dashed pink), next to any real amounts, and count in the People or Vendors line, so they lower the ending balance. When a real invoice is planned, scheduled or paid for that vendor in the same week, it uses up the forecast first, and only what is left shows as pink.
          </p>
        </div>
        <button type="button" onClick={onAdd}
          className="inline-flex items-center gap-1 rounded-lg bg-teal-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-teal-400">
          <Plus className="h-3.5 w-3.5" />Add recurring cost
        </button>
      </div>
      {sorted.length ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-400">
              <tr>
                <th className="py-1.5 pr-3 font-medium">Vendor</th>
                <th className="py-1.5 pr-3 font-medium">Schedule</th>
                <th className="py-1.5 pr-3 font-medium">Dates</th>
                <th className="py-1.5 pr-3 font-medium">Note</th>
                <th className="py-1.5" />
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => (
                <tr key={r.id} className={`border-t border-slate-700/60 ${r.active ? '' : 'opacity-50'}`}>
                  <td className="py-1.5 pr-3 text-slate-200">
                    {r.vendor_name}
                    {r.group === 'people' && <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs text-emerald-300">People</span>}
                    {!r.active && <span className="ml-2 text-xs text-slate-400">(paused)</span>}
                  </td>
                  <td className="py-1.5 pr-3 text-slate-300">{FREQ_LABEL[r.frequency]}: {describeRecurring(r)}</td>
                  <td className="py-1.5 pr-3 text-slate-400">From {niceDate(r.start_date)}{r.end_date ? ` to ${niceDate(r.end_date)}` : ''}</td>
                  <td className="py-1.5 pr-3 text-slate-400">{r.notes}</td>
                  <td className="py-1.5 text-right whitespace-nowrap">
                    <button type="button" onClick={() => onEdit(r)} title="Edit" aria-label={`Edit recurring cost for ${r.vendor_name}`} className="rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-white"><Pencil className="h-3.5 w-3.5" /></button>
                    <button type="button" onClick={() => onDelete(r)} title="Delete" aria-label={`Delete recurring cost for ${r.vendor_name}`} className="rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-red-300"><Trash2 className="h-3.5 w-3.5" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-400">About {money(monthly)} a month in active recurring costs.</p>
        </div>
      ) : (
        <p className="mt-3 text-sm text-slate-400">None yet. Add one for anyone you pay a fixed amount, for example $3,000 a month split on the 1st and 15th.</p>
      )}
    </section>
  );
}
