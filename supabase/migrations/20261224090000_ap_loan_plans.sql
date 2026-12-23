/*
  Loan plans on the Pay Plan tab.

  A loan plan packages a vendor's open invoices (for example every invoice
  owed to an owner) into one repayment schedule: a number of monthly
  payments on chosen days of the month, with an optional yearly interest
  rate.

  - ap_loans: one row per loan (vendor, start date, months, pay days, rate).
  - ap_loan_schedule: the payment schedule (date, payment, principal,
    interest, balance left). Rebuilt each time the loan is saved.
  - ap_pay_plans.loan_id: the invoices that belong to a loan.

  Saving a loan spreads each payment's principal over the invoices, oldest
  due date first, and saves it as each invoice's ordinary pay plan (type
  custom). So the Calendar, Cash Flow, the weekly pay list, releasing to
  BILL and matching BILL payments all work as before. Payments already
  scheduled or paid in BILL are kept; only what is left is spread out.

  Interest is not part of any invoice in BILL, so it is not in the pay plans.
  ap_cash_flow() counts each future interest amount as a planned payment to
  the vendor.

  - ap_save_loan(...), ap_delete_loan(id), ap_loans_view(today).
*/

CREATE TABLE IF NOT EXISTS ap_loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id text NOT NULL,
  name text NOT NULL,
  start_date date NOT NULL,
  months integer NOT NULL CHECK (months BETWEEN 1 AND 120),
  days_of_month integer[] NOT NULL CHECK (cardinality(days_of_month) BETWEEN 1 AND 4),
  annual_rate numeric(6,3) NOT NULL DEFAULT 0 CHECK (annual_rate >= 0 AND annual_rate <= 50),
  original_principal numeric(14,2) NOT NULL DEFAULT 0,
  notes text,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ap_loans_vendor ON ap_loans(vendor_id);

