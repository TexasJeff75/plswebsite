import React, { useEffect, useMemo, useState } from 'react';
import { addDays, addMonths, endOfMonth, endOfWeek, format, parseISO, startOfMonth, startOfWeek } from 'date-fns';
import { ChevronLeft, ChevronRight, ExternalLink, Loader2, Search } from 'lucide-react';
import { payablesService } from '../../services/payablesService';
import { billUrl, money } from './format';
import { iso } from './installments';
import { buildCalendarItems, KIND_LABELS, totals } from './calendar';
import PlanEditor from './PlanEditor';

// Chip colors per kind (dark theme, matching the Pay Plan status chips).
const KIND_STYLES = {
  planned: 'border-sky-500/40 bg-sky-500/15 text-sky-200',
  missed: 'border-red-500/40 bg-red-500/15 text-red-200',
  scheduled: 'border-teal-500/40 bg-teal-500/15 text-teal-200',
  paid: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  bill: 'border-violet-500/40 bg-violet-500/15 text-violet-200',
  unlinked: 'border-dashed border-slate-500/60 bg-slate-500/10 text-slate-300',
  due: 'border-dashed border-amber-500/50 bg-amber-500/10 text-amber-200',
};
const LEGEND = ['planned', 'scheduled', 'missed', 'paid', 'bill', 'unlinked', 'due'];
const MAX_CHIPS = 3;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const longDay = (d) => format(parseISO(d), 'EEEE, MMM d, yyyy');
const shortDay = (d) => (d ? format(parseISO(d), 'MMM d') : '');

function itemNote(x) {
  if (x.kind === 'missed') return `Was planned for ${shortDay(x.plannedDate)}, not in BILL yet`;
  if (x.kind === 'due' && x.pastDue) return `Past due since ${shortDay(x.bill.due_date)}`;
  if (x.kind === 'due' && x.noDueDate) return 'No due date in BILL';
  if (x.kind === 'scheduled' && x.paymentStatus === 'WAITING_ON_APPROVAL') return 'Waiting on approval in BILL';
  if (x.kind === 'unlinked') return 'Link it to a plan payment on the Pay Plan tab. Not counted in totals.';
  if (x.kind === 'bill') return 'Scheduled in BILL by hand. Not on the Pay Plan list.';
  if (x.count > 1) return `Payment ${x.seq} of ${x.count}`;
  return '';
}

