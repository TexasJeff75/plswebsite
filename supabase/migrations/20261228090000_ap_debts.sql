/*
  Debts tab in Payables: one list of what the business owes outside BILL
  (bank loans, credit cards, loans from people) and what it pays each month.
  Loan plans made from BILL invoices (ap_loans) are shown next to these on
  the Debts tab; they are not copied here.

  - ap_debts: one row per debt. balance is what was owed on balance_as_of.
      apr is the yearly rate in percent (9.96 means 9.96%), 0 if none.
      payment is the usual monthly payment, paid on payment_day.
      payoff_date is the payoff date the lender gives, if known; otherwise
      the Debts tab works it out from the balance, rate and payment.
  - ap_save_debt(...), ap_delete_debt(id): Super Admin only.
  - Adds the QuickBooks Capital term loan, using QuickBooks' own figures
    from Dec 28, 2026. Other debts are added on the Debts tab.
*/

CREATE TABLE IF NOT EXISTS ap_debts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  lender text,
  kind text NOT NULL DEFAULT 'loan' CHECK (kind IN ('loan', 'card', 'line', 'other')),
  balance numeric(14,2) NOT NULL CHECK (balance >= 0),
  balance_as_of date NOT NULL,
  apr numeric(7,4) NOT NULL DEFAULT 0 CHECK (apr >= 0 AND apr < 100),
  payment numeric(14,2) NOT NULL DEFAULT 0 CHECK (payment >= 0),
  payment_day integer CHECK (payment_day BETWEEN 1 AND 31),
  payoff_date date,
  original_amount numeric(14,2) CHECK (original_amount IS NULL OR original_amount >= 0),
  notes text,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE ap_debts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Super Admin can read" ON ap_debts;
CREATE POLICY "Super Admin can read" ON ap_debts FOR SELECT TO authenticated USING (is_super_admin());
GRANT SELECT ON ap_debts TO authenticated;

CREATE OR REPLACE FUNCTION ap_save_debt(
  p_id uuid,
  p_name text,
  p_lender text,
  p_kind text,
  p_balance numeric,
  p_balance_as_of date,
  p_apr numeric,
  p_payment numeric,
  p_payment_day integer,
  p_payoff_date date DEFAULT NULL,
  p_original_amount numeric DEFAULT NULL,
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
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  IF p_name IS NULL OR length(btrim(p_name)) = 0 THEN
    RAISE EXCEPTION 'Enter a name';
  END IF;
  IF p_balance IS NULL OR p_balance < 0 THEN
    RAISE EXCEPTION 'Enter the balance owed (0 or more)';
  END IF;
  IF p_balance_as_of IS NULL THEN
    RAISE EXCEPTION 'Enter the date of the balance';
  END IF;
  IF COALESCE(p_kind, 'loan') NOT IN ('loan', 'card', 'line', 'other') THEN
    RAISE EXCEPTION 'Pick a type';
  END IF;
  IF p_payment_day IS NOT NULL AND (p_payment_day < 1 OR p_payment_day > 31) THEN
    RAISE EXCEPTION 'Pay day must be 1 to 31';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO ap_debts (name, lender, kind, balance, balance_as_of, apr, payment, payment_day,
                          payoff_date, original_amount, notes, active, created_by, updated_by)
    VALUES (btrim(p_name), NULLIF(btrim(COALESCE(p_lender, '')), ''), COALESCE(p_kind, 'loan'), p_balance,
            p_balance_as_of, COALESCE(p_apr, 0), COALESCE(p_payment, 0), p_payment_day,
            p_payoff_date, p_original_amount, NULLIF(btrim(COALESCE(p_notes, '')), ''),
            COALESCE(p_active, true), auth.uid(), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    UPDATE ap_debts SET
      name = btrim(p_name), lender = NULLIF(btrim(COALESCE(p_lender, '')), ''), kind = COALESCE(p_kind, 'loan'),
      balance = p_balance, balance_as_of = p_balance_as_of, apr = COALESCE(p_apr, 0),
      payment = COALESCE(p_payment, 0), payment_day = p_payment_day, payoff_date = p_payoff_date,
      original_amount = p_original_amount, notes = NULLIF(btrim(COALESCE(p_notes, '')), ''),
      active = COALESCE(p_active, true), updated_by = auth.uid(), updated_at = now()
    WHERE id = p_id
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'Debt not found';
    END IF;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION ap_delete_debt(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  DELETE FROM ap_debts WHERE id = p_id;
END;
$$;

REVOKE ALL ON FUNCTION ap_save_debt(uuid, text, text, text, numeric, date, numeric, numeric, integer, date, numeric, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION ap_delete_debt(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ap_save_debt(uuid, text, text, text, numeric, date, numeric, numeric, integer, date, numeric, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION ap_delete_debt(uuid) TO authenticated;

-- QuickBooks Capital term loan, from QuickBooks on Dec 28, 2026:
-- $231,000 borrowed Dec 2025, $121,638.86 left, 9.96% APR,
-- $10,654.92 on the 15th, last payment Dec 15, 2027.
INSERT INTO ap_debts (name, lender, kind, balance, balance_as_of, apr, payment, payment_day, payoff_date, original_amount, notes)
SELECT 'QB Term Loan', 'QuickBooks Capital', 'loan', 121638.86, date '2026-12-28', 9.9572, 10654.92, 15,
       date '2027-12-15', 231000, '24-month term loan, autopay on'
WHERE NOT EXISTS (SELECT 1 FROM ap_debts WHERE lower(name) = 'qb term loan');
