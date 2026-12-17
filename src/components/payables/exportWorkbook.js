import * as XLSX from 'xlsx';
import { addDays, differenceInCalendarDays, format, parseISO } from 'date-fns';

// Builds the payables analysis workbook from the Cash Flow and Pay Plan data.
// Weeks start on Sunday, like the Cash Flow tab.

const iso = (d) => format(d, 'yyyy-MM-dd');
const num = (v) => Number(v) || 0;
const round2 = (v) => Math.round(num(v) * 100) / 100;
export const sundayOf = (isoDay) => {
  const d = parseISO(isoDay);
  return iso(addDays(d, -d.getDay()));
};
const shift = (isoDay, days) => iso(addDays(parseISO(isoDay), days));
const toDate = (isoDay) => (isoDay ? parseISO(isoDay) : null);

const STATUS_LABEL = {
  paid: 'Paid',
  scheduled: 'Scheduled in BILL',
  planned: 'Planned',
  missed: 'Missed',
};

// One row per planned payment, plus one row per open bill that has no plan.
export function scheduleRows(planView, groups, today, showFrom) {
  const firstWeek = showFrom || shift(sundayOf(today), -7 * 8);
  const rows = [];
  for (const bill of planView?.bills || []) {
    const base = {
      vendor: bill.vendor_name || 'Unknown vendor',
      group: groups[bill.vendor_id] === 'people' ? 'People' : 'Vendors',
      invoice: bill.invoice_number || '',
      invoiceDate: bill.invoice_date,
      dueDate: bill.due_date,
      amount: num(bill.amount),
      owed: num(bill.still_owed),
    };
    const plan = bill.plan;
    const inst = plan?.installments || [];
    if (!plan || (plan.plan_type !== 'hold' && inst.length === 0)) {
      if (base.owed > 0.004) {
        const week = sundayOf(bill.due_date && bill.due_date > today ? bill.due_date : today);
        rows.push({ ...base, week, paying: base.owed, part: '', status: 'Not in plan', note: 'Open bill with no pay plan. Not counted in the cash flow.' });
      }
      continue;
    }
    if (plan.plan_type === 'hold') {
      rows.push({ ...base, week: null, paying: 0, part: '', status: 'On hold', note: plan.notes || '' });
      continue;
    }
    inst.forEach((i) => {
      // Unpaid planned payments that are past due land in the current week, as on the Cash Flow tab.
      const open = !i.matched_payment_id && (i.status === 'planned' || i.status === 'missed');
      const date = open && i.planned_date < today ? today : (i.bill_process_date || i.planned_date);
      const week = sundayOf(date);
      if (i.status === 'paid' && week < firstWeek) return; // keep to the weeks the workbook shows
      const notes = [];
      if (open && i.planned_date < today) notes.push(`Planned for ${format(parseISO(i.planned_date), 'MMM d')}, moved to this week`);
      if (plan.notes && i.seq === 1) notes.push(plan.notes);
      rows.push({
        ...base,
        week,
        paying: num(i.amount),
        part: inst.length > 1 ? `${i.seq} of ${inst.length}` : '',
        status: STATUS_LABEL[i.status] || i.status,
        note: notes.join('. '),
      });
    });
  }
  rows.sort((a, b) => (a.week || '9999').localeCompare(b.week || '9999') || a.group.localeCompare(b.group) || a.vendor.localeCompare(b.vendor));
  return rows;
}

