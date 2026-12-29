import ExcelJS from 'exceljs';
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
// Vendor rows hold their BILL and Pay Plan amounts and their recurring forecast together.
const hasAny = (v) => Object.keys(v.weeks || {}).length > 0;
const realOnly = (v) => ({
  ...v,
  weeks: Object.fromEntries(Object.entries(v.weeks || {})
    .filter(([, c]) => c.paid || c.scheduled || c.planned)
    .map(([w, c]) => [w, { paid: c.paid, scheduled: c.scheduled, planned: c.planned }])),
});

export function cashModel(cash, showFrom) {
  const allWeeks = [];
  for (let w = cash.from; w <= cash.to; w = shift(w, 7)) allWeeks.push(w);
  const lines = cash.lines || [];
  const inLines = lines.filter((l) => l.direction === 'in');
  const outLines = lines.filter((l) => l.direction === 'out');
  const allRows = cash.vendors || [];
  // Loan rows (a loan's payments and interest) get their own section and line.
  const loanRows = allRows.filter((v) => v.loan_id).map(realOnly).filter(hasAny).map((v) => ({ ...v, vendor_name: v.loan_name || v.vendor_name }));
  const vendors = allRows.filter((v) => !v.loan_id);
  const debtRows = cash.debts || [];
  const rows = vendors.filter(hasAny);
  const people = rows.filter((v) => v.group === 'people');
  const others = rows.filter((v) => v.group !== 'people');
  const settings = cash.settings || {};
  const startWeek = settings.starting_cash_week || null;
  const startCash = settings.starting_cash === null || settings.starting_cash === undefined ? null : Number(settings.starting_cash);
  const minCash = settings.min_cash === null || settings.min_cash === undefined ? null : Number(settings.min_cash);
  const cellTotal = (c) => (c ? num(c.paid) + num(c.scheduled) + num(c.planned) + num(c.forecast) : 0);
  const groupTotal = (list, w) => list.reduce((s, v) => s + cellTotal(v.weeks?.[w]), 0);

  const cols = {};
  let prev = null;
  for (const w of allWeeks) {
    const totalIn = inLines.reduce((s, l) => s + num(l.amounts?.[w]), 0);
    const manualOut = outLines.reduce((s, l) => s + num(l.amounts?.[w]), 0);
    const peopleOut = groupTotal(people, w);
    const vendorOut = groupTotal(others, w);
    // Already inside people and vendors; shown on its own only as a note.
    const recurringOut = rows.reduce((s, v) => s + num(v.weeks?.[w]?.forecast), 0);
    const loanOut = groupTotal(loanRows, w);
    const debtOut = groupTotal(debtRows, w);
    const totalOut = manualOut + peopleOut + vendorOut + loanOut + debtOut;
    const actual = cash.actuals?.[w] !== undefined ? Number(cash.actuals[w]) : null;
    let beg = null;
    if (startCash !== null && startWeek && w >= startWeek) {
      beg = w === startWeek ? startCash : (prev ? (prev.actual ?? prev.ending) : null);
    }
    const ending = beg === null ? null : beg + totalIn - totalOut;
    cols[w] = { totalIn, manualOut, peopleOut, vendorOut, loanOut, debtOut, recurringOut, totalOut, actual, beg, ending, unplanned: num(cash.unplanned?.[w]) };
    prev = cols[w];
  }
  const weeks = allWeeks.filter((w) => !showFrom || w >= showFrom);
  return { weeks, cols, inLines, outLines, people, others, loanRows, debtRows, cellTotal, minCash };
}

// ── Styling (light versions of the Payables page colors) ──
const FONT = 'Poppins';
const C = {
  headerBg: 'FF1E293B', headerText: 'FFFFFFFF',
  currentBg: 'FFEDE9FE', currentHead: 'FF7C3AED',
  sectionBg: 'FFE2E8F0', sectionText: 'FF475569',
  paid: 'FFFEF9C3', paidText: 'FF854D0E',
  scheduled: 'FFCCFBF1', scheduledText: 'FF115E59',
  planned: 'FFE0F2FE', plannedText: 'FF075985',
  forecast: 'FFFCE7F3', forecastText: 'FF9D174D',
  missed: 'FFFEE2E2', missedText: 'FFB91C1C',
  hold: 'FFF3E8FF', holdText: 'FF6B21A8',
  muted: 'FF64748B', border: 'FFCBD5E1',
  people: 'FF15803D', vendors: 'FF1D4ED8', priority: 'FFFDE68A',
  bad: 'FFFEE2E2', badText: 'FFB91C1C', warn: 'FFFED7AA', warnText: 'FF9A3412',
};
const MONEY = '#,##0.00;[Red]-#,##0.00;""';
// Turns a cell into a live formula, keeping the value we computed as the cached result.
const setFormula = (cell, formula) => {
  const v = cell.value;
  cell.value = { formula, result: typeof v === 'number' ? v : 0 };
};
const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const font = (extra = {}) => ({ name: FONT, size: 10, ...extra });
const thinTop = { top: { style: 'thin', color: { argb: C.border } } };

