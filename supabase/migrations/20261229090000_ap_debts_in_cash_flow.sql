/*
  Debts in the Cash Flow forecast.

  - ap_debts.in_cash_flow: when true, the debt's monthly payments from the
    Debts tab are counted on Cash Flow (a "Debt payments" line). New debts
    start counted.
  - Debts that already have their own manual line on Cash Flow are set to
    not counted, so they are not counted twice: QB Term Loan, TrustMark
    Loan and the Capital One card (the "Credit Card" line).
  - ap_set_debt_cash_flow(id, on): Super Admin only.
*/

ALTER TABLE ap_debts ADD COLUMN IF NOT EXISTS in_cash_flow boolean NOT NULL DEFAULT true;

UPDATE ap_debts SET in_cash_flow = false
WHERE name IN ('QB Term Loan', 'TrustMark Loan', 'Capital One card');

CREATE OR REPLACE FUNCTION ap_set_debt_cash_flow(p_id uuid, p_on boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT is_super_admin() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  UPDATE ap_debts SET in_cash_flow = COALESCE(p_on, true), updated_by = auth.uid(), updated_at = now()
  WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Debt not found';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION ap_set_debt_cash_flow(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ap_set_debt_cash_flow(uuid, boolean) TO authenticated;
