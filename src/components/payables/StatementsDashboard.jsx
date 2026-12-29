import React, { useEffect, useMemo, useState } from 'react';
import { format, parseISO, startOfYear } from 'date-fns';
import { ArrowLeft, ExternalLink, FileSpreadsheet, Loader2, Printer, Search } from 'lucide-react';
import { payablesService } from '../../services/payablesService';
import { billUrl, money } from './format';
import { buildStatement, vendorSummaries } from './statements';

const COMPANY = 'Proximity Lab Services';
const iso = (d) => format(d, 'yyyy-MM-dd');
const day = (d) => (d ? format(parseISO(d), 'MMM d, yyyy') : '');
const cents = (n) => money(n, { cents: true });
const KIND = { invoice: 'Invoice', payment: 'Payment', credit: 'Credit' };
const KIND_STYLE = { invoice: 'text-slate-200', payment: 'text-teal-300', credit: 'text-sky-300' };

const RANGES = [
  { id: 'all', label: 'All activity', from: () => '' },
  { id: 'ytd', label: 'This year', from: () => iso(startOfYear(new Date())) },
  { id: '90', label: 'Last 90 days', from: () => iso(new Date(Date.now() - 90 * 864e5)) },
  { id: 'custom', label: 'Pick dates', from: null },
];

function Kpi({ title, value, tone = 'text-white' }) {
  return (
    <div className="rounded-lg border border-slate-700 bg-slate-800/50 px-4 py-3">
      <p className="text-xs text-slate-400">{title}</p>
      <p className={`mt-1 text-lg font-semibold ${tone}`}>{value}</p>
    </div>
  );
}