const KIND = {
  paid: { bg: C.paid, text: C.paidText, label: 'Paid' },
  scheduled: { bg: C.scheduled, text: C.scheduledText, label: 'Scheduled in BILL' },
  planned: { bg: C.planned, text: C.plannedText, label: 'Planned, not yet in BILL' },
  forecast: { bg: C.forecast, text: C.forecastText, label: 'Recurring forecast (no invoice yet)' },
};
const STATUS_STYLE = {
  Paid: KIND.paid, 'Scheduled in BILL': KIND.scheduled, Planned: KIND.planned,
  Missed: { bg: C.missed, text: C.missedText }, 'On hold': { bg: C.hold, text: C.holdText },
  'Not in plan': { bg: 'FFF1F5F9', text: C.muted },
};

function styleHeader(row) {
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = font({ bold: true, color: { argb: C.headerText } });
    cell.fill = fill(C.headerBg);
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
  row.height = 30;
}

function titleRows(ws, title, subtitle) {
  ws.addRow([title]).getCell(1).font = font({ size: 14, bold: true });
  const sub = ws.addRow([subtitle]);
  sub.getCell(1).font = font({ color: { argb: C.muted } });
  ws.addRow([]);
}

function legendRows(ws, items) {
  ws.addRow([]);
  ws.addRow(['Legend']).getCell(1).font = font({ bold: true });
  for (const [label, bg, text] of items) {
    const cell = ws.addRow([label]).getCell(1);
    cell.font = font({ color: { argb: text } });
    if (bg) cell.fill = fill(bg);
  }
}

