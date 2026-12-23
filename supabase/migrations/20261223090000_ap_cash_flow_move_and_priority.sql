/*
  Cash Flow tab: move planned payments by dragging, and high priority vendors.

  - ap_vendor_flags: vendors marked high priority. Their row on the Cash Flow
    grid is shaded so they stand out.
  - ap_set_vendor_priority(vendor_id, high): marks or unmarks a vendor.
  - ap_move_vendor_week(vendor_id, from_week, to_week): moves a vendor's
    planned payments (not yet in BILL) shown in one week to another week, and
    updates each invoice's pay plan. A payment keeps its weekday (Sunday to
    Saturday) in the new week, but never lands before today. Payments already
    scheduled or paid in BILL are not moved. A "weekly" plan becomes "custom"
    because its dates no longer follow a weekly pattern. Each change is logged
    in ap_plan_changes, and the plan's payments are renumbered in date order.
  - ap_cash_flow(): each vendor now has "priority" (true or false).
*/

CREATE TABLE IF NOT EXISTS ap_vendor_flags (
  vendor_id text PRIMARY KEY,
  high_priority boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES auth.users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ap_vendor_flags ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Super Admin can read" ON ap_vendor_flags;
CREATE POLICY "Super Admin can read" ON ap_vendor_flags FOR SELECT TO authenticated USING (is_super_admin());
GRANT SELECT ON ap_vendor_flags TO authenticated;

CREATE OR REPLACE FUNCTION ap_set_vendor_priority(p_vendor_id text, p_high boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  IF p_vendor_id IS NULL OR btrim(p_vendor_id) = '' THEN
    RAISE EXCEPTION 'Vendor is required';
  END IF;
  IF COALESCE(p_high, false) THEN
    INSERT INTO ap_vendor_flags (vendor_id, high_priority, updated_by, updated_at)
    VALUES (p_vendor_id, true, auth.uid(), now())
    ON CONFLICT (vendor_id) DO UPDATE SET high_priority = true, updated_by = auth.uid(), updated_at = now();
  ELSE
    DELETE FROM ap_vendor_flags WHERE vendor_id = p_vendor_id;
  END IF;
END;
$$;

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
      WITH flows AS (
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
GRANT EXECUTE ON FUNCTION ap_set_vendor_priority(text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION ap_move_vendor_week(text, date, date, date) TO authenticated;
