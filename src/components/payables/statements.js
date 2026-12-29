// Vendor statements: invoices, payments and credits for one vendor, in date
// order, with a running balance. Plain functions, no React, so they can be tested.
// Dates are 'YYYY-MM-DD' strings.

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// BILL payment statuses. "Dead" payments never went out; "pending" ones have not gone out yet.
export const DEAD_PAYMENT = ['CANCELED', 'CANCELLATION_IN_PROGRESS', 'VOIDED', 'VOID_PENDING', 'FUNDING_FAILED_VOIDED',
  'FUNDING_FAILED_ACTION_NEEDED', 'DISBURSEMENT_FAILED_ACTION_NEEDED', 'DISBURSEMENT_FAILED_VENDOR_BANK_REJECTED'];
export const PENDING_PAYMENT = ['SCHEDULED', 'WAITING_ON_APPROVAL', 'READY_TO_FUND'];
export const isDead = (s) => DEAD_PAYMENT.includes(s || '');
export const isPending = (s) => PENDING_PAYMENT.includes(s || '');

const ORDER = { invoice: 0, credit: 1, payment: 2 };

// Every dated entry for one vendor. Scheduled payments are kept apart: they
// have not gone out, so they don't lower the balance yet.
export function vendorEntries({ bills = [], payments = [], credits = [] }) {
  const invoiceNo = Object.fromEntries(bills.map((b) => [b.id, b.invoice_number || 'No number']));
  const entries = [];
  const scheduled = [];
  for (const b of bills) {
    entries.push({
      kind: 'invoice', date: b.invoice_date || b.due_date || '', ref: b.invoice_number || 'No number',
      detail: [b.description, b.due_date ? `due ${b.due_date}` : ''].filter(Boolean).join(' · '),
      charge: round2(b.amount), credit: 0, id: b.id,
    });
  }
  for (const p of payments) {
    if (isDead(p.single_status)) continue;
    const paid = (p.ap_payment_bills || []).map((x) => invoiceNo[x.bill_id] || 'another invoice');
    const row = {
      kind: 'payment', date: p.process_date || '', ref: p.confirmation_number || p.transaction_number || 'Payment',
      detail: paid.length ? `Paid ${[...new Set(paid)].join(', ')}` : (p.description || ''),
      charge: 0, credit: round2(p.amount), id: p.id, status: p.single_status,
    };
    (isPending(p.single_status) ? scheduled : entries).push(row);
  }
  for (const c of credits) {
    entries.push({
      kind: 'credit', date: c.credit_date || '', ref: c.reference_number || 'Credit',
      detail: c.description || 'Vendor credit', charge: 0, credit: round2(c.amount), id: c.id,
    });
  }
  const byDate = (a, b) => a.date.localeCompare(b.date) || ORDER[a.kind] - ORDER[b.kind] || a.ref.localeCompare(b.ref);
  return { entries: entries.sort(byDate), scheduled: scheduled.sort(byDate) };
}

// A statement for `from` to `to` (either can be empty for no limit).
export function buildStatement(data, from = '', to = '') {
  const { entries, scheduled } = vendorEntries(data);
  let opening = 0;
  const lines = [];
  for (const e of entries) {
    if (to && e.date > to) continue;
    if (from && e.date < from) { opening = round2(opening + e.charge - e.credit); continue; }
    lines.push(e);
  }
  let bal = opening;
  const totals = { invoiced: 0, paid: 0, credits: 0 };
  for (const l of lines) {
    bal = round2(bal + l.charge - l.credit);
    l.balance = bal;
    if (l.kind === 'invoice') totals.invoiced = round2(totals.invoiced + l.charge);
    if (l.kind === 'payment') totals.paid = round2(totals.paid + l.credit);
    if (l.kind === 'credit') totals.credits = round2(totals.credits + l.credit);
  }
  const open = (data.bills || []).filter((b) => Number(b.due_amount) > 0.005)
    .map((b) => ({ id: b.id, ref: b.invoice_number || 'No number', date: b.invoice_date, due: b.due_date, amount: round2(b.amount), open: round2(b.due_amount) }))
    .sort((a, b) => (a.due || '').localeCompare(b.due || ''));
  const openTotal = round2(open.reduce((s, b) => s + b.open, 0));
  const scheduledInRange = scheduled.filter((s) => !to || s.date <= to);
  return { opening, lines, closing: bal, totals, open, openTotal, scheduled: scheduledInRange };
}

// One summary row per vendor (all time), largest balance first.
export function vendorSummaries({ vendors = [], bills = [], payments = [], credits = [] }) {
  const rows = new Map();
  const row = (id, name) => {
    if (!rows.has(id)) rows.set(id, { vendor_id: id, name: name || 'Unknown vendor', invoiced: 0, paid: 0, credits: 0, scheduled: 0, open: 0, invoices: 0, last: '' });
    return rows.get(id);
  };
  const names = Object.fromEntries(vendors.map((v) => [v.id, v.name]));
  const touch = (r, d) => { if (d && d > r.last) r.last = d; };
  for (const b of bills) {
    const r = row(b.vendor_id, names[b.vendor_id] || b.vendor_name);
    r.invoiced += Number(b.amount) || 0; r.open += Number(b.due_amount) || 0; r.invoices += 1; touch(r, b.invoice_date);
  }
  for (const p of payments) {
    if (isDead(p.single_status)) continue;
    const r = row(p.vendor_id, names[p.vendor_id] || p.vendor_name);
    if (isPending(p.single_status)) r.scheduled += Number(p.amount) || 0;
    else { r.paid += Number(p.amount) || 0; touch(r, p.process_date); }
  }
  for (const c of credits) {
    const r = row(c.vendor_id, names[c.vendor_id]);
    r.credits += Number(c.amount) || 0; touch(r, c.credit_date);
  }
  return [...rows.values()].map((r) => ({
    ...r, invoiced: round2(r.invoiced), paid: round2(r.paid), credits: round2(r.credits), scheduled: round2(r.scheduled),
    open: round2(r.open), balance: round2(r.invoiced - r.paid - r.credits),
  })).sort((a, b) => b.balance - a.balance || a.name.localeCompare(b.name));
}