function cashSheet(wb, model, currentWeek) {
  const { weeks, cols, inLines, outLines, people, others, loanRows, debtRows, cellTotal, minCash } = model;
  const ws = wb.addWorksheet('Cash Flow Forecast', { views: [{ state: 'frozen', xSplit: 1, ySplit: 4 }] });
  ws.columns = [{ width: 40 }, ...weeks.map(() => ({ width: 13 }))];
  titleRows(ws, 'Cash Flow Forecast', `Weeks run Sunday to Saturday. Purple column = current week. Exported ${format(new Date(), 'MMM d, yyyy h:mm a')}.`);
  const nWeeks = weeks.length;
  const isCurrent = (i) => weeks[i] === currentWeek;

  const head = ws.addRow(['Week beginning (Sunday)', ...weeks.map((w) => toDate(w))]);
  styleHeader(head);
  head.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
  weeks.forEach((w, i) => {
    const cell = head.getCell(i + 2);
    cell.numFmt = 'mmm d';
    if (w === currentWeek) cell.fill = fill(C.currentHead);
  });

  const val = (v) => (v === null || v === undefined || Math.abs(v) < 0.005 ? null : round2(v));
  const addLine = (label, get, opts = {}) => {
    const row = ws.addRow([label, ...weeks.map((w) => val(get(w)))]);
    row.getCell(1).font = font({ bold: !!opts.bold, color: opts.labelColor ? { argb: opts.labelColor } : undefined });
    if (opts.indent) row.getCell(1).alignment = { indent: 1 };
    if (opts.labelBg) row.getCell(1).fill = fill(opts.labelBg);
    for (let i = 0; i < nWeeks; i += 1) {
      const cell = row.getCell(i + 2);
      cell.numFmt = MONEY;
      cell.font = font({ bold: !!opts.bold });
      if (isCurrent(i)) cell.fill = fill(C.currentBg);
      const custom = opts.cellStyle?.(weeks[i]);
      if (custom?.bg) cell.fill = fill(custom.bg);
      if (custom?.text) cell.font = font({ bold: !!opts.bold || !!custom.bold, color: { argb: custom.text } });
      if (custom?.note) cell.note = custom.note;
      if (custom?.mixed) cell.border = { top: { style: 'dashed', color: { argb: C.forecastText } }, bottom: { style: 'dashed', color: { argb: C.forecastText } } };
    }
    if (opts.total) row.eachCell({ includeEmpty: true }, (c) => { c.border = thinTop; });
    return row;
  };
  const section = (title) => {
    const row = ws.addRow([title, ...Array(nWeeks).fill(null)]);
    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.fill = fill(C.sectionBg);
      cell.font = font({ bold: true, size: 9, color: { argb: C.sectionText } });
    });
  };
  const vendorStyle = (v) => (w) => {
    const c = v.weeks?.[w];
    if (!c) return null;
    const kind = c.planned ? 'planned' : c.scheduled ? 'scheduled' : c.paid ? 'paid' : 'forecast';
    const parts = ['paid', 'scheduled', 'planned', 'forecast'].filter((k) => c[k]).map((k) => `${KIND[k].label}: $${num(c[k]).toFixed(2)}`);
    // A cell with both a real amount and a recurring forecast gets a pink border.
    return { bg: KIND[kind].bg, text: KIND[kind].text, mixed: kind !== 'forecast' && num(c.forecast) > 0, note: parts.length > 1 ? parts.join('\n') : undefined };
  };

  const begRow = addLine('Beginning balance', (w) => cols[w].beg, { bold: true }).number;
  section('MONEY IN');
  const inRows = inLines.map((l) => addLine(l.name, (w) => num(l.amounts?.[w]), { indent: true }).number);
  const totalInRow = addLine('Total money in', (w) => cols[w].totalIn, { bold: true, total: true }).number;
  section('MONEY OUT');
  const outRows = outLines.map((l) => addLine(l.name, (w) => num(l.amounts?.[w]), { indent: true }).number);
  const peopleOutRow = addLine('People payments (BILL and recurring)', (w) => cols[w].peopleOut, { indent: true, labelColor: C.people }).number;
  const vendorOutRow = addLine('Vendor payments (BILL and recurring)', (w) => cols[w].vendorOut, { indent: true, labelColor: C.vendors }).number;
  const loanOutRow = addLine('Loan payments', (w) => cols[w].loanOut, { indent: true, labelColor: C.vendors }).number;
  const debtOutRow = addLine('Debt payments (Debts tab)', (w) => cols[w].debtOut, { indent: true, labelColor: C.vendors }).number;
  const totalOutRow = addLine('Total money out', (w) => cols[w].totalOut, { bold: true, total: true }).number;
  addLine('Recurring forecast in the lines above (not added again)', (w) => cols[w].recurringOut, { indent: true, labelColor: C.forecastText, cellStyle: () => ({ text: C.forecastText }) });
  const endRow = addLine('Ending balance (forecast)', (w) => cols[w].ending, { bold: true, total: true }).number;
  const actualRow = addLine('Actual ending', (w) => cols[w].actual, { bold: true }).number;
  const unplannedRow = addLine('Open bills with no plan (not counted)', (w) => cols[w].unplanned, { cellStyle: () => ({ text: C.muted }) }).number;
  ws.addRow([]);
  section('PEOPLE (detail behind People payments)');
  const peopleRows = people.map((v) => addLine(v.vendor_name, (w) => cellTotal(v.weeks?.[w]), { indent: true, labelColor: C.people, labelBg: v.priority ? C.priority : undefined, cellStyle: vendorStyle(v) }).number);
  const totalPeopleRow = addLine('Total people', (w) => cols[w].peopleOut, { bold: true, total: true }).number;
  ws.addRow([]);
  section('VENDORS (detail behind Vendor payments)');
  const vendorRows = others.map((v) => addLine(v.vendor_name, (w) => cellTotal(v.weeks?.[w]), { indent: true, labelColor: C.vendors, labelBg: v.priority ? C.priority : undefined, cellStyle: vendorStyle(v) }).number);
  const totalVendorRow = addLine('Total vendors', (w) => cols[w].vendorOut, { bold: true, total: true }).number;
  ws.addRow([]);
  section('LOANS (detail behind Loan payments)');
  const loanDetailRows = loanRows.map((v) => addLine(v.vendor_name, (w) => cellTotal(v.weeks?.[w]), { indent: true, labelColor: v.group === 'people' ? C.people : C.vendors, cellStyle: vendorStyle(v) }).number);
  const totalLoanRow = addLine('Total loan payments', (w) => cols[w].loanOut, { bold: true, total: true }).number;
  ws.addRow([]);
  section('DEBTS (detail behind Debt payments)');
  const debtDetailRows = debtRows.map((v) => addLine(v.vendor_name, (w) => cellTotal(v.weeks?.[w]), { indent: true, labelColor: C.vendors, cellStyle: vendorStyle(v) }).number);
  const totalDebtRow = addLine('Total debt payments', (w) => cols[w].debtOut, { bold: true, total: true }).number;

  // Live formulas: change any amount and the totals and balances update.
  const sumOf = (L, list) => (list.length ? list.map((r) => `${L}${r}`).join('+') : '0');
  const sumRange = (L, list) => (list.length ? `SUM(${L}${list[0]}:${L}${list[list.length - 1]})` : '0');
  weeks.forEach((w, i) => {
    const L = ws.getColumn(i + 2).letter;
    const cell = (r) => ws.getRow(r).getCell(i + 2);
    setFormula(cell(totalInRow), sumOf(L, inRows));
    setFormula(cell(totalPeopleRow), sumRange(L, peopleRows));
    setFormula(cell(totalVendorRow), sumRange(L, vendorRows));
    setFormula(cell(peopleOutRow), `${L}${totalPeopleRow}`);
    setFormula(cell(vendorOutRow), `${L}${totalVendorRow}`);
    setFormula(cell(totalLoanRow), sumRange(L, loanDetailRows));
    setFormula(cell(loanOutRow), `${L}${totalLoanRow}`);
    setFormula(cell(totalDebtRow), sumRange(L, debtDetailRows));
    setFormula(cell(debtOutRow), `${L}${totalDebtRow}`);
    setFormula(cell(totalOutRow), [...outRows, peopleOutRow, vendorOutRow, loanOutRow, debtOutRow].map((r) => `${L}${r}`).join('+'));
    if (cols[w].beg === null) return;
    if (i > 0 && cols[weeks[i - 1]].beg !== null) {
      const P = ws.getColumn(i + 1).letter;
      setFormula(cell(begRow), `IF(${P}${actualRow}<>"",${P}${actualRow},${P}${endRow})`);
    }
    setFormula(cell(endRow), `${L}${begRow}+${L}${totalInRow}-${L}${totalOutRow}`);
  });
  // Ending balance turns red below zero and orange below the cash cushion, even after edits.
  const lastL = ws.getColumn(nWeeks + 1).letter;
  const endRef = `B${endRow}:${lastL}${endRow}`;
  const rules = [{ type: 'cellIs', operator: 'lessThan', formulae: ['0'], priority: 1,
    style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: C.bad } }, font: { color: { argb: C.badText }, bold: true } } }];
  if (minCash !== null) {
    rules.push({ type: 'cellIs', operator: 'between', formulae: ['0', String(minCash - 0.01)], priority: 2,
      style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: C.warn } }, font: { color: { argb: C.warnText }, bold: true } } });
  }
  ws.addConditionalFormatting({ ref: endRef, rules });

  legendRows(ws, [
    ['Paid', C.paid, C.paidText],
    ['Scheduled in BILL', C.scheduled, C.scheduledText],
    ['Planned, not yet in BILL', C.planned, C.plannedText],
    ['Recurring forecast (no invoice yet)', C.forecast, C.forecastText],
    ['Current week', C.currentBg, 'FF000000'],
    ['Ending balance below zero', C.bad, C.badText],
    ...(minCash !== null ? [[`Ending balance below the $${minCash.toLocaleString()} cushion`, C.warn, C.warnText]] : []),
    ['Green name = people', null, C.people],
    ['Blue name = vendors', null, C.vendors],
    ['High priority vendor (name shaded)', C.priority, 'FF000000'],
    ['Totals, balances and tie-outs are formulas: change an amount and they update.', null, C.muted],
  ]);
  return { peopleOutRow, vendorOutRow, loanOutRow, unplannedRow, colLetter: (w) => ws.getColumn(weeks.indexOf(w) + 2).letter };
}

