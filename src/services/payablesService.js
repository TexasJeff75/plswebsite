import { supabase } from '../lib/supabase';
import { schedule as debtSchedule } from '../components/payables/debtMath';

// Debts tab payments (counted debts only), by Cash Flow week (Sunday start).
// Payments due from today on; earlier weeks use the bank's actual numbers.
function debtWeeks(debts, from, to) {
  const yesterday = new Date(Date.now() - 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const sunday = (iso) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - d.getUTCDay());
    return d.toISOString().slice(0, 10);
  };
  return debts.filter((d) => d.in_cash_flow === true).map((d) => {
    const weeks = {};
    for (const p of debtSchedule(d, yesterday).payments) {
      const w = sunday(p.date);
      if (w < from || w > to) continue;
      weeks[w] = { planned: Math.round(((weeks[w]?.planned || 0) + p.amount) * 100) / 100 };
    }
    return { vendor_id: `debt-${d.id}`, debt_id: d.id, vendor_name: d.name, group: 'vendors', weeks };
  }).filter((r) => Object.keys(r.weeks).length);
}

async function functionError(error) {
  // FunctionsHttpError keeps the response; surface the function's own message.
  try {
    const body = await error.context?.json();
    if (body?.error) return new Error(body.error);
  } catch {
    // fall through
  }
  return error;
}