export default function PayCalendar() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [month, setMonth] = useState(null); // first day of the shown month (Date)
  const [selectedDay, setSelectedDay] = useState(null);
  const [showDue, setShowDue] = useState(true);
  const [showPaid, setShowPaid] = useState(false);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState(null);

  async function load() {
    try {
      setError('');
      await payablesService.refreshPayPlans();
      const view = await payablesService.getPayPlanView();
      setData(view);
      setMonth((m) => m || startOfMonth(parseISO(view.today)));
      setSelectedDay((d) => d || view.today);
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => { load(); }, []);

  const today = data?.today;
  const allItems = useMemo(() => (data ? buildCalendarItems(data.bills, data.today) : []), [data]);
  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allItems.filter((x) => {
      if (x.kind === 'due' && !showDue) return false;
      if (x.kind === 'paid' && !showPaid) return false;
      if (q && !`${x.bill.vendor_name} ${x.bill.invoice_number || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allItems, showDue, showPaid, search]);

  const byDay = useMemo(() => {
    const map = new Map();
    for (const x of items) {
      if (!map.has(x.date)) map.set(x.date, []);
      map.get(x.date).push(x);
    }
    return map;
  }, [items]);

  // Weeks run Sunday to Saturday, the same as the Cash Flow tab.
  const weeks = useMemo(() => {
    if (!month) return [];
    const first = startOfWeek(startOfMonth(month), { weekStartsOn: 0 });
    const last = endOfWeek(endOfMonth(month), { weekStartsOn: 0 });
    const list = [];
    for (let d = first; d <= last; d = addDays(d, 7)) {
      const days = Array.from({ length: 7 }, (_, n) => iso(addDays(d, n)));
      list.push({ start: days[0], days, ...totals(days.flatMap((x) => byDay.get(x) || [])) });
    }
    return list;
  }, [month, byDay]);

  // Next 8 weeks from this week, for planning the Cash Flow forecast.
  const outlook = useMemo(() => {
    if (!today) return [];
    const start = startOfWeek(parseISO(today), { weekStartsOn: 0 });
    return Array.from({ length: 8 }, (_, n) => {
      const from = iso(addDays(start, 7 * n));
      const to = iso(addDays(start, 7 * n + 6));
      const inWeek = allItems.filter((x) => x.date >= from && x.date <= to && x.kind !== 'paid' && (x.kind !== 'due' || showDue));
      return { start: from, ...totals(inWeek), count: inWeek.length };
    });
  }, [allItems, today, showDue]);

  if (error) return <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200">Could not load the calendar: {error}</div>;
  if (!data || !month) return <div className="flex h-64 items-center justify-center"><Loader2 className="h-8 w-8 animate-spin text-teal-400" /></div>;

  const monthKey = format(month, 'yyyy-MM');
  const monthTotals = totals(items.filter((x) => x.date.startsWith(monthKey)));
  const dayItems = selectedDay ? byDay.get(selectedDay) || [] : [];
  const dayTotals = totals(dayItems);
  const holdCount = (data.bills || []).filter((b) => b.plan?.plan_type === 'hold' && Number(b.still_owed) > 0).length;
  const checkbox = 'h-4 w-4 rounded border-slate-500 bg-slate-900 accent-teal-500';

  return (
    <div className="space-y-6">
      <p className="text-sm text-slate-400">
        Every planned and scheduled payment on its date, plus bills that are not planned yet on their due date. Weeks run Sunday to
        Saturday, like the Pay Plan and Cash Flow tabs. Week totals match the Pay Plan list, plus any payment scheduled in BILL on a
        bill with no plan (shown in purple). Click a payment or a due bill to plan it.
      </p>

      <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
        <h3 className="mb-3 text-base font-semibold text-white">Next 8 weeks</h3>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
          {outlook.map((w) => (
            <button key={w.start} type="button"
              onClick={() => { setMonth(startOfMonth(parseISO(w.start))); setSelectedDay(w.start < today ? today : w.start); }}
              className="rounded-lg border border-slate-700 bg-slate-900/50 p-2 text-left hover:border-teal-500/50">
              <span className="block text-xs text-slate-400">Week of {shortDay(w.start)}</span>
              <span className="block text-sm font-semibold tabular-nums text-white">{money(w.out)}</span>
              <span className="block text-xs tabular-nums text-amber-300">{w.due > 0 ? `+ ${money(w.due)} not planned` : ' '}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button type="button" aria-label="Previous month" onClick={() => setMonth((m) => addMonths(m, -1))}
              className="rounded-lg border border-slate-600 p-1.5 text-slate-300 hover:bg-slate-700"><ChevronLeft className="h-4 w-4" /></button>
            <h3 className="min-w-36 text-center text-base font-semibold text-white">{format(month, 'MMMM yyyy')}</h3>
            <button type="button" aria-label="Next month" onClick={() => setMonth((m) => addMonths(m, 1))}
              className="rounded-lg border border-slate-600 p-1.5 text-slate-300 hover:bg-slate-700"><ChevronRight className="h-4 w-4" /></button>
            <button type="button" onClick={() => { setMonth(startOfMonth(parseISO(today))); setSelectedDay(today); }}
              className="rounded-lg border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700">Today</button>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-sm text-slate-300">
            <label className="flex items-center gap-2"><input type="checkbox" className={checkbox} checked={showDue} onChange={(e) => setShowDue(e.target.checked)} />Bills not planned</label>
            <label className="flex items-center gap-2"><input type="checkbox" className={checkbox} checked={showPaid} onChange={(e) => setShowPaid(e.target.checked)} />Paid</label>
            <label htmlFor="cal-search" className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
              <input id="cal-search" type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Vendor or invoice"
                className="w-48 rounded-lg border border-slate-600 bg-slate-900 py-2 pl-8 pr-3 text-sm text-white focus:border-teal-500 focus:outline-none" />
            </label>
          </div>
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          {LEGEND.map((k) => <span key={k} className={`rounded border px-2 py-0.5 ${KIND_STYLES[k]}`}>{KIND_LABELS[k]}</span>)}
          <span className="ml-auto text-slate-300">
            {format(month, 'MMMM')}: <span className="font-semibold tabular-nums text-white">{money(monthTotals.out)}</span> going out
            {monthTotals.due > 0 && <span className="text-amber-300"> · {money(monthTotals.due)} due, not planned</span>}
          </span>
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[880px]">
            <div className="grid grid-cols-[repeat(7,minmax(0,1fr))_110px] gap-px text-xs font-medium uppercase tracking-wider text-slate-400">
              {WEEKDAYS.map((d) => <div key={d} className="px-2 py-1">{d}</div>)}
              <div className="px-2 py-1 text-right">Week total</div>
            </div>
            <div className="grid grid-cols-[repeat(7,minmax(0,1fr))_110px] gap-px overflow-hidden rounded-lg border border-slate-700 bg-slate-700">
              {weeks.map((w) => (
                <React.Fragment key={w.start}>
                  {w.days.map((d) => {
                    const list = byDay.get(d) || [];
                    const t = totals(list);
                    const inMonth = d.startsWith(monthKey);
                    const isToday = d === today;
                    const isSelected = d === selectedDay;
                    return (
                      <div key={d} role="button" tabIndex={0} onClick={() => setSelectedDay(d)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedDay(d); } }}
                        className={`flex min-h-28 cursor-pointer flex-col gap-1 p-1.5 text-left ${inMonth ? 'bg-slate-900' : 'bg-slate-900/50'} ${isSelected ? 'ring-2 ring-inset ring-teal-400' : 'hover:bg-slate-800'}`}>
                        <span className={`flex items-center justify-between text-xs ${inMonth ? 'text-slate-300' : 'text-slate-600'}`}>
                          <span className={isToday ? 'rounded-full bg-teal-500 px-1.5 font-semibold text-slate-950' : ''}>{format(parseISO(d), 'd')}</span>
                          {t.out > 0 && <span className="font-semibold tabular-nums text-white">{money(t.out)}</span>}
                        </span>
                        {list.slice(0, MAX_CHIPS).map((x) => (
                          <span key={x.key} title={`${x.bill.vendor_name} · ${money(x.amount, { cents: true })} · ${KIND_LABELS[x.kind]}`}
                            className={`flex items-center justify-between gap-1 truncate rounded border px-1.5 py-0.5 text-[11px] ${KIND_STYLES[x.kind]}`}>
                            <span className="truncate">{x.bill.vendor_name}</span>
                            <span className="shrink-0 tabular-nums">{money(x.amount)}</span>
                          </span>
                        ))}
                        {list.length > MAX_CHIPS && <span className="text-[11px] text-slate-400">+{list.length - MAX_CHIPS} more</span>}
                      </div>
                    );
                  })}
                  <div className="flex flex-col items-end justify-center gap-0.5 bg-slate-800 p-2 text-right">
                    <span className="text-sm font-semibold tabular-nums text-white">{money(w.out)}</span>
                    {w.due > 0 && <span className="text-[11px] tabular-nums text-amber-300">+ {money(w.due)} not planned</span>}
                  </div>
                </React.Fragment>
              ))}
            </div>
          </div>
        </div>
        {holdCount > 0 && <p className="mt-2 text-xs text-slate-400">{holdCount} {holdCount === 1 ? 'bill is' : 'bills are'} on hold and not shown.</p>}
      </section>

      {selectedDay && (
        <section className="rounded-lg border border-slate-700 bg-slate-800/50 p-4">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-base font-semibold text-white">{longDay(selectedDay)}</h3>
            <span className="text-sm text-slate-300">
              <span className="font-semibold tabular-nums text-white">{money(dayTotals.out, { cents: true })}</span> going out
              {dayTotals.due > 0 && <span className="text-amber-300"> · {money(dayTotals.due, { cents: true })} due, not planned</span>}
            </span>
          </div>
          {dayItems.length === 0 ? (
            <p className="text-sm text-slate-400">Nothing on this day.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-700">
              <table className="w-full text-sm">
                <thead className="bg-slate-800 text-left text-xs uppercase tracking-wider text-slate-400">
                  <tr><th className="px-3 py-2">Vendor</th><th className="px-3 py-2">Invoice</th><th className="px-3 py-2">Status</th><th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2" /></tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {dayItems.map((x) => (
                    <tr key={x.key} className="text-slate-200">
                      <td className="px-3 py-2 font-medium">{x.bill.vendor_name}</td>
                      <td className="px-3 py-2">
                        <a href={billUrl(x.bill.id)} target="_blank" rel="noopener noreferrer" title="Open this bill in BILL"
                          className="inline-flex items-center gap-1 hover:text-teal-300 hover:underline">
                          {x.bill.invoice_number || 'No invoice #'}<ExternalLink className="h-3 w-3 opacity-70" />
                        </a>
                        {x.bill.due_date && <span className="block text-xs text-slate-500">Due {shortDay(x.bill.due_date)}</span>}
                      </td>
                      <td className="px-3 py-2">
                        <span className={`rounded border px-2 py-0.5 text-xs ${KIND_STYLES[x.kind]}`}>{KIND_LABELS[x.kind]}</span>
                        {itemNote(x) && <span className="block text-xs text-slate-400">{itemNote(x)}</span>}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(x.amount, { cents: true })}</td>
                      <td className="px-3 py-2 text-right">
                        {(x.kind === 'due' || x.kind === 'planned' || x.kind === 'missed') && (
                          <button type="button" onClick={() => setEditing(x.bill)}
                            className="rounded-lg border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700">
                            {x.kind === 'due' ? 'Plan this bill' : 'Edit plan'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {editing && (
        <PlanEditor bill={editing} today={today} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); await load(); }} />
      )}
    </div>
  );
}