function Statement({ data, vendor, onBack }) {
  const [range, setRange] = useState('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);

  const vData = useMemo(() => ({
    bills: data.bills.filter((b) => b.vendor_id === vendor.vendor_id),
    payments: data.payments.filter((p) => p.vendor_id === vendor.vendor_id),
    credits: data.credits.filter((c) => c.vendor_id === vendor.vendor_id),
  }), [data, vendor]);
  const pickFrom = range === 'custom' ? from : RANGES.find((r) => r.id === range).from();
  const pickTo = range === 'custom' ? to : '';
  const s = useMemo(() => buildStatement(vData, pickFrom, pickTo), [vData, pickFrom, pickTo]);
  const args = { vendor: { name: vendor.name }, statement: s, from: pickFrom, to: pickTo, company: COMPANY };

  async function excel() {
    setBusy(true);
    try {
      const { downloadStatement } = await import('./exportStatement');
      await downloadStatement(args);
    } catch (err) {
      alert(err.message || 'Could not make the Excel file.');
    } finally {
      setBusy(false);
    }
  }
  async function print() {
    const { printStatement } = await import('./exportStatement');
    printStatement(args);
  }

  const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-slate-600 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-50';
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button type="button" onClick={onBack} className={btn}><ArrowLeft className="h-4 w-4" />All vendors</button>
          <h3 className="text-lg font-semibold text-white">{vendor.name}</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select value={range} onChange={(e) => setRange(e.target.value)} className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-1.5 text-sm text-white" aria-label="Statement period">
            {RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
          {range === 'custom' && (
            <>
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" className="rounded-lg border border-slate-600 bg-slate-900 px-2 py-1.5 text-sm text-white" />
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" className="rounded-lg border border-slate-600 bg-slate-900 px-2 py-1.5 text-sm text-white" />
            </>
          )}
          <button type="button" onClick={excel} disabled={busy} className={btn}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}Excel</button>
          <button type="button" onClick={print} className={btn}><Printer className="h-4 w-4" />Print or PDF</button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Kpi title="Opening balance" value={cents(s.opening)} />
        <Kpi title="Invoiced" value={cents(s.totals.invoiced)} />
        <Kpi title="Paid" value={cents(s.totals.paid)} tone="text-teal-300" />
        <Kpi title="Credits" value={cents(s.totals.credits)} tone="text-sky-300" />
        <Kpi title="Closing balance" value={cents(s.closing)} tone={s.closing > 0.005 ? 'text-amber-300' : 'text-white'} />
      </div>

      <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
        <h4 className="mb-2 text-sm font-semibold text-white">Invoices, payments and credits</h4>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase tracking-wider text-slate-400">
              <tr><th className="py-1.5 pr-3">Date</th><th className="py-1.5 pr-3">Type</th><th className="py-1.5 pr-3">Reference</th><th className="py-1.5 pr-3">Details</th>
                <th className="py-1.5 pr-3 text-right">Invoiced</th><th className="py-1.5 pr-3 text-right">Paid or credit</th><th className="py-1.5 text-right">Balance</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-800 text-slate-300">
              <tr className="italic text-slate-400"><td className="py-1.5 pr-3">{pickFrom ? day(pickFrom) : ''}</td><td colSpan={5} className="py-1.5 pr-3">Opening balance</td><td className="py-1.5 text-right">{cents(s.opening)}</td></tr>
              {s.lines.map((l) => (
                <tr key={`${l.kind}-${l.id}`}>
                  <td className="whitespace-nowrap py-1.5 pr-3">{day(l.date)}</td>
                  <td className={`py-1.5 pr-3 ${KIND_STYLE[l.kind]}`}>{KIND[l.kind]}</td>
                  <td className="py-1.5 pr-3">
                    {l.kind === 'invoice'
                      ? <a href={billUrl(l.id)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-teal-300">{l.ref}<ExternalLink className="h-3 w-3" /></a>
                      : l.ref}
                  </td>
                  <td className="py-1.5 pr-3 text-slate-400">{l.detail}</td>
                  <td className="py-1.5 pr-3 text-right">{l.charge ? cents(l.charge) : ''}</td>
                  <td className="py-1.5 pr-3 text-right text-teal-300">{l.credit ? cents(l.credit) : ''}</td>
                  <td className="py-1.5 text-right font-medium text-white">{cents(l.balance)}</td>
                </tr>
              ))}
              {!s.lines.length && <tr><td colSpan={7} className="py-4 text-center text-slate-500">No activity in this period.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      {s.scheduled.length > 0 && (
        <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
          <h4 className="text-sm font-semibold text-white">Scheduled payments</h4>
          <p className="mb-2 text-xs text-slate-500">Set up in BILL but not sent yet, so they are not in the balance above.</p>
          <table className="w-full text-sm">
            <tbody className="divide-y divide-slate-800 text-slate-300">
              {s.scheduled.map((p) => (
                <tr key={p.id}><td className="py-1.5 pr-3">{day(p.date)}</td><td className="py-1.5 pr-3">{p.ref}</td><td className="py-1.5 pr-3 text-slate-400">{p.detail}</td><td className="py-1.5 text-right text-teal-300">{cents(p.credit)}</td></tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
        <h4 className="text-sm font-semibold text-white">Open invoices ({s.open.length})</h4>
        <p className="mb-2 text-xs text-slate-500">What BILL says is still owed on each invoice today: {cents(s.openTotal)} in all.</p>
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-wider text-slate-400">
            <tr><th className="py-1.5 pr-3">Invoice</th><th className="py-1.5 pr-3">Invoice date</th><th className="py-1.5 pr-3">Due</th><th className="py-1.5 pr-3 text-right">Amount</th><th className="py-1.5 text-right">Still owed</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-800 text-slate-300">
            {s.open.map((b) => (
              <tr key={b.id}>
                <td className="py-1.5 pr-3"><a href={billUrl(b.id)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-teal-300">{b.ref}<ExternalLink className="h-3 w-3" /></a></td>
                <td className="py-1.5 pr-3">{day(b.date)}</td>
                <td className={`py-1.5 pr-3 ${b.due && b.due < iso(new Date()) ? 'text-red-300' : ''}`}>{day(b.due)}</td>
                <td className="py-1.5 pr-3 text-right">{cents(b.amount)}</td>
                <td className="py-1.5 text-right font-medium text-amber-300">{cents(b.open)}</td>
              </tr>
            ))}
            {!s.open.length && <tr><td colSpan={5} className="py-4 text-center text-slate-500">Nothing owed.</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}

export default function StatementsDashboard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [onlyOwed, setOnlyOwed] = useState(false);
  const [picked, setPicked] = useState(null);

  useEffect(() => {
    payablesService.getStatementData().then(setData).catch((err) => setError(err.message));
  }, []);

  const rows = useMemo(() => (data ? vendorSummaries(data) : []), [data]);
  const shown = rows.filter((r) => (!onlyOwed || r.open > 0.005) && r.name.toLowerCase().includes(query.trim().toLowerCase()));
  const totals = shown.reduce((t, r) => ({ invoiced: t.invoiced + r.invoiced, paid: t.paid + r.paid, open: t.open + r.open }), { invoiced: 0, paid: 0, open: 0 });

  if (error) return <p className="rounded-lg border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">{error}</p>;
  if (!data) return <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div>;
  if (picked) return <Statement data={data} vendor={picked} onBack={() => setPicked(null)} />;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Kpi title={`Invoiced (${shown.length} vendors)`} value={money(totals.invoiced)} />
        <Kpi title="Paid" value={money(totals.paid)} tone="text-teal-300" />
        <Kpi title="Still owed on invoices" value={money(totals.open)} tone="text-amber-300" />
      </div>
      <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-white">Vendor statements</h3>
            <p className="text-xs text-slate-500">Click a vendor to see every invoice, payment and credit, with a running balance.</p>
          </div>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-300"><input type="checkbox" checked={onlyOwed} onChange={(e) => setOnlyOwed(e.target.checked)} />Only vendors we owe</label>
            <span className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a vendor" aria-label="Find a vendor"
                className="w-56 rounded-lg border border-slate-600 bg-slate-900 py-2 pl-8 pr-3 text-sm text-white focus:border-teal-400 focus:outline-none" />
            </span>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase tracking-wider text-slate-400">
              <tr><th className="py-1.5 pr-3">Vendor</th><th className="py-1.5 pr-3 text-right">Invoices</th><th className="py-1.5 pr-3 text-right">Invoiced</th><th className="py-1.5 pr-3 text-right">Paid</th>
                <th className="py-1.5 pr-3 text-right">Credits</th><th className="py-1.5 pr-3 text-right">Scheduled</th><th className="py-1.5 pr-3 text-right">Still owed</th><th className="py-1.5 text-right">Last activity</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-800 text-slate-300">
              {shown.map((r) => (
                <tr key={r.vendor_id} onClick={() => setPicked(r)} className="cursor-pointer hover:bg-slate-700/40">
                  <td className="py-1.5 pr-3"><button type="button" className="text-left font-medium text-white hover:text-teal-300">{r.name}</button></td>
                  <td className="py-1.5 pr-3 text-right">{r.invoices}</td>
                  <td className="py-1.5 pr-3 text-right">{money(r.invoiced)}</td>
                  <td className="py-1.5 pr-3 text-right text-teal-300">{money(r.paid)}</td>
                  <td className="py-1.5 pr-3 text-right text-sky-300">{r.credits ? money(r.credits) : ''}</td>
                  <td className="py-1.5 pr-3 text-right">{r.scheduled ? money(r.scheduled) : ''}</td>
                  <td className={`py-1.5 pr-3 text-right font-medium ${r.open > 0.005 ? 'text-amber-300' : 'text-slate-500'}`}>{money(r.open)}</td>
                  <td className="py-1.5 text-right text-slate-400">{day(r.last)}</td>
                </tr>
              ))}
              {!shown.length && <tr><td colSpan={8} className="py-4 text-center text-slate-500">No vendors match.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
