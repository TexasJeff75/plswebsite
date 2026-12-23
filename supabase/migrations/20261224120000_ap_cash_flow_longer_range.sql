/*
  Cash Flow: allow a longer range of weeks.

  The Cash Flow tab can now show up to 104 weeks (24 months) ahead, for
  example to see a 2-year loan paid off. It also fetches the weeks back to
  the opening balance, so ap_cash_flow() now allows up to 260 weeks (five
  years) in one call instead of 104. Nothing else changes.
*/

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
               p.amount
        FROM ap_payments p
        WHERE p.process_date IS NOT NULL AND NOT ap_payment_is_dead(p.single_status)
          AND (p.process_date BETWEEN v_from - 7 AND v_to + 6 OR ap_payment_is_pending(p.single_status))
        UNION ALL
        -- Planned installments not yet in BILL. Overdue ones land in the current week.
        SELECT b.vendor_id, b.vendor_name, ap_week_start(GREATEST(i.planned_date, v_today)), 'planned', i.amount
        FROM ap_pay_plan_installments i
        JOIN ap_pay_plans pl ON pl.id = i.plan_id
        JOIN ap_bills b ON b.id = pl.bill_id
        WHERE i.matched_payment_id IS NULL AND i.status IN ('planned', 'missed')
          AND pl.plan_type <> 'hold' AND NOT b.archived
        UNION ALL
        -- Loan interest (not part of any invoice in BILL), from today on.
        SELECT l.vendor_id, NULL, ap_week_start(s.pay_date), 'planned', s.interest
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
        SELECT vendor_id, vendor_name, week, kind, amount FROM base_flows
        UNION ALL
        -- Only what BILL and the Pay Plan don't already cover that week.
        SELECT rw.vendor_id, NULL, rw.week, 'forecast', rw.expected - COALESCE(x.total, 0)
        FROM rec_week rw
        LEFT JOIN real_week x ON x.vendor_id = rw.vendor_id AND x.week = rw.week
        WHERE rw.expected - COALESCE(x.total, 0) > 0.005
      ),
      cells AS (
        SELECT vendor_id, MAX(vendor_name) AS vendor_name, week,
               jsonb_object_agg(kind, total) AS amounts
        -- One amount per kind: rows with no vendor name (forecast, loan interest) add to the rest.
        FROM (SELECT vendor_id, MAX(vendor_name) AS vendor_name, week, kind, SUM(amount) AS total
              FROM flows WHERE week BETWEEN v_from AND v_to
              GROUP BY vendor_id, week, kind) k
        GROUP BY vendor_id, week
      )
      SELECT jsonb_agg(jsonb_build_object(
               'vendor_id', c.vendor_id,
               'vendor_name', COALESCE(v.name, c.vendor_name, 'Unknown vendor'),
               'group', COALESCE(g.grp, 'vendors'),
               'priority', COALESCE(f.high_priority, false),
               'weeks', c.weeks)
             ORDER BY COALESCE(v.name, c.vendor_name))
      FROM (SELECT vendor_id, MAX(vendor_name) AS vendor_name, jsonb_object_agg(week, amounts) AS weeks
            FROM cells GROUP BY vendor_id) c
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