function scheduleSheet(wb, rows, today, currentWeek) {
  const ws = wb.addWorksheet('Invoice Schedule', { views: [{ state: 'frozen', ySplit: 0 }] });
  ws.columns = [12, 34, 10, 18, 12, 12, 14, 16, 13, 10, 18, 11, 50].map((width) => ({ width }));
  titleRows(ws, 'Invoice Payment Schedule', `Every planned payment from the Pay Plan tab, by pay week. As of ${format(parseISO(today), 'MMMM d, yyyy')}.`);

  const totals = {};
  rows.forEach((r) => { totals[r.status] = (totals[r.status] || 0) + r.paying; });
  const sumHead = ws.addRow(['', 'Totals by status', 'Amount']);
  [2, 3].forEach((c) => { sumHead.getCell(c).font = font({ bold: true }); });
  const statusRows = [];
  for (const s of ['Paid', 'Scheduled in BILL', 'Planned', 'Missed', 'Not in plan']) {
    if (!totals[s]) continue;
    const r = ws.addRow(['', s, round2(totals[s])]);
    statusRows.push(r);
    const st = STATUS_STYLE[s];
    r.getCell(2).fill = fill(st.bg);
    r.getCell(2).font = font({ color: { argb: st.text } });
    r.getCell(3).numFmt = MONEY;
    r.getCell(3).font = font();
  }
  ws.addRow([]);

  const header = ws.addRow(['Pay Week Of', 'Payee', 'Group', 'Invoice #', 'Invoice Date', 'Due Date', 'Invoice Amount',
    'Still Owed in BILL', 'Paying', 'Payment', 'Status', 'Days Past Due', 'Note']);
  styleHeader(header);
  const headerRowNum = header.number;
  ws.views = [{ state: 'frozen', ySplit: headerRowNum }];

  let lastWeek;
  let weekRow = null;
  const weekRows = []; // [subtotal row, first data row, last data row]
  for (const r of rows) {
    if (r.week !== lastWeek) {
      const weekTotal = rows.filter((x) => x.week === r.week && x.status !== 'Not in plan').reduce((s, x) => s + x.paying, 0);
      const label = r.week ? `Week of ${format(parseISO(r.week), 'MMMM d, yyyy')}${r.week === currentWeek ? ' (current week)' : ''}` : 'On hold (no date)';
      const wr = ws.addRow([null, label, null, null, null, null, null, null, r.week ? round2(weekTotal) : null]);
      wr.eachCell({ includeEmpty: true }, (cell) => {
        cell.fill = fill(r.week === currentWeek ? C.currentBg : C.sectionBg);
        cell.font = font({ bold: true, color: { argb: r.week === currentWeek ? C.currentHead : C.sectionText } });
      });
      wr.getCell(9).numFmt = MONEY;
      lastWeek = r.week;
      weekRow = r.week ? [wr, null, null] : null;
      if (weekRow) weekRows.push(weekRow);
    }
    const past = r.dueDate && r.week && r.status !== 'Paid' ? Math.max(0, differenceInCalendarDays(parseISO(r.week), parseISO(r.dueDate))) : null;
    const row = ws.addRow([toDate(r.week), r.vendor, r.group, r.invoice, toDate(r.invoiceDate), toDate(r.dueDate),
      round2(r.amount), round2(r.owed), round2(r.paying), r.part, r.status, past || null, r.note]);
    row.eachCell({ includeEmpty: true }, (cell) => { cell.font = font(); });
    [1, 5, 6].forEach((c) => { row.getCell(c).numFmt = 'm/d/yyyy'; });
    [7, 8, 9].forEach((c) => { row.getCell(c).numFmt = MONEY; });
    row.getCell(2).font = font({ color: { argb: r.group === 'People' ? C.people : C.vendors } });
    const st = STATUS_STYLE[r.status];
    if (st) {
      row.getCell(11).fill = fill(st.bg);
      row.getCell(11).font = font({ color: { argb: st.text } });
      row.getCell(9).fill = fill(st.bg);
    }
    if (past && past > 30) row.getCell(12).font = font({ bold: true, color: { argb: C.badText } });
    row.getCell(13).font = font({ color: { argb: C.muted } });
    setFormula(row.getCell(12), `IF(AND(K${row.number}<>"Paid",A${row.number}<>"",F${row.number}<>""),MAX(0,A${row.number}-F${row.number}),"")`);
    if (weekRow) {
      weekRow[1] = weekRow[1] || row.number;
      weekRow[2] = row.number;
    }
  }
  const first = headerRowNum + 1;
  const last = Math.max(ws.rowCount, first);
  for (const [wr, a, b] of weekRows) {
    if (a) setFormula(wr.getCell(9), `SUMIFS(I${a}:I${b},K${a}:K${b},"<>Not in plan")`);
  }
  for (const r of statusRows) {
    setFormula(r.getCell(3), `SUMIFS($I$${first}:$I$${last},$K$${first}:$K$${last},B${r.number})`);
  }
  ws.autoFilter = { from: { row: headerRowNum, column: 1 }, to: { row: headerRowNum, column: 13 } };
  return { first, last };
}

