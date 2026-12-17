BEGIN;

ALTER TABLE disputes ADD UNIQUE (account_id,payment_id,id);
ALTER TABLE settlement_lines ADD COLUMN dispute_id uuid,
    ADD FOREIGN KEY (account_id,payment_id,dispute_id) REFERENCES disputes(account_id,payment_id,id),
    ADD CHECK (num_nonnulls(refund_id,dispute_id) <= 1);

-- Finance imports one complete, normalized PA batch into settlement_lines and
-- independently imports the matching INR bank reference here.
CREATE TABLE bank_settlement_receipts (
    provider text NOT NULL,
    merchant_id text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('live','test')),
    bank_reference text NOT NULL,
    amount_paise bigint NOT NULL,
    value_date date NOT NULL,
    PRIMARY KEY (provider,merchant_id,environment,bank_reference)
);
CREATE TABLE reconciliation_checks (
    account_id uuid NOT NULL REFERENCES accounts(id),
    merchant_id text NOT NULL,
    environment text NOT NULL,
    ist_date date NOT NULL,
    reasons reason_code[] NOT NULL,
    checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id,merchant_id,environment,ist_date)
);
GRANT SELECT ON bank_settlement_receipts,reconciliation_checks TO agent_store_payments;
GRANT INSERT,UPDATE ON reconciliation_checks TO agent_store_payments;

CREATE TABLE payment_reconciliation_cases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('live','test')),
    account_id uuid REFERENCES accounts(id),
    reason reason_code NOT NULL,
    source_reference text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    resolved_at timestamptz,
    UNIQUE (merchant_id,environment,reason,source_reference)
);
GRANT SELECT,INSERT ON payment_reconciliation_cases TO agent_store_payments;

