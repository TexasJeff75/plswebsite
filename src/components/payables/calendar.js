// Turns the Pay Plan view (ap_pay_plan_view) into dated items for the Calendar tab.
//
// Item kinds:
//   planned    a planned payment not yet in BILL
//   missed     a planned payment whose date passed without a BILL payment (shown on today)
//   scheduled  a payment scheduled in BILL that is part of a plan
//   paid       a plan payment that BILL has paid
//   bill       a BILL payment on a bill with no plan (scheduled in BILL by hand)
//   unlinked   a BILL payment on a planned bill that is not linked to an installment yet.
//              Not counted in totals: the plan's installment already counts that money.
//   due        a bill with no plan: what is owed, on its due date (past due: on today)
//
// "Out" items (everything except due and unlinked) are money we expect to leave the bank.
// "due" items are bills nobody has planned yet.

export const KIND_LABELS = {
  planned: 'Planned',
  missed: 'Missed',
  scheduled: 'Scheduled in BILL',
  paid: 'Paid',
  bill: 'In BILL, no plan',
  unlinked: 'In BILL, needs linking',
  due: 'Due, not planned',
};

export function buildCalendarItems(bills, today) {
  const items = [];
  for (const b of bills || []) {
    const plan = b.plan;
    if (plan && plan.plan_type !== 'hold') {
      for (const i of plan.installments || []) {
        let kind = i.status;
        let date = i.bill_process_date || i.planned_date;
        if (kind === 'missed') date = today;
        if (!['planned', 'missed', 'scheduled', 'paid'].includes(kind)) kind = 'planned';
        items.push({
          key: `i-${i.id}`, kind, date, amount: Number(i.amount) || 0, bill: b,
          plannedDate: i.planned_date, seq: i.seq, count: plan.installments.length,
          paymentStatus: i.payment_status,
        });
      }
    }
    // BILL payments that no plan installment covers.
    const planned = plan && plan.plan_type !== 'hold';
    for (const p of b.payments || []) {
      if (p.linked) continue;
      const past = p.process_date && p.process_date < today;
      // On a planned bill, a payment made after the plan started belongs to an installment
      // that is not linked yet (the Pay Plan tab asks you to link it). Counting it here as
      // well would count the same money twice.
      let kind = past ? 'paid' : 'bill';
      if (planned && !p.before_plan && !past) kind = 'unlinked';
      items.push({
        key: `p-${p.id}-${b.id}`, kind,
        date: p.process_date, amount: Number(p.amount) || 0, bill: b, paymentStatus: p.status, unplanned: true,
      });
    }
    if (!plan && Number(b.due_amount) > 0) {
      const pastDue = !!b.due_date && b.due_date < today;
      items.push({
        key: `d-${b.id}`, kind: 'due', date: !b.due_date || pastDue ? today : b.due_date,
        amount: Number(b.due_amount) || 0, bill: b, pastDue, noDueDate: !b.due_date,
      });
    }
  }
  return items.filter((x) => x.date).sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
}

// Totals for a list of items:
//   out      money going out (the same as the Pay Plan week totals, plus `extra`)
//   extra    the part of `out` scheduled in BILL on bills with no plan (not on the Pay Plan list)
//   due      bills with no plan and nothing scheduled
const r2 = (n) => Math.round(n * 100) / 100;
export function totals(items) {
  let out = 0;
  let extra = 0;
  let due = 0;
  for (const x of items) {
    if (x.kind === 'due') due += x.amount;
    else if (x.kind === 'unlinked') continue;
    else {
      out += x.amount;
      if (x.kind === 'bill') extra += x.amount;
    }
  }
  return { out: r2(out), extra: r2(extra), due: r2(due) };
}
