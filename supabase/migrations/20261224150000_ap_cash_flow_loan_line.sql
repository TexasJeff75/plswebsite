/*
  Cash Flow: loan payments get their own line.

  ap_cash_flow() now returns one row per loan (its BILL payments, planned
  payments and interest) next to the vendor rows, marked with loan_id and
  loan_name. The vendor's own row no longer includes them, so the Cash Flow
  tab can show a "Loan payments" line under Money out. Totals are unchanged.

  Dragging a vendor's planned amount to another week no longer moves loan
  payments in that week: change those with Edit on the loan.
*/

CREATE OR REPLACE FUNCTION ap_move_vendor_week(p_vendor_id text, p_from_week date, p_to_week date, p_today date DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := COALESCE(p_today, (now() AT TIME ZONE 'America/Chicago')::date);
  v_from date := ap_week_start(p_from_week);
  v_to date := ap_week_start(p_to_week);
  v_bill text;
  v_before jsonb;
  v_moved integer := 0;
  v_amount numeric := 0;
  v_bills integer := 0;
  v_n integer;
  v_sum numeric;
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  IF p_vendor_id IS NULL OR v_from IS NULL OR v_to IS NULL THEN
    RAISE EXCEPTION 'Vendor and both weeks are required';
  END IF;
  IF v_to < ap_week_start(v_today) THEN
    RAISE EXCEPTION 'Pick this week or a later week';
  END IF;
  IF v_to = v_from THEN
    RETURN jsonb_build_object('moved', 0, 'amount', 0, 'bills', 0);
  END IF;

  FOR v_bill IN
    SELECT DISTINCT b.id
    FROM ap_pay_plan_installments i
    JOIN ap_pay_plans pl ON pl.id = i.plan_id
    JOIN ap_bills b ON b.id = pl.bill_id
    WHERE b.vendor_id = p_vendor_id AND NOT b.archived AND pl.plan_type <> 'hold'
      AND pl.loan_id IS NULL -- loan payments show on their own Loans row and move with the loan
      AND i.matched_payment_id IS NULL AND i.status IN ('planned', 'missed')
      AND ap_week_start(GREATEST(i.planned_date, v_today)) = v_from
  LOOP
    v_before := ap_plan_snapshot(v_bill);

    WITH moved AS (
      UPDATE ap_pay_plan_installments i
      SET planned_date = GREATEST(v_to + (GREATEST(i.planned_date, v_today) - v_from), v_today),
          status = 'planned',
          updated_at = now()
      FROM ap_pay_plans pl
      WHERE pl.id = i.plan_id AND pl.bill_id = v_bill
        AND i.matched_payment_id IS NULL AND i.status IN ('planned', 'missed')
        AND ap_week_start(GREATEST(i.planned_date, v_today)) = v_from
      RETURNING i.amount
    )
    SELECT COUNT(*), COALESCE(SUM(amount), 0) INTO v_n, v_sum FROM moved;

    -- Keep "payment 1 of 3" in date order.
    UPDATE ap_pay_plan_installments i
    SET seq = r.rn
    FROM (SELECT i2.id, row_number() OVER (ORDER BY COALESCE(i2.bill_process_date, i2.planned_date), i2.seq) AS rn
          FROM ap_pay_plan_installments i2 JOIN ap_pay_plans pl ON pl.id = i2.plan_id
          WHERE pl.bill_id = v_bill) r
    WHERE r.id = i.id AND i.seq <> r.rn;

    UPDATE ap_pay_plans
    SET plan_type = CASE WHEN plan_type = 'weekly' THEN 'custom' ELSE plan_type END,
        updated_by = auth.uid(), updated_at = now()
    WHERE bill_id = v_bill;

    PERFORM ap_refresh_pay_plans(v_bill, v_today);

    INSERT INTO ap_plan_changes (bill_id, action, before, after, changed_by)
    VALUES (v_bill, 'payment moved', v_before, ap_plan_snapshot(v_bill), auth.uid());

    v_moved := v_moved + v_n;
    v_amount := v_amount + v_sum;
    v_bills := v_bills + 1;
  END LOOP;

  RETURN jsonb_build_object('moved', v_moved, 'amount', v_amount, 'bills', v_bills);
END;
$$;

CREATE OR REPLACE FUNCTION ap_cash_flow(p_from date, p_to date, p_today date DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_today date := COALESCE(p_today, (now() AT TIME ZONE 'America/Chicago')::date);
  v_from date := ap_week_start(p_from);
  v_to date := ap_week_start(p_to);
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  IF v_to < v_from OR v_to - v_from > 7 * 260 THEN
    RAISE EXCEPTION 'Choose up to five years of weeks';
  END IF;

  RETURN jsonb_build_object(
    'today', v_today,
    'current_week', ap_week_start(v_today),
    'from', v_from,
    'to', v_to,
    'settings', (SELECT jsonb_build_object('starting_cash', s.starting_cash, 'starting_cash_week', s.starting_cash_week, 'min_cash', s.min_cash)
                 FROM ap_settings s WHERE s.id = 1),
    'lines', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', l.id, 'name', l.name, 'direction', l.direction, 'sort_order', l.sort_order,
               'amounts', COALESCE((SELECT jsonb_object_agg(a.week_start, a.amount) FROM ap_cash_amounts a
                                    WHERE a.line_id = l.id AND a.week_start BETWEEN v_from AND v_to), '{}'::jsonb))
             ORDER BY l.direction, l.sort_order, l.created_at)
      FROM ap_cash_lines l), '[]'::jsonb),
    'actuals', COALESCE((SELECT jsonb_object_agg(week_start, actual_ending) FROM ap_cash_actuals
                         WHERE week_start BETWEEN v_from AND v_to), '{}'::jsonb),
    'vendors', COALESCE((
      WITH base_flows AS (
        -- BILL payments: paid, or scheduled and not yet paid.
        SELECT p.vendor_id, p.vendor_name, ap_week_start(GREATEST(p.process_date, CASE WHEN ap_payment_is_pending(p.single_status) THEN v_today ELSE p.process_date END)) AS week,
               CASE WHEN ap_payment_is_pending(p.single_status) THEN 'scheduled' ELSE 'paid' END AS kind,
               p.amount,
               -- A BILL payment that paid a loan installment belongs to that loan.
               (SELECT pl.loan_id FROM ap_pay_plan_installments i JOIN ap_pay_plans pl ON pl.id = i.plan_id
                WHERE i.matched_payment_id = p.id AND pl.loan_id IS NOT NULL LIMIT 1) AS loan_id
        FROM ap_payments p
        WHERE p.process_date IS NOT NULL AND NOT ap_payment_is_dead(p.single_status)
          AND (p.process_date BETWEEN v_from - 7 AND v_to + 6 OR ap_payment_is_pending(p.single_status))
        UNION ALL
        -- Planned installments not yet in BILL. Overdue ones land in the current week.
        SELECT b.vendor_id, b.vendor_name, ap_week_start(GREATEST(i.planned_date, v_today)), 'planned', i.amount, pl.loan_id
        FROM ap_pay_plan_installments i
        JOIN ap_pay_plans pl ON pl.id = i.plan_id
        JOIN ap_bills b ON b.id = pl.bill_id
        WHERE i.matched_payment_id IS NULL AND i.status IN ('planned', 'missed')
          AND pl.plan_type <> 'hold' AND NOT b.archived
        UNION ALL
        -- Loan interest (not part of any invoice in BILL), from today on.
        SELECT l.vendor_id, NULL, ap_week_start(s.pay_date), 'planned', s.interest, l.id
        FROM ap_loan_schedule s
        JOIN ap_loans l ON l.id = s.loan_id
        WHERE s.interest > 0 AND s.pay_date >= v_today
      ),
      -- Recurring costs: every expected payment date from this week on.
      rec_occ AS (
        SELECT r.vendor_id, m.day, m.amount
        FROM ap_recurring_costs r
        CROSS JOIN LATERAL (
          -- Monthly: the monthly amount split evenly over the pay days (the last day takes any cents left over).
          SELECT LEAST(months.mon + (d.day_no - 1), (months.mon + interval '1 month' - interval '1 day')::date) AS day,
                 CASE WHEN d.n = cardinality(r.days_of_month)
                      THEN r.amount - round(r.amount / cardinality(r.days_of_month), 2) * (cardinality(r.days_of_month) - 1)
                      ELSE round(r.amount / cardinality(r.days_of_month), 2) END AS amount
          FROM (SELECT gm::date AS mon
                FROM generate_series(date_trunc('month', GREATEST(r.start_date, ap_week_start(v_today)))::date,
                                     v_to + 6, interval '1 month') AS gm) months
          CROSS JOIN LATERAL unnest(r.days_of_month) WITH ORDINALITY AS d(day_no, n)
          WHERE r.frequency = 'monthly'
          UNION ALL
          -- Weekly or every two weeks: the same amount on each date from the start date.
          SELECT g::date, r.amount
          FROM generate_series(r.start_date, v_to + 6,
                               CASE WHEN r.frequency = 'biweekly' THEN interval '14 days' ELSE interval '7 days' END) AS g
          WHERE r.frequency IN ('weekly', 'biweekly')
        ) m
        WHERE r.active
          AND m.day >= GREATEST(r.start_date, ap_week_start(v_today))
          AND (r.end_date IS NULL OR m.day <= r.end_date)
          AND m.day <= v_to + 6
      ),
      rec_week AS (
        SELECT vendor_id, ap_week_start(day) AS week, SUM(amount) AS expected
        FROM rec_occ GROUP BY 1, 2
      ),
      real_week AS (
        SELECT vendor_id, week, SUM(amount) AS total FROM base_flows GROUP BY 1, 2
      ),
      flows AS (
        SELECT vendor_id, vendor_name, week, kind, amount, loan_id FROM base_flows
        UNION ALL
        -- Only what BILL and the Pay Plan don't already cover that week.
        SELECT rw.vendor_id, NULL, rw.week, 'forecast', rw.expected - COALESCE(x.total, 0), NULL::uuid
        FROM rec_week rw
        LEFT JOIN real_week x ON x.vendor_id = rw.vendor_id AND x.week = rw.week
        WHERE rw.expected - COALESCE(x.total, 0) > 0.005
      ),
      -- One row per vendor, plus one row per loan (its payments and interest),
      -- so loan payments are not counted in the vendor's own row.
      cells AS (
        SELECT vendor_id, loan_id, MAX(vendor_name) AS vendor_name, week,
               jsonb_object_agg(kind, total) AS amounts
        -- One amount per kind: rows with no vendor name (forecast, loan interest) add to the rest.
        FROM (SELECT vendor_id, loan_id, MAX(vendor_name) AS vendor_name, week, kind, SUM(amount) AS total
              FROM flows WHERE week BETWEEN v_from AND v_to
              GROUP BY vendor_id, loan_id, week, kind) k
        GROUP BY vendor_id, loan_id, week
      )
      SELECT jsonb_agg(jsonb_build_object(
               'vendor_id', c.vendor_id,
               'vendor_name', COALESCE(v.name, c.vendor_name, 'Unknown vendor'),
               'loan_id', c.loan_id,
               'loan_name', CASE WHEN c.loan_id IS NOT NULL THEN COALESCE(NULLIF(ln.name, ''), COALESCE(v.name, c.vendor_name, 'Unknown vendor') || ' loan') END,
               'group', COALESCE(g.grp, 'vendors'),
               'priority', COALESCE(f.high_priority, false),
               'weeks', c.weeks)
             ORDER BY COALESCE(v.name, c.vendor_name), c.loan_id NULLS FIRST)
      FROM (SELECT vendor_id, loan_id, MAX(vendor_name) AS vendor_name, jsonb_object_agg(week, amounts) AS weeks
            FROM cells GROUP BY vendor_id, loan_id) c
      LEFT JOIN ap_loans ln ON ln.id = c.loan_id
      LEFT JOIN ap_vendors v ON v.id = c.vendor_id
      LEFT JOIN ap_vendor_groups g ON g.vendor_id = c.vendor_id
      LEFT JOIN ap_vendor_flags f ON f.vendor_id = c.vendor_id), '[]'::jsonb),
    'recurring', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', r.id, 'vendor_id', r.vendor_id, 'vendor_name', COALESCE(v.name, 'Unknown vendor'),
               'group', COALESCE(g.grp, 'vendors'), 'amount', r.amount, 'frequency', r.frequency,
               'days_of_month', to_jsonb(r.days_of_month), 'start_date', r.start_date, 'end_date', r.end_date,
               'notes', r.notes, 'active', r.active)
             ORDER BY COALESCE(g.grp, 'vendors') DESC, lower(COALESCE(v.name, '')))
      FROM ap_recurring_costs r
      LEFT JOIN ap_vendors v ON v.id = r.vendor_id
      LEFT JOIN ap_vendor_groups g ON g.vendor_id = r.vendor_id), '[]'::jsonb),
    -- Open bills with no plan, by due week (overdue ones in the current week). Not counted.
    'unplanned', COALESCE((
      SELECT jsonb_object_agg(week, total) FROM (
        SELECT ap_week_start(GREATEST(COALESCE(b.due_date, v_today), v_today)) AS week, SUM(b.due_amount) AS total
        FROM ap_bills b
        WHERE NOT b.archived AND b.due_amount > 0
          AND NOT EXISTS (SELECT 1 FROM ap_pay_plans pl WHERE pl.bill_id = b.id)
        GROUP BY 1) u
      WHERE week BETWEEN v_from AND v_to), '{}'::jsonb)
  );
END;
$$;

GRANT EXECUTE ON FUNCTION ap_cash_flow(date, date, date) TO authenticated;