CREATE FUNCTION local_reconciliation(p_account uuid, p_merchant text,p_environment text,p_due timestamptz)
RETURNS SETOF reason_code LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
    WITH lots AS (
        SELECT a.lot_id,
            sum(a.amount_paise) FILTER (WHERE j.event_type = 'fund') AS issued,
            sum(a.amount_paise * ((j.to_bucket = 'available')::int - (j.from_bucket = 'available')::int)) AS available,
            sum(a.amount_paise * ((j.to_bucket = 'reserved')::int - (j.from_bucket = 'reserved')::int)) AS reserved,
            sum(a.amount_paise * ((j.to_bucket = 'consumed')::int - (j.from_bucket = 'consumed')::int)) AS consumed,
            sum(a.amount_paise * ((j.to_bucket = 'refund_pending')::int - (j.from_bucket = 'refund_pending')::int)) AS pending,
            sum(a.amount_paise * ((j.to_bucket = 'refunded')::int - (j.from_bucket = 'refunded')::int)) AS refunded
        FROM lot_allocations a JOIN credit_moves j USING (account_id,move_id)
        WHERE a.account_id = p_account GROUP BY a.lot_id
    ), account_totals AS (
        SELECT coalesce(sum(available),0) AS available,coalesce(sum(reserved),0) AS reserved,coalesce(sum(pending),0) AS pending
        FROM lots
    ), expected_spend AS (
        SELECT v.scope_type,v.scope_id,r.budget_date_ist AS ist_date,
            sum(CASE WHEN r.settled_at IS NULL THEN r.hold_paise ELSE 0 END) AS reserved,
            sum(r.charged_paise) AS captured
        FROM runs r CROSS JOIN LATERAL (VALUES ('account',r.account_id),('key',r.key_id)) v(scope_type,scope_id)
        WHERE r.account_id = p_account AND r.budget_date_ist IS NOT NULL
        GROUP BY v.scope_type,v.scope_id,r.budget_date_ist
    ), receipts AS (
        SELECT r.id,r.settled_at,r.hold_paise,r.charged_paise,r.released_paise,
            coalesce(sum(l.held_paise),0) AS held,coalesce(sum(l.captured_paise),0) AS captured,
            coalesce(sum(l.released_paise),0) AS released
        FROM runs r LEFT JOIN run_lots l ON (l.account_id,l.run_id) = (r.account_id,r.id)
        WHERE r.account_id = p_account AND r.budget_date_ist IS NOT NULL GROUP BY r.id
    ), run_postings AS (
        SELECT a.account_id,j.run_id,a.lot_id,
            coalesce(sum(a.amount_paise) FILTER (WHERE j.event_type = 'run_reserve'),0) AS held,
            coalesce(sum(a.amount_paise) FILTER (WHERE j.event_type = 'run_capture'),0) AS captured,
            coalesce(sum(a.amount_paise) FILTER (WHERE j.event_type = 'run_release'),0) AS released
        FROM lot_allocations a JOIN credit_moves j USING (account_id,move_id)
        WHERE a.account_id = p_account AND j.event_type IN ('run_reserve','run_capture','run_release')
        GROUP BY a.account_id,j.run_id,a.lot_id
    ), merchant_lines AS (
        SELECT * FROM settlement_lines WHERE provider = 'razorpay' AND merchant_id = p_merchant AND environment = p_environment
    ), batches AS (
        SELECT bank_reference,sum(net_paise) AS net,min(created_at) AS first_seen
        FROM merchant_lines WHERE bank_reference IS NOT NULL GROUP BY bank_reference
    )
    SELECT 'lot_projection'::reason_code WHERE EXISTS (
        SELECT 1 FROM credit_lots l LEFT JOIN lots j ON j.lot_id = l.id WHERE l.account_id = p_account
          AND (l.issued_paise,l.available_paise,l.reserved_paise,l.consumed_paise,l.refund_pending_paise,l.refunded_paise)
           IS DISTINCT FROM (j.issued,j.available,j.reserved,j.consumed,j.pending,j.refunded))
    UNION ALL
    SELECT 'account_projection' WHERE NOT EXISTS (
        SELECT 1 FROM balances b CROSS JOIN account_totals j WHERE b.account_id = p_account
          AND (b.available_paise,b.reserved_paise,b.refund_pending_paise) = (j.available,j.reserved,j.pending))
    UNION ALL
    SELECT 'budget_projection' WHERE EXISTS (
        SELECT 1 FROM expected_spend e FULL JOIN (SELECT * FROM spend_days WHERE account_id = p_account) s
          ON (s.scope_type,s.scope_id,s.ist_date) = (e.scope_type,e.scope_id,e.ist_date)
        WHERE (coalesce(s.reserved_paise,0),coalesce(s.captured_paise,0)) <>
              (coalesce(e.reserved,0),coalesce(e.captured,0)))
    UNION ALL
    SELECT 'receipt_projection' WHERE EXISTS (
        SELECT 1 FROM receipts r LEFT JOIN credit_moves c ON c.account_id = p_account AND c.run_id = r.id
          AND c.event_type = 'run_capture'
        WHERE (r.hold_paise,r.charged_paise,r.released_paise) <> (r.held,r.captured,r.released)
          OR r.charged_paise <> coalesce(c.amount_paise,0))
    OR EXISTS (
        SELECT 1 FROM (SELECT * FROM run_lots WHERE account_id = p_account) l
        FULL JOIN run_postings j USING (account_id,run_id,lot_id)
        WHERE (l.held_paise,l.captured_paise,l.released_paise) IS DISTINCT FROM (j.held,j.captured,j.released))
    UNION ALL
    SELECT 'orphan_hold' WHERE EXISTS (
        SELECT 1 FROM runs WHERE account_id = p_account AND settled_at IS NULL
          AND deadline_at < statement_timestamp() - interval '15 seconds')
    UNION ALL
    SELECT 'funding_projection' WHERE EXISTS (
        SELECT 1 FROM orders o LEFT JOIN credit_lots l ON (l.account_id,l.order_id) = (o.account_id,o.id)
        LEFT JOIN payments p ON (p.account_id,p.id) = (l.account_id,l.payment_id)
        WHERE o.account_id = p_account AND o.provider = 'razorpay' AND (o.merchant_id,o.environment) = (p_merchant,p_environment)
          AND ((o.state = 'funded') IS DISTINCT FROM (l.id IS NOT NULL) OR
            (l.id IS NOT NULL AND (p.amount_paise,p.currency,p.provider_status,l.issued_paise)
              IS DISTINCT FROM (o.gross_paise,o.currency,'captured',o.net_paise))))
    UNION ALL
    SELECT 'refund_projection' WHERE EXISTS (
        SELECT 1 FROM refunds r LEFT JOIN credit_moves j ON (j.account_id,j.refund_id,j.event_type) = (r.account_id,r.id,'refund_reserve')
        LEFT JOIN credit_moves s ON (s.account_id,s.refund_id,s.event_type) = (r.account_id,r.id,'refund_settle')
        LEFT JOIN credit_moves f ON (f.account_id,f.refund_id,f.event_type) = (r.account_id,r.id,'refund_release')
        WHERE r.account_id = p_account AND r.provider = 'razorpay' AND (r.merchant_id,r.environment) = (p_merchant,p_environment)
          AND (r.net_paise IS DISTINCT FROM j.amount_paise
            OR (r.state = 'succeeded') IS DISTINCT FROM (s.move_id IS NOT NULL)
            OR (r.state = 'failed') IS DISTINCT FROM (f.move_id IS NOT NULL)))
    UNION ALL
    SELECT 'payment_settlement' WHERE EXISTS (
        SELECT 1 FROM payments p WHERE p.account_id = p_account AND p.provider = 'razorpay'
          AND (p.merchant_id,p.environment) = (p_merchant,p_environment) AND p.provider_status = 'captured'
          AND (EXISTS (SELECT 1 FROM merchant_lines l WHERE l.payment_id = p.id AND l.refund_id IS NULL AND l.dispute_id IS NULL)
            OR p.captured_at < p_due)
          AND (SELECT sum(l.gross_paise) FROM merchant_lines l
            WHERE l.payment_id = p.id AND l.refund_id IS NULL AND l.dispute_id IS NULL)
            IS DISTINCT FROM p.amount_paise)
    UNION ALL
    SELECT 'refund_settlement' WHERE EXISTS (
        SELECT 1 FROM refunds r WHERE r.account_id = p_account AND r.provider = 'razorpay'
          AND (r.merchant_id,r.environment) = (p_merchant,p_environment)
          AND (EXISTS (SELECT 1 FROM merchant_lines l WHERE l.refund_id = r.id)
            OR (r.state = 'succeeded' AND r.resolved_at < p_due))
          AND (r.state <> 'succeeded' OR (SELECT sum(l.gross_paise) FROM merchant_lines l WHERE l.refund_id = r.id)
            IS DISTINCT FROM -r.gross_paise))
    UNION ALL
    SELECT 'reversal_settlement' WHERE EXISTS (
        SELECT 1 FROM disputes d JOIN payments p ON (p.account_id,p.id) = (d.account_id,d.payment_id)
        WHERE d.account_id = p_account AND (p.provider,p.merchant_id,p.environment) = ('razorpay',p_merchant,p_environment)
          AND d.reversal_gross_paise IS NOT NULL
          AND (EXISTS (SELECT 1 FROM merchant_lines l WHERE l.dispute_id = d.id) OR d.created_at < p_due)
          AND (SELECT sum(l.gross_paise) FROM merchant_lines l WHERE l.dispute_id = d.id)
            IS DISTINCT FROM -d.reversal_gross_paise)
    UNION ALL
    SELECT 'bank_settlement' WHERE EXISTS (
        SELECT 1 FROM merchant_lines l LEFT JOIN batches s USING (bank_reference)
        LEFT JOIN bank_settlement_receipts b ON (b.provider,b.merchant_id,b.environment,b.bank_reference) =
          ('razorpay',p_merchant,p_environment,s.bank_reference)
        WHERE l.account_id = p_account AND (l.net_paise <> l.gross_paise - l.fee_paise - l.tax_paise
          OR (b.amount_paise IS NOT NULL AND b.amount_paise <> s.net)
          OR (b.amount_paise IS NULL AND l.created_at < p_due)))
$$;
REVOKE ALL ON FUNCTION local_reconciliation(uuid,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION local_reconciliation(uuid,text,text,timestamptz) TO agent_store_payments;

COMMIT;
