// Turns the Pay Plan view (ap_pay_plan_view) into dated items for the Calendar tab.
//
// Item kinds:
//   planned    a planned payment not yet in BILL
//   missed     a planned payment whose date passed without a BILL payment (shown on today)
//   scheduled  a payment scheduled in BILL that is part of a plan
//   paid       a plan payment that BILL has paid
//   bill       a BILL payment on the bill that is not part of any plan
//   due        a bill with no plan: what is owed, on its due date (past due: on today)
//
// "Out" items (everything except due) are money we expect to leave the bank.
// "due" items are bills nobody has planned yet.

export const KIND_LABELS = {
  planned: 'Planned',
  missed: 'Missed',
  scheduled: 'Scheduled in BILL',
  paid: 'Paid',
  bill: 'In BILL, not in plan',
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
    // BILL payments that no plan installment covers (for example scheduled in BILL by hand).
    for (const p of b.payments || []) {
      if (p.linked) continue;
      items.push({
        key: `p-${p.id}-${b.id}`, kind: p.process_date && p.process_date < today ? 'paid' : 'bill',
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

// Totals for a list of items: money going out, and bills due with no plan.
export function totals(items) {
  let out = 0;
  let due = 0;
  for (const x of items) {
    if (x.kind === 'due') due += x.amount;
    else out += x.amount;
  }
  return { out: Math.round(out * 100) / 100, due: Math.round(due * 100) / 100 };
}