CREATE TABLE IF NOT EXISTS ap_loan_schedule (
  loan_id uuid NOT NULL REFERENCES ap_loans(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  pay_date date NOT NULL,
  payment numeric(14,2) NOT NULL,
  principal numeric(14,2) NOT NULL,
  interest numeric(14,2) NOT NULL,
  balance numeric(14,2) NOT NULL,
  PRIMARY KEY (loan_id, seq)
);

ALTER TABLE ap_pay_plans ADD COLUMN IF NOT EXISTS loan_id uuid REFERENCES ap_loans(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_ap_pay_plans_loan ON ap_pay_plans(loan_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ap_loans','ap_loan_schedule']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS "Super Admin can read" ON %I', t);
    EXECUTE format('CREATE POLICY "Super Admin can read" ON %I FOR SELECT TO authenticated USING (is_super_admin())', t);
    EXECUTE format('GRANT SELECT ON %I TO authenticated', t);
  END LOOP;
END $$;

-- Payment dates: the pay days of each month from the start date on, the
-- first p_count of them. A day past a month's end means its last day.
CREATE OR REPLACE FUNCTION ap_loan_dates(p_start date, p_count integer, p_days integer[])
RETURNS SETOF date
LANGUAGE sql IMMUTABLE
AS $$
  SELECT d FROM (
    SELECT DISTINCT LEAST(m.mon + (x.day_no - 1), (m.mon + interval '1 month' - interval '1 day')::date) AS d
    FROM (SELECT gm::date AS mon
          FROM generate_series(date_trunc('month', p_start)::date,
                               (date_trunc('month', p_start) + make_interval(months => (p_count / GREATEST(cardinality(p_days), 1)) + 2))::date,
                               interval '1 month') gm) m
    CROSS JOIN unnest(p_days) AS x(day_no)
  ) s
  WHERE d >= p_start
  ORDER BY d
  LIMIT p_count;
$$;

CREATE OR REPLACE FUNCTION ap_save_loan(
  p_id uuid,
  p_vendor_id text,
  p_bill_ids text[],
  p_start_date date,
  p_months integer,
  p_days_of_month integer[],
  p_annual_rate numeric DEFAULT 0,
  p_name text DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_today date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today date := COALESCE(p_today, (now() AT TIME ZONE 'America/Chicago')::date);
  v_days integer[];
  v_rate numeric := COALESCE(p_annual_rate, 0);
  v_loan ap_loans;
  v_name text;
  v_paid_before numeric := 0;
  v_owed numeric := 0;
  v_ids text[] := '{}';
  v_left numeric[] := '{}';
  v_skipped jsonb := '[]'::jsonb;
  v_principal numeric := 0;
  v_count integer;
  v_i numeric;
  v_payment numeric;
  v_bal numeric;
  v_int numeric;
  v_prin numeric;
  v_seq integer := 0;
  v_idx integer := 1;
  v_piece numeric;
  v_amt numeric;
  v_alloc jsonb := '{}'::jsonb;
  b record;
  s record;
  d date;
  k text;
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  IF p_vendor_id IS NULL OR NOT EXISTS (SELECT 1 FROM ap_vendors WHERE id = p_vendor_id) THEN
    RAISE EXCEPTION 'Pick a vendor';
  END IF;
  IF p_start_date IS NULL OR p_start_date < v_today THEN
    RAISE EXCEPTION 'Pick a start date of today or later';
  END IF;
  IF p_months IS NULL OR p_months NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'Pick 1 to 120 months';
  END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_days FROM unnest(COALESCE(p_days_of_month, '{}')) x;
  IF v_days IS NULL OR cardinality(v_days) NOT BETWEEN 1 AND 4 OR EXISTS (SELECT 1 FROM unnest(v_days) x WHERE x NOT BETWEEN 1 AND 31) THEN
    RAISE EXCEPTION 'Pick 1 to 4 pay days of the month, each from 1 to 31';
  END IF;
  IF v_rate < 0 OR v_rate > 50 THEN
    RAISE EXCEPTION 'The interest rate must be from 0%% to 50%%';
  END IF;
  IF COALESCE(cardinality(p_bill_ids), 0) = 0 THEN
    RAISE EXCEPTION 'Pick at least one invoice';
  END IF;

  IF p_id IS NOT NULL THEN
    SELECT * INTO v_loan FROM ap_loans WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Loan not found';
    END IF;
    IF v_loan.vendor_id <> p_vendor_id THEN
      RAISE EXCEPTION 'A loan''s vendor cannot be changed';
    END IF;
    -- Money already paid on the loan so far, so the loan's total stays right.
    SELECT GREATEST(v_loan.original_principal - COALESCE(SUM(bb.due_amount + bb.scheduled_amount), 0), 0) INTO v_paid_before
    FROM ap_pay_plans pl JOIN ap_bills bb ON bb.id = pl.bill_id
    WHERE pl.loan_id = p_id;
  END IF;

  -- Check the invoices and work out what is left to plan on each.
  FOR b IN
    SELECT bb.*, pl.id AS plan_id, pl.loan_id,
           COALESCE((SELECT SUM(i.amount) FROM ap_pay_plan_installments i WHERE i.plan_id = pl.id AND i.matched_payment_id IS NOT NULL), 0) AS locked_total,
           COALESCE((SELECT SUM(i.amount) FROM ap_pay_plan_installments i WHERE i.plan_id = pl.id AND i.matched_payment_id IS NOT NULL AND i.status = 'paid'), 0) AS paid_locked
    FROM ap_bills bb
    LEFT JOIN ap_pay_plans pl ON pl.bill_id = bb.id
    WHERE bb.id = ANY (p_bill_ids)
    ORDER BY bb.due_date NULLS LAST, bb.invoice_date NULLS LAST, bb.id
  LOOP
    IF b.vendor_id IS DISTINCT FROM p_vendor_id THEN
      RAISE EXCEPTION 'Invoice % is not from this vendor', COALESCE(b.invoice_number, b.id);
    END IF;
    IF b.archived THEN
      RAISE EXCEPTION 'Invoice % is archived in BILL', COALESCE(b.invoice_number, b.id);
    END IF;
    IF b.loan_id IS NOT NULL AND b.loan_id IS DISTINCT FROM p_id THEN
      RAISE EXCEPTION 'Invoice % is already in another loan', COALESCE(b.invoice_number, b.id);
    END IF;
    v_owed := v_owed + b.due_amount + b.scheduled_amount;
    v_amt := round(b.due_amount + b.scheduled_amount + b.paid_locked - b.locked_total, 2);
    IF v_amt > 0.004 THEN
      v_ids := v_ids || b.id;
      v_left := v_left || v_amt;
      v_principal := v_principal + v_amt;
    ELSE
      v_skipped := v_skipped || jsonb_build_object('bill_id', b.id, 'invoice_number', b.invoice_number,
                                                   'reason', 'Already scheduled or paid in BILL');
    END IF;
  END LOOP;
  IF (SELECT COUNT(*) FROM ap_bills WHERE id = ANY (p_bill_ids)) <> cardinality(p_bill_ids) THEN
    RAISE EXCEPTION 'An invoice was not found. Sync from BILL and try again.';
  END IF;
  IF v_principal <= 0 THEN
    RAISE EXCEPTION 'Nothing is left to plan on these invoices';
  END IF;

  v_name := COALESCE(NULLIF(btrim(p_name), ''), (SELECT name FROM ap_vendors WHERE id = p_vendor_id) || ' loan');

  IF p_id IS NULL THEN
    INSERT INTO ap_loans (vendor_id, name, start_date, months, days_of_month, annual_rate, original_principal, notes, created_by, updated_by)
    VALUES (p_vendor_id, v_name, p_start_date, p_months, v_days, round(v_rate, 3), round(v_owed, 2), NULLIF(btrim(p_notes), ''), auth.uid(), auth.uid())
    RETURNING * INTO v_loan;
  ELSE
    UPDATE ap_loans
    SET name = v_name, start_date = p_start_date, months = p_months, days_of_month = v_days, annual_rate = round(v_rate, 3),
        original_principal = round(v_paid_before + v_owed, 2), notes = NULLIF(btrim(p_notes), ''),
        updated_by = auth.uid(), updated_at = now()
    WHERE id = p_id
    RETURNING * INTO v_loan;

    -- Invoices taken out of the loan lose their planned payments (not ones already in BILL).
    FOR b IN SELECT pl.bill_id, pl.id AS plan_id FROM ap_pay_plans pl WHERE pl.loan_id = p_id AND NOT (pl.bill_id = ANY (p_bill_ids))
    LOOP
      IF EXISTS (SELECT 1 FROM ap_pay_plan_installments WHERE plan_id = b.plan_id AND matched_payment_id IS NOT NULL) THEN
        k := ap_plan_snapshot(b.bill_id)::text;
        DELETE FROM ap_pay_plan_installments WHERE plan_id = b.plan_id AND matched_payment_id IS NULL;
        UPDATE ap_pay_plans SET loan_id = NULL, updated_by = auth.uid(), updated_at = now() WHERE id = b.plan_id;
        INSERT INTO ap_plan_changes (bill_id, action, before, after, changed_by)
        VALUES (b.bill_id, 'removed from loan', k::jsonb, ap_plan_snapshot(b.bill_id), auth.uid());
      ELSE
        PERFORM ap_delete_pay_plan(b.bill_id);
      END IF;
    END LOOP;
  END IF;

  -- The payment schedule.
  DELETE FROM ap_loan_schedule WHERE loan_id = v_loan.id;
  v_count := p_months * cardinality(v_days);
  v_i := v_rate / 100 / (12 * cardinality(v_days));
  IF v_i = 0 THEN
    v_payment := round(v_principal / v_count, 2);
  ELSE
    v_payment := round(v_principal * v_i / (1 - power(1 + v_i, -v_count)), 2);
  END IF;
  v_bal := v_principal;
  FOR d IN SELECT * FROM ap_loan_dates(p_start_date, v_count, v_days)
  LOOP
    EXIT WHEN v_bal <= 0;
    v_seq := v_seq + 1;
    v_int := round(v_bal * v_i, 2);
    v_prin := CASE WHEN v_seq = v_count THEN v_bal ELSE LEAST(GREATEST(v_payment - v_int, 0), v_bal) END;
    v_bal := v_bal - v_prin;
    INSERT INTO ap_loan_schedule (loan_id, seq, pay_date, payment, principal, interest, balance)
    VALUES (v_loan.id, v_seq, d, v_prin + v_int, v_prin, v_int, v_bal);
  END LOOP;
  IF v_bal > 0 THEN
    RAISE EXCEPTION 'The payments do not cover the loan. Try more months or a lower rate.';
  END IF;

  -- Spread each payment's principal over the invoices, oldest due date first.
  FOR s IN SELECT * FROM ap_loan_schedule WHERE loan_id = v_loan.id AND principal > 0 ORDER BY seq
  LOOP
    v_piece := s.principal;
    WHILE v_piece > 0.004 AND v_idx <= cardinality(v_ids) LOOP
      v_amt := LEAST(v_piece, v_left[v_idx]);
      k := v_ids[v_idx];
      v_alloc := jsonb_set(v_alloc, ARRAY[k],
                           COALESCE(v_alloc->k, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('planned_date', s.pay_date, 'amount', v_amt)));
      v_left[v_idx] := v_left[v_idx] - v_amt;
      v_piece := v_piece - v_amt;
      IF v_left[v_idx] <= 0.004 THEN
        v_idx := v_idx + 1;
      END IF;
    END LOOP;
  END LOOP;

  FOR k IN SELECT unnest(v_ids)
  LOOP
    PERFORM ap_save_pay_plan(k, 'custom', v_alloc->k, 'Part of ' || v_name);
    UPDATE ap_pay_plans SET loan_id = v_loan.id WHERE bill_id = k;
  END LOOP;

  RETURN jsonb_build_object(
    'loan_id', v_loan.id,
    'bills', cardinality(v_ids),
    'principal', v_principal,
    'payments', v_seq,
    'payment', v_payment,
    'payoff_date', (SELECT MAX(pay_date) FROM ap_loan_schedule WHERE loan_id = v_loan.id),
    'total_interest', (SELECT COALESCE(SUM(interest), 0) FROM ap_loan_schedule WHERE loan_id = v_loan.id),
    'skipped', v_skipped);
END;
$$;

-- Removes a loan. Its invoices lose their planned payments (ones already in
-- BILL stay) and show as not planned again.
CREATE OR REPLACE FUNCTION ap_delete_loan(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b record;
  v_before jsonb;
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  FOR b IN SELECT pl.bill_id, pl.id AS plan_id FROM ap_pay_plans pl WHERE pl.loan_id = p_id
  LOOP
    IF EXISTS (SELECT 1 FROM ap_pay_plan_installments WHERE plan_id = b.plan_id AND matched_payment_id IS NOT NULL) THEN
      v_before := ap_plan_snapshot(b.bill_id);
      DELETE FROM ap_pay_plan_installments WHERE plan_id = b.plan_id AND matched_payment_id IS NULL;
      UPDATE ap_pay_plans SET loan_id = NULL, updated_by = auth.uid(), updated_at = now() WHERE id = b.plan_id;
      INSERT INTO ap_plan_changes (bill_id, action, before, after, changed_by)
      VALUES (b.bill_id, 'loan removed', v_before, ap_plan_snapshot(b.bill_id), auth.uid());
    ELSE
      PERFORM ap_delete_pay_plan(b.bill_id);
    END IF;
  END LOOP;
  DELETE FROM ap_loans WHERE id = p_id;
END;
$$;

CREATE OR REPLACE FUNCTION ap_loans_view(p_today date DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_today date := COALESCE(p_today, (now() AT TIME ZONE 'America/Chicago')::date);
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'id', l.id, 'vendor_id', l.vendor_id, 'vendor_name', COALESCE(v.name, 'Unknown vendor'),
             'name', l.name, 'start_date', l.start_date, 'months', l.months, 'days_of_month', to_jsonb(l.days_of_month),
             'annual_rate', l.annual_rate, 'notes', l.notes, 'original_principal', l.original_principal,
             'still_owed', bills.owed,
             'paid', GREATEST(l.original_principal - bills.owed, 0),
             'bill_ids', COALESCE(bills.ids, '[]'::jsonb),
             'payment', (SELECT s.payment FROM ap_loan_schedule s WHERE s.loan_id = l.id ORDER BY s.seq LIMIT 1),
             'payments', (SELECT COUNT(*) FROM ap_loan_schedule s WHERE s.loan_id = l.id),
             'payoff_date', (SELECT MAX(s.pay_date) FROM ap_loan_schedule s WHERE s.loan_id = l.id),
             'total_interest', (SELECT COALESCE(SUM(s.interest), 0) FROM ap_loan_schedule s WHERE s.loan_id = l.id),
             'interest_left', (SELECT COALESCE(SUM(s.interest), 0) FROM ap_loan_schedule s WHERE s.loan_id = l.id AND s.pay_date >= v_today),
             'missed', inst.missed,
             'next_date', inst.next_date,
             'next_amount', (SELECT COALESCE(SUM(i.amount), 0) FROM ap_pay_plan_installments i JOIN ap_pay_plans pl ON pl.id = i.plan_id
                             WHERE pl.loan_id = l.id AND i.status IN ('planned', 'scheduled')
                               AND COALESCE(i.bill_process_date, i.planned_date) = inst.next_date)
                            + (SELECT COALESCE(SUM(s.interest), 0) FROM ap_loan_schedule s WHERE s.loan_id = l.id AND s.pay_date = inst.next_date),
             'schedule', COALESCE((SELECT jsonb_agg(jsonb_build_object('seq', s.seq, 'pay_date', s.pay_date, 'payment', s.payment,
                                                                      'principal', s.principal, 'interest', s.interest, 'balance', s.balance) ORDER BY s.seq)
                                   FROM ap_loan_schedule s WHERE s.loan_id = l.id), '[]'::jsonb))
           ORDER BY l.created_at)
    FROM ap_loans l
    LEFT JOIN ap_vendors v ON v.id = l.vendor_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(bb.due_amount + bb.scheduled_amount), 0) AS owed, jsonb_agg(bb.id ORDER BY bb.due_date NULLS LAST, bb.id) AS ids
      FROM ap_pay_plans pl JOIN ap_bills bb ON bb.id = pl.bill_id WHERE pl.loan_id = l.id
    ) bills
    CROSS JOIN LATERAL (
      SELECT COUNT(*) FILTER (WHERE i.status = 'missed') AS missed,
             MIN(COALESCE(i.bill_process_date, i.planned_date)) FILTER (WHERE i.status IN ('planned', 'scheduled')) AS next_date
      FROM ap_pay_plan_installments i JOIN ap_pay_plans pl ON pl.id = i.plan_id WHERE pl.loan_id = l.id
    ) inst
  ), '[]'::jsonb);
END;
$$;

GRANT EXECUTE ON FUNCTION ap_loan_dates(date, integer, integer[]) TO authenticated;
GRANT EXECUTE ON FUNCTION ap_save_loan(uuid, text, text[], date, integer, integer[], numeric, text, text, date) TO authenticated;
GRANT EXECUTE ON FUNCTION ap_delete_loan(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION ap_loans_view(date) TO authenticated;

-- Cash Flow: same as before, plus loan interest as planned payments.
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
