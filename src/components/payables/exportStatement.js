// Excel and print versions of a vendor statement (Statements tab).
import ExcelJS from 'exceljs';
import { format, parseISO } from 'date-fns';

const FONT = 'Poppins';
const MONEY = '#,##0.00;[Red]-#,##0.00;""';
const font = (extra = {}) => ({ name: FONT, size: 10, ...extra });
const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const KIND = { invoice: 'Invoice', payment: 'Payment', credit: 'Credit' };
const toDate = (d) => (d ? parseISO(d) : null);
const nice = (d) => (d ? format(parseISO(d), 'MMM d, yyyy') : '');
const rangeText = (from, to) => (from || to ? `${from ? nice(from) : 'Start'} to ${to ? nice(to) : 'today'}` : 'All activity');

export async function downloadStatement({ vendor, statement, from, to, company }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Statement', { views: [{ state: 'frozen', ySplit: 4 }] });
  ws.columns = [{ width: 13 }, { width: 11 }, { width: 22 }, { width: 44 }, { width: 14 }, { width: 14 }, { width: 14 }];
  ws.addRow([`Vendor statement: ${vendor.name}`]).getCell(1).font = font({ bold: true, size: 14 });
  ws.addRow([`${company} · ${rangeText(from, to)} · Made ${format(new Date(), 'MMM d, yyyy')}`]).getCell(1).font = font({ color: { argb: 'FF64748B' } });
  ws.addRow([]);
  const head = ws.addRow(['Date', 'Type', 'Reference', 'Details', 'Invoiced', 'Paid or credit', 'Balance']);
  head.eachCell((c) => { c.font = font({ bold: true, color: { argb: 'FFFFFFFF' } }); c.fill = fill('FF1E293B'); });
  const openRow = ws.addRow([from ? toDate(from) : null, '', '', 'Opening balance', null, null, statement.opening]);
  openRow.font = font({ italic: true });
  const first = ws.rowCount + 1;
  for (const l of statement.lines) {
    const r = ws.addRow([toDate(l.date), KIND[l.kind], l.ref, l.detail, l.charge || null, l.credit || null, null]);
    r.font = font();
    if (l.kind !== 'invoice') r.getCell(2).font = font({ color: { argb: 'FF0F766E' } });
  }
  const last = ws.rowCount;
  // Running balance as live formulas: opening + invoiced - paid.
  for (let i = first; i <= last; i += 1) {
    ws.getCell(`G${i}`).value = { formula: `${i === first ? `G${openRow.number}` : `G${i - 1}`}+E${i}-F${i}`, result: statement.lines[i - first].balance };
  }
  const tot = ws.addRow(['', '', '', 'Totals for the period', null, null, null]);
  tot.font = font({ bold: true });
  if (last >= first) {
    tot.getCell(5).value = { formula: `SUM(E${first}:E${last})`, result: statement.totals.invoiced };
    tot.getCell(6).value = { formula: `SUM(F${first}:F${last})`, result: round(statement.totals.paid + statement.totals.credits) };
    tot.getCell(7).value = { formula: `G${last}`, result: statement.closing };
  } else {
    tot.getCell(7).value = statement.opening;
  }
  tot.eachCell({ includeEmpty: true }, (c) => { c.border = { top: { style: 'thin' } }; });
  ws.getColumn(1).numFmt = 'mmm d, yyyy';
  [5, 6, 7].forEach((n) => { ws.getColumn(n).numFmt = MONEY; });

  if (statement.scheduled.length) {
    ws.addRow([]);
    ws.addRow(['Scheduled payments (not sent yet, not in the balance)']).getCell(1).font = font({ bold: true });
    for (const s of statement.scheduled) ws.addRow([toDate(s.date), 'Scheduled', s.ref, s.detail, null, s.credit, null]).font = font();
  }
  ws.addRow([]);
  ws.addRow(['Open invoices in BILL']).getCell(1).font = font({ bold: true });
  const oh = ws.addRow(['Invoice date', 'Due', 'Invoice', '', 'Amount', 'Still owed']);
  oh.font = font({ bold: true });
  for (const b of statement.open) {
    const r = ws.addRow([toDate(b.date), toDate(b.due), b.ref, '', b.amount, b.open]);
    r.font = font();
    r.getCell(2).numFmt = 'mmm d, yyyy';
  }
  ws.addRow(['', '', '', 'Total still owed', null, statement.openTotal]).font = font({ bold: true });

  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `statement-${vendor.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()}-${format(new Date(), 'yyyy-MM-dd')}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const round = (n) => Math.round(n * 100) / 100;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => (n ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n) : '');

// Opens a clean, printable page (Save as PDF from the print dialog).
export function printStatement({ vendor, statement, from, to, company }) {
  const rows = statement.lines.map((l) => `<tr><td>${esc(nice(l.date))}</td><td>${KIND[l.kind]}</td><td>${esc(l.ref)}</td><td>${esc(l.detail)}</td>`
    + `<td class="n">${usd(l.charge)}</td><td class="n">${usd(l.credit)}</td><td class="n">${usd(l.balance) || '$0.00'}</td></tr>`).join('');
  const open = statement.open.map((b) => `<tr><td>${esc(nice(b.date))}</td><td>${esc(nice(b.due))}</td><td>${esc(b.ref)}</td><td class="n">${usd(b.amount)}</td><td class="n">${usd(b.open)}</td></tr>`).join('');
  const sched = statement.scheduled.map((s) => `<tr><td>${esc(nice(s.date))}</td><td>${esc(s.ref)}</td><td>${esc(s.detail)}</td><td class="n">${usd(s.credit)}</td></tr>`).join('');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Statement: ${esc(vendor.name)}</title>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;600&display=swap" rel="stylesheet">
<style>body{font-family:Poppins,Arial,sans-serif;color:#0f172a;margin:32px;font-size:12px}h1{font-size:20px;margin:0}
.sub{color:#64748b;margin:4px 0 16px}table{width:100%;border-collapse:collapse;margin-bottom:20px}th,td{padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:left;vertical-align:top}
th{background:#f1f5f9;font-weight:600}.n{text-align:right;white-space:nowrap}.k{display:flex;gap:24px;margin-bottom:16px}.k div{border:1px solid #e2e8f0;border-radius:8px;padding:8px 12px}
.k b{display:block;font-size:15px}h2{font-size:14px;margin:16px 0 6px}</style></head><body>
<h1>Vendor statement: ${esc(vendor.name)}</h1><p class="sub">${esc(company)} · ${esc(rangeText(from, to))}</p>
<div class="k"><div>Opening balance<b>${usd(statement.opening) || '$0.00'}</b></div><div>Invoiced<b>${usd(statement.totals.invoiced) || '$0.00'}</b></div>
<div>Paid<b>${usd(statement.totals.paid) || '$0.00'}</b></div><div>Credits<b>${usd(statement.totals.credits) || '$0.00'}</b></div><div>Closing balance<b>${usd(statement.closing) || '$0.00'}</b></div></div>
<table><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th>Details</th><th class="n">Invoiced</th><th class="n">Paid or credit</th><th class="n">Balance</th></tr></thead><tbody>${rows || '<tr><td colspan="7">No activity in this period.</td></tr>'}</tbody></table>
${sched ? `<h2>Scheduled payments (not sent yet)</h2><table><thead><tr><th>Date</th><th>Reference</th><th>Details</th><th class="n">Amount</th></tr></thead><tbody>${sched}</tbody></table>` : ''}
<h2>Open invoices</h2><table><thead><tr><th>Invoice date</th><th>Due</th><th>Invoice</th><th class="n">Amount</th><th class="n">Still owed</th></tr></thead><tbody>${open || '<tr><td colspan="5">None.</td></tr>'}</tbody>
<tfoot><tr><th colspan="4">Total still owed</th><th class="n">${usd(statement.openTotal) || '$0.00'}</th></tr></tfoot></table>
<script>window.onload=function(){setTimeout(function(){window.print()},400)}</script></body></html>`;
  const w = window.open('', '_blank');
  if (!w) { alert('Allow pop-ups for this site to print the statement.'); return; }
  w.document.open();
  w.document.write(html);
  w.document.close();
}