function tieOutSheet(wb, model, rows, currentWeek, cf, sched) {
  const { weeks, cols } = model;
  const ws = wb.addWorksheet('Tie-Out');
  ws.columns = [14, 28, 18, 14, 24].map((width) => ({ width }));
  titleRows(ws, 'Tie-Out: Cash Flow to Invoice Schedule', 'People, vendor and loan payments on the Cash Flow sheet, compared with the payments on the Invoice Schedule sheet.');
  const byWeek = {};
  rows.forEach((r) => {
    if (r.week && r.status !== 'Not in plan') byWeek[r.week] = (byWeek[r.week] || 0) + r.paying;
  });
  const header = ws.addRow(['Week Of', 'Cash Flow: People, Vendors, Loans', 'Invoice Schedule', 'Difference', 'Open Bills With No Plan']);
  styleHeader(header);
  ws.views = [{ state: 'frozen', ySplit: header.number }];
  for (const w of weeks) {
    const cfTotal = cols[w].peopleOut + cols[w].vendorOut + cols[w].loanOut;
    const inv = byWeek[w] || 0;
    const diff = round2(cfTotal - inv);
    const row = ws.addRow([toDate(w), round2(cfTotal), round2(inv), diff, round2(cols[w].unplanned) || null]);
    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.font = font();
      if (w === currentWeek) cell.fill = fill(C.currentBg);
    });
    row.getCell(1).numFmt = 'm/d/yyyy';
    [2, 3, 4, 5].forEach((c) => { row.getCell(c).numFmt = MONEY; });
    const L = cf.colLetter(w);
    const n = row.number;
    const CF = "'Cash Flow Forecast'";
    const IS = "'Invoice Schedule'";
    setFormula(row.getCell(2), `${CF}!${L}${cf.peopleOutRow}+${CF}!${L}${cf.vendorOutRow}+${CF}!${L}${cf.loanOutRow}`);
    setFormula(row.getCell(3), `SUMIFS(${IS}!$I$${sched.first}:$I$${sched.last},${IS}!$A$${sched.first}:$A$${sched.last},A${n},${IS}!$K$${sched.first}:$K$${sched.last},"<>Not in plan")`);
    setFormula(row.getCell(4), `B${n}-C${n}`);
    setFormula(row.getCell(5), `${CF}!${L}${cf.unplannedRow}`);
  }
  const lastRow = ws.rowCount;
  ws.addConditionalFormatting({
    ref: `D${header.number + 1}:D${lastRow}`,
    rules: [{ type: 'expression', formulae: [`ABS(D${header.number + 1})>=0.01`], priority: 1,
      style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: C.warn } }, font: { color: { argb: C.warnText }, bold: true } } }],
  });
  ws.addRow([]);
  ws.addRow(['A difference (amber) usually means a BILL payment that is not linked to a planned payment, or an older paid payment that is not on the schedule.'])
    .getCell(1).font = font({ color: { argb: C.muted } });
}

export function buildPayablesWorkbook({ cash, planView, today, showFrom }) {
  const groups = {};
  (cash.vendors || []).forEach((v) => { groups[v.vendor_id] = v.group; });
  const model = cashModel(cash, showFrom);
  const rows = scheduleRows(planView, groups, today, model.weeks[0]);
  const currentWeek = sundayOf(today);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Deployment Tracker';
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;
  const cf = cashSheet(wb, model, currentWeek);
  const sched = scheduleSheet(wb, rows, today, currentWeek);
  tieOutSheet(wb, model, rows, currentWeek, cf, sched);
  return wb;
}

export async function downloadPayablesWorkbook(args) {
  const wb = buildPayablesWorkbook(args);
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `payables-analysis-${args.today}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
