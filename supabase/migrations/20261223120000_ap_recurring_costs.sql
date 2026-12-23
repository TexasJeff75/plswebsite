/*
  Recurring costs on the Cash Flow tab.

  A recurring cost is a fixed amount a vendor (often someone in the People
  section) is paid on a schedule, even before any invoice is in BILL. For
  example $3,000 a month paid in two halves on the 1st and the 15th.

  - ap_recurring_costs: one row per vendor schedule.
      frequency 'monthly': amount is the monthly total, split evenly over
        days_of_month (a day past the month's end means its last day).
      frequency 'weekly' / 'biweekly': amount is paid on start_date and every
        7 or 14 days after it.
    start_date and end_date (optional) limit when it applies.
  - ap_save_recurring_cost(...), ap_delete_recurring_cost(id).
  - ap_cash_flow(): adds a 'forecast' amount to the vendor's row for this week
    and later weeks. In each week it only counts what is not already covered
    by that vendor's BILL payments or Pay Plan payments in the same week, so
    once a real invoice is planned or paid for that week the forecast steps
    aside. Also returns the list of recurring costs.
*/

CREATE TABLE IF NOT EXISTS ap_recurring_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id text NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  frequency text NOT NULL CHECK (frequency IN ('monthly', 'weekly', 'biweekly')),
  days_of_month integer[] NOT NULL DEFAULT '{}',
  start_date date NOT NULL,
  end_date date,
  notes text,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK (frequency <> 'monthly' OR (cardinality(days_of_month) BETWEEN 1 AND 4))
);
CREATE INDEX IF NOT EXISTS idx_ap_recurring_costs_vendor ON ap_recurring_costs(vendor_id);
ALTER TABLE ap_recurring_costs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Super Admin can read" ON ap_recurring_costs;
CREATE POLICY "Super Admin can read" ON ap_recurring_costs FOR SELECT TO authenticated USING (is_super_admin());
GRANT SELECT ON ap_recurring_costs TO authenticated;

CREATE OR REPLACE FUNCTION ap_save_recurring_cost(
  p_id uuid,
  p_vendor_id text,
  p_amount numeric,
  p_frequency text,
  p_days_of_month integer[],
  p_start_date date,
  p_end_date date DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_active boolean DEFAULT true
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_days integer[];
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  IF p_vendor_id IS NULL OR NOT EXISTS (SELECT 1 FROM ap_vendors WHERE id = p_vendor_id) THEN
    RAISE EXCEPTION 'Pick a vendor';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Enter an amount above zero';
  END IF;
  IF p_frequency NOT IN ('monthly', 'weekly', 'biweekly') THEN
    RAISE EXCEPTION 'How often must be monthly, weekly or every two weeks';
  END IF;
  IF p_start_date IS NULL THEN
    RAISE EXCEPTION 'Pick a start date';
  END IF;
  IF p_end_date IS NOT NULL AND p_end_date < p_start_date THEN
    RAISE EXCEPTION 'The end date is before the start date';
  END IF;
  IF p_frequency = 'monthly' THEN
    SELECT array_agg(DISTINCT d ORDER BY d) INTO v_days FROM unnest(COALESCE(p_days_of_month, '{}')) d;
    IF v_days IS NULL OR cardinality(v_days) NOT BETWEEN 1 AND 4 OR EXISTS (SELECT 1 FROM unnest(v_days) d WHERE d NOT BETWEEN 1 AND 31) THEN
      RAISE EXCEPTION 'Pick 1 to 4 pay days of the month, each from 1 to 31';
    END IF;
  ELSE
    v_days := '{}';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO ap_recurring_costs (vendor_id, amount, frequency, days_of_month, start_date, end_date, notes, active, created_by, updated_by)
    VALUES (p_vendor_id, round(p_amount, 2), p_frequency, v_days, p_start_date, p_end_date, NULLIF(btrim(p_notes), ''), COALESCE(p_active, true), auth.uid(), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    UPDATE ap_recurring_costs
    SET vendor_id = p_vendor_id, amount = round(p_amount, 2), frequency = p_frequency, days_of_month = v_days,
        start_date = p_start_date, end_date = p_end_date, notes = NULLIF(btrim(p_notes), ''),
        active = COALESCE(p_active, true), updated_by = auth.uid(), updated_at = now()
    WHERE id = p_id
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'Recurring cost not found';
    END IF;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION ap_delete_recurring_cost(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  DELETE FROM ap_recurring_costs WHERE id = p_id;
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
  IF v_to < v_from OR v_to - v_from > 7 * 104 THEN
    RAISE EXCEPTION 'Choose up to two years of weeks';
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
        FROM (SELECT vendor_id, vendor_name, week, kind, SUM(amount) AS total
              FROM flows WHERE week BETWEEN v_from AND v_to
              GROUP BY vendor_id, vendor_name, week, kind) k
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
GRANT EXECUTE ON FUNCTION ap_save_recurring_cost(uuid, text, numeric, text, integer[], date, date, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION ap_delete_recurring_cost(uuid) TO authenticated;