// The Cash Flow tab's weekly model: in, out, people, vendors and balances.
export function cashModel(cash, showFrom) {
  const allWeeks = [];
  for (let w = cash.from; w <= cash.to; w = shift(w, 7)) allWeeks.push(w);
  const lines = cash.lines || [];
  const inLines = lines.filter((l) => l.direction === 'in');
  const outLines = lines.filter((l) => l.direction === 'out');
  const vendors = cash.vendors || [];
  const people = vendors.filter((v) => v.group === 'people');
  const others = vendors.filter((v) => v.group !== 'people');
  const settings = cash.settings || {};
  const startWeek = settings.starting_cash_week || null;
  const startCash = settings.starting_cash === null || settings.starting_cash === undefined ? null : Number(settings.starting_cash);
  const cellTotal = (c) => (c ? num(c.paid) + num(c.scheduled) + num(c.planned) : 0);
  const groupTotal = (list, w) => list.reduce((s, v) => s + cellTotal(v.weeks?.[w]), 0);

  const cols = {};
  let prev = null;
  for (const w of allWeeks) {
    const totalIn = inLines.reduce((s, l) => s + num(l.amounts?.[w]), 0);
    const manualOut = outLines.reduce((s, l) => s + num(l.amounts?.[w]), 0);
    const peopleOut = groupTotal(people, w);
    const vendorOut = groupTotal(others, w);
    const totalOut = manualOut + peopleOut + vendorOut;
    const actual = cash.actuals?.[w] !== undefined ? Number(cash.actuals[w]) : null;
    let beg = null;
    if (startCash !== null && startWeek && w >= startWeek) {
      beg = w === startWeek ? startCash : (prev ? (prev.actual ?? prev.ending) : null);
    }
    const ending = beg === null ? null : beg + totalIn - totalOut;
    cols[w] = { totalIn, manualOut, peopleOut, vendorOut, totalOut, actual, beg, ending, unplanned: num(cash.unplanned?.[w]) };
    prev = cols[w];
  }
  const weeks = allWeeks.filter((w) => !showFrom || w >= showFrom);
  return { weeks, cols, inLines, outLines, people, others, cellTotal };
}

function setWidths(ws, widths) {
  ws['!cols'] = widths.map((wch) => ({ wch }));
}

function cashSheet(model, currentWeek) {
  const { weeks, cols, inLines, outLines, people, others, cellTotal } = model;
  const blank = (n) => Array(n).fill(null);
  const val = (v) => (v === null || v === undefined || Math.abs(v) < 0.005 ? null : round2(v));
  const row = (label, get) => [label, ...weeks.map((w) => val(get(w)))];
  const aoa = [
    ['Week beginning (Sunday)', ...weeks.map((w) => toDate(w))],
    ['', ...weeks.map((w) => (w === currentWeek ? 'Current week' : w < currentWeek ? 'Past' : ''))],
    row('Beginning balance', (w) => cols[w].beg),
    ['MONEY IN', ...blank(weeks.length)],
    ...inLines.map((l) => row(l.name, (w) => num(l.amounts?.[w]))),
    row('Total money in', (w) => cols[w].totalIn),
    ['MONEY OUT', ...blank(weeks.length)],
    ...outLines.map((l) => row(l.name, (w) => num(l.amounts?.[w]))),
    row('People payments', (w) => cols[w].peopleOut),
    row('Vendor payments', (w) => cols[w].vendorOut),
    row('Total money out', (w) => cols[w].totalOut),
    row('Ending balance (forecast)', (w) => cols[w].ending),
    row('Actual ending', (w) => cols[w].actual),
    row('Open bills with no plan (not counted)', (w) => cols[w].unplanned),
    [],
    ['PEOPLE (detail behind People payments)', ...blank(weeks.length)],
    ...people.map((v) => row(v.vendor_name, (w) => cellTotal(v.weeks?.[w]))),
    row('Total people', (w) => cols[w].peopleOut),
    [],
    ['VENDORS (detail behind Vendor payments)', ...blank(weeks.length)],
    ...others.map((v) => row(v.vendor_name, (w) => cellTotal(v.weeks?.[w]))),
    row('Total vendors', (w) => cols[w].vendorOut),
    [],
    ['People and vendor amounts include payments already made, payments scheduled in BILL, and planned payments not yet in BILL.'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
  weeks.forEach((_, i) => {
    const ref = XLSX.utils.encode_cell({ r: 0, c: i + 1 });
    if (ws[ref]) ws[ref].z = 'm/d/yyyy';
  });
  applyMoneyFormat(ws, 2, 1);
  setWidths(ws, [42, ...weeks.map(() => 13)]);
  ws['!freeze'] = { xSplit: 1, ySplit: 1 };
  return ws;
}

function applyMoneyFormat(ws, firstRow, firstCol) {
  const range = XLSX.utils.decode_range(ws['!ref']);
  for (let r = firstRow; r <= range.e.r; r += 1) {
    for (let c = firstCol; c <= range.e.c; c += 1) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.t === 'n') cell.z = '#,##0.00';
    }
  }
}