export const payablesService = {
  async getFilterOptions() {
    const { data, error } = await supabase.rpc('ap_filter_options');
    if (error) throw error;
    return data;
  },

  async getSpendDashboard({ from, to, basis, vendorId, chartOfAccountId, departmentId, accountingClassId, locationId, groupBy }) {
    const { data, error } = await supabase.rpc('ap_spend_dashboard', {
      p_from: from,
      p_to: to,
      p_basis: basis,
      p_vendor_id: vendorId || null,
      p_chart_of_account_id: chartOfAccountId || null,
      p_department_id: departmentId || null,
      p_accounting_class_id: accountingClassId || null,
      p_location_id: locationId || null,
      p_group_by: groupBy,
    });
    if (error) throw error;
    return data;
  },

  // Everything the Statements tab needs: vendors, bills, payments and credits.
  // Reads in pages of 1,000 rows, the most Supabase returns at once.
  async getStatementData() {
    const all = async (table, cols, filter) => {
      const out = [];
      for (let start = 0; ; start += 1000) {
        let q = supabase.from(table).select(cols).order('id').range(start, start + 999);
        if (filter) q = filter(q);
        const { data, error } = await q;
        if (error) throw error;
        out.push(...(data || []));
        if (!data || data.length < 1000) return out;
      }
    };
    const [vendors, bills, payments, credits] = await Promise.all([
      all('ap_vendors', 'id, name, email, city, state, archived'),
      all('ap_bills', 'id, vendor_id, vendor_name, invoice_number, invoice_date, due_date, amount, due_amount, description', (q) => q.eq('archived', false)),
      all('ap_payments', 'id, vendor_id, vendor_name, amount, process_date, single_status, confirmation_number, transaction_number, description, ap_payment_bills(bill_id, amount)'),
      all('ap_vendor_credits', 'id, vendor_id, reference_number, credit_date, amount, description', (q) => q.eq('archived', false)),
    ]);
    return { vendors, bills, payments, credits };
  },

  async getVendorDetail(vendorId) {
    const { data, error } = await supabase.rpc('ap_vendor_detail', { p_vendor_id: vendorId });
    if (error) throw error;
    return data;
  },

  // Matches synced BILL payments to Pay Plan installments and updates statuses.
  async refreshPayPlans() {
    const { error } = await supabase.rpc('ap_refresh_pay_plans');
    if (error) throw error;
  },

  async getForecast() {
    const { data, error } = await supabase.rpc('ap_forecast');
    if (error) throw error;
    return data;
  },

  // BILL payments with a process date from `from` to `to` (YYYY-MM-DD), with the
  // bills each one paid. Canceled, voided and failed payments are left out.
  async getPaymentsBetween(from, to) {
    const DEAD = ['CANCELED', 'CANCELLATION_IN_PROGRESS', 'VOIDED', 'VOID_PENDING', 'FUNDING_FAILED_VOIDED',
      'FUNDING_FAILED_ACTION_NEEDED', 'DISBURSEMENT_FAILED_ACTION_NEEDED', 'DISBURSEMENT_FAILED_VENDOR_BANK_REJECTED'];
    const { data, error } = await supabase
      .from('ap_payments')
      .select('id, vendor_name, amount, process_date, single_status, ap_payment_bills(bill_id, amount)')
      .gte('process_date', from)
      .lte('process_date', to)
      .order('process_date');
    if (error) throw error;
    const payments = (data || []).filter((p) => !DEAD.includes(p.single_status || ''));
    const billIds = [...new Set(payments.flatMap((p) => (p.ap_payment_bills || []).map((b) => b.bill_id)))];
    let invoices = {};
    if (billIds.length) {
      const { data: bills, error: billError } = await supabase.from('ap_bills').select('id, invoice_number').in('id', billIds);
      if (billError) throw billError;
      invoices = Object.fromEntries((bills || []).map((b) => [b.id, b.invoice_number]));
    }
    return payments.map((p) => ({
      ...p,
      bills: (p.ap_payment_bills || []).map((b) => ({ ...b, invoice_number: invoices[b.bill_id] || null })),
    }));
  },

  async getPayPlanView() {
    const { data, error } = await supabase.rpc('ap_pay_plan_view');
    if (error) throw error;
    return data;
  },

  async savePayPlan({ billId, planType, installments, notes }) {
    const { data, error } = await supabase.rpc('ap_save_pay_plan', {
      p_bill_id: billId,
      p_plan_type: planType,
      p_installments: installments,
      p_notes: notes || null,
    });
    if (error) throw error;
    return data;
  },

  // action: 'hold' | 'unhold' | 'review' | 'clear_review'. Returns { updated, skipped: [{ bill_id, reason }] }.
  async bulkUpdateBills(billIds, action, note) {
    const { data, error } = await supabase.rpc('ap_bulk_update_bills', { p_bill_ids: billIds, p_action: action, p_note: note || null });
    if (error) throw error;
    return data;
  },

  // Each bill gets one planned payment on plannedDate for what is still owed.
  async bulkPlanBills(billIds, plannedDate) {
    const { data, error } = await supabase.rpc('ap_bulk_plan_bills', { p_bill_ids: billIds, p_planned_date: plannedDate });
    if (error) throw error;
    return data;
  },

  // Takes one planned payment (not yet in BILL) off its bill's plan.
  async removeInstallment(installmentId) {
    const { data, error } = await supabase.rpc('ap_remove_installment', { p_installment_id: installmentId });
    if (error) throw error;
    return data;
  },

  async deletePayPlan(billId) {
    const { error } = await supabase.rpc('ap_delete_pay_plan', { p_bill_id: billId });
    if (error) throw error;
  },

  // Pass paymentId = null to unlink.
  async linkInstallment(installmentId, paymentId) {
    const { error } = await supabase.rpc('ap_link_installment', {
      p_installment_id: installmentId,
      p_payment_id: paymentId,
    });
    if (error) throw error;
  },

  async saveCashSettings({ startingCash, minCash }) {
    const { error } = await supabase.rpc('ap_save_settings', {
      p_starting_cash: startingCash === '' || startingCash === null ? null : Number(startingCash),
      p_min_cash: minCash === '' || minCash === null ? null : Number(minCash),
    });
    if (error) throw error;
  },

  // Weekly release (bill-pay function, separate full-access BILL app).
  async releaseCheck(installmentIds) {
    const { data, error } = await supabase.functions.invoke('bill-pay', { method: 'POST', body: { action: 'check', installmentIds } });
    if (error) throw await functionError(error);
    return data;
  },

  async releasePayments({ installmentIds, fundingAccountId, confirmLarge }) {
    const { data, error } = await supabase.functions.invoke('bill-pay', {
      method: 'POST',
      body: { action: 'release', installmentIds, fundingAccountId, confirmLarge },
    });
    if (error) throw await functionError(error);
    return data;
  },

  async getDefaultFundingAccount() {
    const { data, error } = await supabase.from('ap_settings').select('default_funding_account_id').eq('id', 1).maybeSingle();
    if (error) throw error;
    return data?.default_funding_account_id || null;
  },

  async setDefaultFundingAccount(fundingAccountId) {
    const { error } = await supabase.rpc('ap_set_default_funding_account', { p_funding_account_id: fundingAccountId });
    if (error) throw error;
  },

  async cancelReleasedPayment(installmentId) {
    const { data, error } = await supabase.functions.invoke('bill-pay', { method: 'POST', body: { action: 'cancel', installmentId } });
    if (error) throw await functionError(error);
    return data;
  },

  // ── Cash flow (weekly grid, weeks start on Sunday) ──
  async getCashFlow({ from, to }) {
    const [{ data, error }, debts] = await Promise.all([
      supabase.rpc('ap_cash_flow', { p_from: from, p_to: to }),
      supabase.from('ap_debts').select('*').eq('active', true),
    ]);
    if (error) throw error;
    return { ...data, debts: debtWeeks(debts.error ? [] : debts.data || [], data.from, data.to) };
  },

  async setDebtCashFlow(id, on) {
    const { error } = await supabase.rpc('ap_set_debt_cash_flow', { p_id: id, p_on: !!on });
    if (error) throw error;
  },

  async getCashSettings() {
    const { data, error } = await supabase.from('ap_settings').select('starting_cash, starting_cash_week, min_cash').eq('id', 1).maybeSingle();
    if (error) throw error;
    return data || {};
  },

  async saveCashStart({ amount, week, minCash }) {
    const { error } = await supabase.rpc('ap_set_cash_start', {
      p_amount: amount === '' || amount === null ? null : Number(amount),
      p_week: week || null,
      p_min_cash: minCash === '' || minCash === null ? null : Number(minCash),
    });
    if (error) throw error;
  },

  async saveCashLine({ id, name, direction }) {
    const { data, error } = await supabase.rpc('ap_save_cash_line', { p_id: id || null, p_name: name, p_direction: direction });
    if (error) throw error;
    return data;
  },

  async deleteCashLine(id) {
    const { error } = await supabase.rpc('ap_delete_cash_line', { p_id: id });
    if (error) throw error;
  },

  // amounts: [{ week_start, amount }]; 0 or empty clears a week.
  async setCashAmounts(lineId, amounts) {
    const { error } = await supabase.rpc('ap_set_cash_amounts', { p_line_id: lineId, p_amounts: amounts });
    if (error) throw error;
  },

  async setCashActual(week, amount) {
    const { error } = await supabase.rpc('ap_set_cash_actual', { p_week: week, p_amount: amount === '' || amount === null ? null : Number(amount) });
    if (error) throw error;
  },

  async setVendorGroup(vendorId, group) {
    const { error } = await supabase.rpc('ap_set_vendor_group', { p_vendor_id: vendorId, p_group: group });
    if (error) throw error;
  },

  async saveRecurringCost({ id, vendorId, amount, frequency, daysOfMonth, startDate, endDate, notes, active }) {
    const { data, error } = await supabase.rpc('ap_save_recurring_cost', {
      p_id: id || null, p_vendor_id: vendorId, p_amount: Number(amount), p_frequency: frequency,
      p_days_of_month: daysOfMonth || [], p_start_date: startDate, p_end_date: endDate || null,
      p_notes: notes || null, p_active: active !== false,
    });
    if (error) throw error;
    return data;
  },

  // Debts tab: debts outside BILL (bank loans, cards, loans from people).
  async getDebts() {
    const { data, error } = await supabase.from('ap_debts').select('*').order('name');
    if (error) throw error;
    return data || [];
  },

  async saveDebt(d) {
    const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
    const { data, error } = await supabase.rpc('ap_save_debt', {
      p_id: d.id || null, p_name: d.name, p_lender: d.lender || null, p_kind: d.kind || 'loan',
      p_balance: num(d.balance), p_balance_as_of: d.balance_as_of, p_apr: num(d.apr) || 0,
      p_payment: num(d.payment) || 0, p_payment_day: num(d.payment_day), p_payoff_date: d.payoff_date || null,
      p_original_amount: num(d.original_amount), p_notes: d.notes || null, p_active: d.active !== false,
    });
    if (error) throw error;
    return data;
  },

  async deleteDebt(id) {
    const { error } = await supabase.rpc('ap_delete_debt', { p_id: id });
    if (error) throw error;
  },

  // Loans: a vendor's invoices packaged into one repayment schedule (Pay Plan tab).
  async getLoans() {
    const { data, error } = await supabase.rpc('ap_loans_view');
    if (error) throw error;
    return data || [];
  },

  async saveLoan({ id, vendorId, billIds, startDate, months, daysOfMonth, annualRate, name, notes, today }) {
    const { data, error } = await supabase.rpc('ap_save_loan', {
      p_id: id || null, p_vendor_id: vendorId, p_bill_ids: billIds, p_start_date: startDate,
      p_months: Number(months), p_days_of_month: daysOfMonth, p_annual_rate: Number(annualRate) || 0,
      p_name: name || null, p_notes: notes || null, p_today: today || null,
    });
    if (error) throw error;
    return data;
  },

  async deleteLoan(id) {
    const { error } = await supabase.rpc('ap_delete_loan', { p_id: id });
    if (error) throw error;
  },

  async deleteRecurringCost(id) {
    const { error } = await supabase.rpc('ap_delete_recurring_cost', { p_id: id });
    if (error) throw error;
  },

  async setVendorPriority(vendorId, high) {
    const { error } = await supabase.rpc('ap_set_vendor_priority', { p_vendor_id: vendorId, p_high: !!high });
    if (error) throw error;
  },

  // Moves a vendor's planned payments (not yet in BILL) from one week to another
  // and updates each invoice's pay plan. Returns { moved, amount, bills }.
  async moveVendorWeek(vendorId, fromWeek, toWeek) {
    const { data, error } = await supabase.rpc('ap_move_vendor_week', { p_vendor_id: vendorId, p_from_week: fromWeek, p_to_week: toWeek });
    if (error) throw error;
    return data;
  },

  // Newest daily snapshot of the operating bank account (Bank tab).
  async getBankSnapshot(last4 = '5761') {
    const { data, error } = await supabase.rpc('ap_bank_snapshot_latest', { p_account_last4: last4 });
    if (error) throw error;
    return data;
  },

  // Removes all copied BILL data and pay plans (for switching sandbox to production).
  async clearBillData() {
    const { data, error } = await supabase.rpc('ap_clear_bill_data');
    if (error) throw error;
    return data;
  },

  // Runs the bill-sync function until it reports nothing left to copy.
  // A first sync of a large BILL account can take several rounds.
  async runSync(onProgress) {
    const totals = {};
    for (let round = 1; round <= 20; round++) {
      const { data, error } = await supabase.functions.invoke('bill-sync', { method: 'POST', body: {} });
      if (error) throw await functionError(error);
      for (const [key, n] of Object.entries(data?.counts || {})) totals[key] = (totals[key] || 0) + n;
      onProgress?.({ round, totals, more: !!data?.more });
      if (!data?.more) return { totals, status: data?.status };
    }
    return { totals, status: 'partial' };
  },
};
