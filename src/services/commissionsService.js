import { supabase } from '../lib/supabase';

export const salesRepsService = {
  async getAll() {
    const { data, error } = await supabase
      .from('sales_reps')
      .select('*')
      .order('name');
    if (error) throw error;
    return data;
  },

  async getById(id) {
    const { data, error } = await supabase
      .from('sales_reps')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  async create(rep) {
    const { data, error } = await supabase
      .from('sales_reps')
      .insert(rep)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async update(id, updates) {
    const { data, error } = await supabase
      .from('sales_reps')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async delete(id) {
    const { error } = await supabase
      .from('sales_reps')
      .delete()
      .eq('id', id);
    if (error) throw error;
  }
};

export const commissionRulesService = {
  // Returns rules where sales_rep_id matches (who gets paid).
  // Pass salesRepId to scope to one payee; omit for all rules.
  async getAll(salesRepId = null) {
    let query = supabase
      .from('commission_rules')
      .select('*, sales_reps:sales_rep_id(name, email), trigger_rep:applies_to_sales_rep_id(name)')
      .order('priority', { ascending: false });
    if (salesRepId) query = query.eq('sales_rep_id', salesRepId);
    const { data, error } = await query;
    if (error) throw error;
    return data;
  },

  async create(rule) {
    const { data, error } = await supabase
      .from('commission_rules')
      .insert(rule)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async update(id, updates) {
    const { data, error } = await supabase
      .from('commission_rules')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async delete(id) {
    const { error } = await supabase
      .from('commission_rules')
      .delete()
      .eq('id', id);
    if (error) throw error;
  }
};

export const commissionPeriodsService = {
  async getAll() {
    const { data, error } = await supabase
      .from('commission_periods')
      .select('*')
      .order('start_date', { ascending: false });
    if (error) throw error;
    return data;
  },

  async create(period) {
    const { data, error } = await supabase
      .from('commission_periods')
      .insert(period)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async update(id, updates) {
    const { data, error } = await supabase
      .from('commission_periods')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }
};

export const qboInvoicesService = {
  async getAll(filters = {}) {
    let query = supabase
      .from('qbo_invoices')
      .select(`
        *,
        sales_reps(id, name, email),
        commission_periods(id, name, start_date, end_date)
      `)
      .order('invoice_date', { ascending: false });

    if (filters.salesRepId) query = query.eq('sales_rep_id', filters.salesRepId);
    if (filters.periodId) query = query.eq('commission_period_id', filters.periodId);
    if (filters.status) query = query.eq('status', filters.status);
    if (filters.paidOnly) query = query.eq('ar_paid', 'Paid');
    if (filters.dateFrom) query = query.gte('invoice_date', filters.dateFrom);
    if (filters.dateTo) query = query.lte('invoice_date', filters.dateTo);

    const { data, error } = await query;
    if (error) throw error;
    return data;
  },

  async getById(id) {
    const { data, error } = await supabase
      .from('qbo_invoices')
      .select(`
        *,
        sales_reps(id, name, email),
        qbo_invoice_line_items(*),
        commission_calculations(*)
      `)
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  async assignSalesRep(invoiceId, salesRepId) {
    const { data, error } = await supabase
      .from('qbo_invoices')
      .update({ sales_rep_id: salesRepId, updated_at: new Date().toISOString() })
      .eq('id', invoiceId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async assignPeriod(invoiceId, periodId) {
    const { data, error } = await supabase
      .from('qbo_invoices')
      .update({ commission_period_id: periodId, updated_at: new Date().toISOString() })
      .eq('id', invoiceId)
      .select()
      .single();
    if (error) throw error;
    return data;
  }
};

export const commissionCalculationsService = {
  // Finds the best matching rule from `rules` for the given invoice.
  // `salesRep` is the *payee* rep. Rules are already scoped to this payee.
  // `invoice.sales_rep_id` is the rep whose name is on the invoice (may differ).
  matchRule(invoice, salesRep, rules) {
    const invoiceDate = invoice.transaction_date || invoice.invoice_date;
    const customerName = (invoice.customer_name || '').toLowerCase();
    const productService = (invoice.product_service || '').toLowerCase();
    const invoiceRepId = invoice.sales_rep_id;

    const matched = rules.filter(r => {
      if (!r.is_active) return false;

      // applies_to_sales_rep_id: the rule only fires on invoices belonging to this rep.
      // If null, fires on any rep's invoices.
      if (r.applies_to_sales_rep_id && r.applies_to_sales_rep_id !== invoiceRepId) return false;

      const custFilter = (r.applies_to_customer_name || '').trim().toLowerCase();
      const prodFilter = (r.applies_to_product_code || '').trim().toLowerCase();

      // A general rule (no customer, product or trigger-rep filter) only covers the
      // payee's own invoices. Without this, a rep with one filtered rule plus one
      // general rule earned on every paid invoice in the period, from every rep.
      if (!r.applies_to_sales_rep_id && !custFilter && !prodFilter && invoiceRepId !== salesRep?.id) return false;

      if (custFilter && !customerName.includes(custFilter)) return false;
      if (prodFilter && !productService.includes(prodFilter)) return false;
      if (r.effective_from && invoiceDate && invoiceDate < r.effective_from) return false;
      if (r.effective_to && invoiceDate && invoiceDate > r.effective_to) return false;
      return true;
    }).sort((a, b) => {
      // More specific rules win: customer filter (2pts) + product filter (2pts) + rep trigger (1pt)
      const score = r =>
        ((r.applies_to_customer_name || '').trim() ? 2 : 0) +
        ((r.applies_to_product_code || '').trim() ? 2 : 0) +
        (r.applies_to_sales_rep_id ? 1 : 0);
      const diff = score(b) - score(a);
      return diff !== 0 ? diff : b.priority - a.priority;
    });

    return matched[0] ?? null;
  },

  async calculateForInvoice(invoice, salesRep, rules) {
    const applicableRule = this.matchRule(invoice, salesRep, rules);
    const rate = applicableRule?.commission_rate ?? salesRep.default_commission_rate;
    const commissionableAmount = invoice.total_amount;
    const commissionAmount = parseFloat((commissionableAmount * rate).toFixed(2));

    return {
      invoice_id: invoice.id,
      sales_rep_id: salesRep.id,
      commission_rule_id: applicableRule?.id ?? null,
      commission_period_id: invoice.commission_period_id,
      commissionable_amount: commissionableAmount,
      commission_rate: rate,
      commission_amount: commissionAmount,
      status: 'Calculated'
    };
  },

  async saveCalculation(calc) {
    const { data, error } = await supabase
      .from('commission_calculations')
      .upsert(calc, { onConflict: 'invoice_id,sales_rep_id' })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async getForPeriod(periodId, salesRepId) {
    let query = supabase
      .from('commission_calculations')
      .select(`
        *,
        qbo_invoices(invoice_number, customer_name, invoice_date, total_amount, status),
        commission_rules(name, rule_type)
      `)
      .eq('commission_period_id', periodId);
    if (salesRepId) query = query.eq('sales_rep_id', salesRepId);
    const { data, error } = await query;
    if (error) throw error;
    return data;
  }
};

export const commissionReportsService = {
  async getHistoryForRep(salesRepId) {
    const { data, error } = await supabase
      .from('commission_reports')
      .select(`
        id, report_number, status, created_at, approved_at, period_start, period_end,
        total_invoices, total_invoice_amount, total_commission_amount, rejection_reason,
        commission_periods(id, name),
        commission_report_items(invoice_id)
      `)
      .eq('sales_rep_id', salesRepId)
      .neq('status', 'rejected')
      .neq('status', 'Rejected')
      .order('period_start', { ascending: true });
    if (error) throw error;
    return (data || []).map(r => ({
      ...r,
      unique_invoice_count: new Set((r.commission_report_items || []).map(i => i.invoice_id).filter(Boolean)).size
    }));
  },

  async getAll(filters = {}) {
    let query = supabase
      .from('commission_reports')
      .select(`
        *,
        sales_reps(id, name, email),
        commission_periods(id, name)
      `)
      .order('created_at', { ascending: false });

    if (filters.salesRepId) query = query.eq('sales_rep_id', filters.salesRepId);
    if (filters.status) query = query.eq('status', filters.status);
    if (filters.periodId) query = query.eq('commission_period_id', filters.periodId);

    const { data, error } = await query;
    if (error) throw error;
    return data;
  },

  async getById(id) {
    const { data, error } = await supabase
      .from('commission_reports')
      .select(`
        *,
        sales_reps(*),
        commission_periods(*),
        commission_report_items(
          *,
          qbo_invoices(invoice_number, num, customer_name, invoice_date, transaction_date, total_amount, status, ar_paid, product_service)
        )
      `)
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    if (data?.commission_report_items) {
      data.commission_report_items = data.commission_report_items.slice().sort((a, b) => {
        const dateA = new Date(a.qbo_invoices?.transaction_date || a.qbo_invoices?.invoice_date || 0).getTime();
        const dateB = new Date(b.qbo_invoices?.transaction_date || b.qbo_invoices?.invoice_date || 0).getTime();
        if (dateA !== dateB) return dateA - dateB;
        const numA = (a.qbo_invoices?.num || a.qbo_invoices?.invoice_number || '').toLowerCase();
        const numB = (b.qbo_invoices?.num || b.qbo_invoices?.invoice_number || '').toLowerCase();
        return numA.localeCompare(numB, undefined, { numeric: true });
      });
    }
    return data;
  },

  async deleteDraftsForRepPeriod(salesRepId, periodId) {
    const { data: drafts, error: fetchErr } = await supabase
      .from('commission_reports')
      .select('id')
      .eq('sales_rep_id', salesRepId)
      .eq('commission_period_id', periodId)
      .eq('status', 'Draft');
    if (fetchErr) throw fetchErr;
    if (!drafts || drafts.length === 0) return;
    const ids = drafts.map(d => d.id);
    await supabase.from('commission_report_items').delete().in('report_id', ids);
    await supabase.from('commission_reports').delete().in('id', ids);
  },

  async generateReport(salesRepId, periodId, calculations) {
    const period = calculations[0]?.commission_periods;
    const totalInvoices = calculations.length;
    // DB numeric fields come back as strings — coerce to float before summing
    const totalInvoiceAmount = calculations.reduce((sum, c) => sum + parseFloat(c.qbo_invoices?.total_amount ?? 0), 0);
    const totalCommissionableAmount = calculations.reduce((sum, c) => sum + parseFloat(c.commissionable_amount ?? 0), 0);
    const totalCommissionAmount = calculations.reduce((sum, c) => sum + parseFloat(c.commission_amount ?? 0), 0);

    const reportNumber = `CR-${Date.now()}`;

    const { data: report, error: reportError } = await supabase
      .from('commission_reports')
      .insert({
        report_number: reportNumber,
        sales_rep_id: salesRepId,
        commission_period_id: periodId,
        period_start: period?.start_date ?? new Date().toISOString().split('T')[0],
        period_end: period?.end_date ?? new Date().toISOString().split('T')[0],
        total_invoices: totalInvoices,
        total_invoice_amount: parseFloat(totalInvoiceAmount.toFixed(2)),
        total_commissionable_amount: parseFloat(totalCommissionableAmount.toFixed(2)),
        total_commission_amount: parseFloat(totalCommissionAmount.toFixed(2)),
        status: 'Draft'
      })
      .select()
      .single();

    if (reportError) throw reportError;

    const items = calculations.map(c => ({
      report_id: report.id,
      invoice_id: c.invoice_id,
      calculation_id: c.id,
      commissionable_amount: c.commissionable_amount,
      commission_rate: c.commission_rate,
      commission_amount: c.commission_amount,
      is_included: c.status !== 'Excluded'
    }));

    const { error: itemsError } = await supabase
      .from('commission_report_items')
      .insert(items);

    if (itemsError) throw itemsError;

    return report;
  },

  async updateStatus(id, status, extra = {}) {
    const { data, error } = await supabase
      .from('commission_reports')
      .update({ status, ...extra, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async approve(id, userId) {
    return commissionReportsService.updateStatus(id, 'Approved', {
      approved_by: userId,
      approved_at: new Date().toISOString()
    });
  },

  async reject(id, reason) {
    return commissionReportsService.updateStatus(id, 'Rejected', {
      rejection_reason: reason
    });
  },

  async markEmailed(id) {
    return commissionReportsService.updateStatus(id, 'Emailed', {
      emailed_at: new Date().toISOString()
    });
  },

  async sendEmail(reportId) {
    const { data: { session } } = await supabase.auth.getSession();
    const url = '/.netlify/functions/send-commission-report';
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${session?.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reportId }),
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.details || result.error || 'Failed to send email');
    }
    return result;
  },

  async updateBillComPayable(id, payableId) {
    return commissionReportsService.updateStatus(id, 'Paid', {
      billcom_payable_id: payableId
    });
  },

  async deleteRejected() {
    const { data: rejected, error: fetchError } = await supabase
      .from('commission_reports')
      .select('id')
      .eq('status', 'Rejected');
    if (fetchError) throw fetchError;
    if (!rejected || rejected.length === 0) return 0;
    const ids = rejected.map(r => r.id);
    const { error: itemsError } = await supabase
      .from('commission_report_items')
      .delete()
      .in('report_id', ids);
    if (itemsError) throw itemsError;
    const { error: reportsError } = await supabase
      .from('commission_reports')
      .delete()
      .in('id', ids);
    if (reportsError) throw reportsError;
    return ids.length;
  },

  async markPaid(id, payableId) {
    const { data: items, error: itemsError } = await supabase
      .from('commission_report_items')
      .select('invoice_id')
      .eq('report_id', id);
    if (itemsError) throw itemsError;

    const invoiceIds = [...new Set(items.map(i => i.invoice_id).filter(Boolean))];

    if (invoiceIds.length > 0) {
      const { error: invError } = await supabase
        .from('qbo_invoices')
        .update({ comm_paid: 'Yes' })
        .in('id', invoiceIds);
      if (invError) throw invError;
    }

    return commissionReportsService.updateStatus(id, 'Paid', {
      billcom_payable_id: payableId
    });
  }
};

export const importBatchesService = {
  async getAll() {
    const { data, error } = await supabase
      .from('qb_import_batches')
      .select('*, auth_user:imported_by(email)')
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) throw error;
    return data;
  }
};