function scheduleSheet(rows, today) {
  const header = ['Pay Week Of', 'Payee', 'Group', 'Invoice #', 'Invoice Date', 'Due Date', 'Invoice Amount',
    'Still Owed in BILL', 'Paying', 'Payment', 'Status', 'Days Past Due', 'Note'];
  const body = rows.map((r) => [
    toDate(r.week), r.vendor, r.group, r.invoice, toDate(r.invoiceDate), toDate(r.dueDate),
    round2(r.amount), round2(r.owed), round2(r.paying), r.part, r.status,
    r.dueDate && r.week && r.status !== 'Paid' ? Math.max(0, differenceInCalendarDays(parseISO(r.week), parseISO(r.dueDate))) : null,
    r.note,
  ]);
  const totals = {};
  rows.forEach((r) => { totals[r.status] = (totals[r.status] || 0) + r.paying; });
  const order = ['Paid', 'Scheduled in BILL', 'Planned', 'Missed', 'Not in plan'];
  const summary = order.filter((s) => totals[s]).map((s) => ['', s, round2(totals[s])]);
  const aoa = [
    ['Invoice Payment Schedule'],
    [`Every planned payment from the Pay Plan tab, by pay week. As of ${format(parseISO(today), 'MMMM d, yyyy')}.`],
    [],
    ['', 'Totals by status', 'Amount'],
    ...summary,
    [],
    header,
    ...body,
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
  const headerRow = 5 + summary.length;
  const range = XLSX.utils.decode_range(ws['!ref']);
  for (let r = 4; r <= range.e.r; r += 1) {
    for (const c of [0, 4, 5]) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.t === 'd') cell.z = 'm/d/yyyy';
    }
    for (const c of (r > headerRow ? [6, 7, 8] : [2])) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.t === 'n') cell.z = '#,##0.00';
    }
  }
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: headerRow, c: 0 }, e: { r: range.e.r, c: header.length - 1 } }) };
  setWidths(ws, [12, 34, 9, 18, 12, 12, 14, 16, 12, 9, 18, 12, 50]);
  return ws;
}

function tieOutSheet(model, rows) {
  const { weeks, cols } = model;
  const byWeek = {};
  rows.forEach((r) => {
    if (r.week && r.status !== 'Not in plan') byWeek[r.week] = (byWeek[r.week] || 0) + r.paying;
  });
  const aoa = [
    ['Tie-Out: Cash Flow to Invoice Schedule'],
    ['People and vendor payments on the Cash Flow sheet, compared with the invoice payments on the Invoice Schedule sheet.'],
    [],
    ['Week Of', 'Cash Flow: People and Vendors', 'Invoice Schedule', 'Difference', 'Open Bills With No Plan'],
    ...weeks.map((w) => {
      const cf = cols[w].peopleOut + cols[w].vendorOut;
      const inv = byWeek[w] || 0;
      return [toDate(w), round2(cf), round2(inv), round2(cf - inv), round2(cols[w].unplanned)];
    }),
    [],
    ['A difference usually means a BILL payment that is not linked to a planned payment, or an older paid payment that is not on the schedule.'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
  const range = XLSX.utils.decode_range(ws['!ref']);
  for (let r = 4; r <= range.e.r; r += 1) {
    const d = ws[XLSX.utils.encode_cell({ r, c: 0 })];
    if (d && d.t === 'd') d.z = 'm/d/yyyy';
    for (let c = 1; c <= 4; c += 1) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.t === 'n') cell.z = '#,##0.00';
    }
  }
  setWidths(ws, [12, 28, 18, 14, 22]);
  return ws;
}

export function buildPayablesWorkbook({ cash, planView, today, showFrom }) {
  const groups = {};
  (cash.vendors || []).forEach((v) => { groups[v.vendor_id] = v.group; });
  const model = cashModel(cash, showFrom);
  const rows = scheduleRows(planView, groups, today, model.weeks[0]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, cashSheet(model, sundayOf(today)), 'Cash Flow Forecast');
  XLSX.utils.book_append_sheet(wb, scheduleSheet(rows, today), 'Invoice Schedule');
  XLSX.utils.book_append_sheet(wb, tieOutSheet(model, rows), 'Tie-Out');
  return wb;
}

export function downloadPayablesWorkbook(args) {
  const wb = buildPayablesWorkbook(args);
  XLSX.writeFile(wb, `payables-analysis-${args.today}.xlsx`, { cellDates: true });
}
