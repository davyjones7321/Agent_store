BEGIN;

-- Apply the cumulative refund limit to both owner refunds and verified source reversals.
CREATE OR REPLACE FUNCTION post_credit_move(
    p_account uuid, p_event text, p_source uuid, p_amount bigint, p_original uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    account accounts%ROWTYPE;
    receipt runs%ROWTYPE;
    issuing_key api_keys%ROWTYPE;
    refund refunds%ROWTYPE;
    dispute disputes%ROWTYPE;
    existing credit_moves%ROWTYPE;
    original credit_moves%ROWTYPE;
    movement uuid;
    source_lot uuid;
    source_payment uuid;
    purchase_order uuid;
    purchase_net bigint;
    purchase_tax bigint;
    payment_gross bigint;
    prior_refund_net numeric;
    prior_refund_tax numeric;
    source_bucket credit_bucket;
    destination_bucket credit_bucket;
    entry record;
    piece bigint;
    remaining bigint := p_amount;
    available_delta bigint;
    reserved_delta bigint;
    refund_delta bigint;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'a posting requires positive paise';
    END IF;
    SELECT * INTO STRICT account FROM accounts WHERE id = p_account FOR UPDATE;
    SELECT * INTO existing FROM credit_moves
        WHERE account_id = p_account AND event_type = p_event AND source_id = p_source;
    IF FOUND THEN
        IF (existing.amount_paise, existing.original_move_id) IS DISTINCT FROM (p_amount, p_original) THEN
            RAISE EXCEPTION 'posting identity reused with different parameters';
        END IF;
        RETURN existing.move_id;
    END IF;

    IF p_event IN ('run_reserve', 'run_capture', 'run_release') THEN
        SELECT k.* INTO STRICT issuing_key FROM api_keys AS k JOIN runs AS r
            ON (k.account_id, k.id) = (r.account_id, r.key_id)
            WHERE r.account_id = p_account AND r.id = p_source FOR UPDATE OF k;
        SELECT * INTO STRICT receipt FROM runs WHERE account_id = p_account AND id = p_source FOR UPDATE;
        IF receipt.settled_at IS NOT NULL THEN
            RAISE EXCEPTION 'cannot post new movements for a settled run';
        END IF;
        IF p_event IN ('run_reserve', 'run_capture') AND
           (account.status <> 'active' OR issuing_key.revoked_at IS NOT NULL) THEN
            RAISE EXCEPTION 'account or key is blocked';
        END IF;
        IF p_event = 'run_reserve' THEN
            IF p_amount <> receipt.hold_paise OR p_amount > issuing_key.call_cap_paise OR issuing_key.paused
               OR (issuing_key.expires_at IS NOT NULL AND issuing_key.expires_at <= clock_timestamp()) THEN
                RAISE EXCEPTION 'hold exceeds the run or key authorisation';
            END IF;
            INSERT INTO spend_days (account_id, scope_type, scope_id, key_id, ist_date)
            VALUES (p_account, 'account', p_account, NULL, receipt.budget_date_ist),
                   (p_account, 'key', receipt.key_id, receipt.key_id, receipt.budget_date_ist)
            ON CONFLICT DO NOTHING;
        END IF;
        PERFORM 1 FROM spend_days
            WHERE account_id = p_account AND ist_date = receipt.budget_date_ist
              AND ((scope_type = 'account' AND scope_id = p_account)
                OR (scope_type = 'key' AND scope_id = receipt.key_id))
            ORDER BY scope_type, scope_id FOR UPDATE;
        IF p_event = 'run_reserve' AND EXISTS (
            SELECT 1 FROM spend_days WHERE account_id = p_account AND ist_date = receipt.budget_date_ist
            AND ((scope_type = 'account' AND scope_id = p_account
                  AND reserved_paise + captured_paise + p_amount > account.daily_cap_paise)
              OR (scope_type = 'key' AND scope_id = receipt.key_id
                  AND reserved_paise + captured_paise + p_amount > issuing_key.daily_cap_paise))
        ) THEN
            RAISE EXCEPTION 'daily budget exceeded';
        END IF;
    ELSIF p_event = 'fund' THEN
        source_payment := p_source;
        SELECT o.id INTO purchase_order
            FROM payments AS p JOIN orders AS o ON (p.account_id, p.order_id) = (o.account_id, o.id)
            WHERE p.account_id = p_account AND p.id = p_source
              AND p.captured_at IS NOT NULL AND p.provider_status = 'captured'
              AND p.currency = o.currency AND p.amount_paise = o.gross_paise AND o.net_paise = p_amount
            FOR SHARE OF p, o;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'funding must match a verified capture and its purchase';
        END IF;
        INSERT INTO credit_lots (account_id, order_id, payment_id, issued_paise, created_at)
        VALUES (p_account, purchase_order, p_source, p_amount, clock_timestamp())
        RETURNING id INTO source_lot;
    ELSIF p_event IN ('refund_reserve', 'refund_settle', 'refund_release') THEN
        SELECT * INTO STRICT refund FROM refunds WHERE account_id = p_account AND id = p_source FOR NO KEY UPDATE;
        source_lot := refund.lot_id;
        IF p_amount <> refund.net_paise THEN
            RAISE EXCEPTION 'posting amount differs from refund';
        END IF;
        IF p_event = 'refund_reserve' THEN
            -- The account lock serializes postings. An unresolved refund's tax
            -- depends on whether it settles, so only one may be reserved per payment.
            IF EXISTS (
                SELECT 1 FROM refunds AS r JOIN credit_moves AS reserve
                    ON (reserve.account_id, reserve.refund_id) = (r.account_id, r.id)
                WHERE r.account_id = p_account AND r.payment_id = refund.payment_id
                  AND reserve.event_type = 'refund_reserve'
                  AND NOT EXISTS (SELECT 1 FROM credit_moves AS terminal
                      WHERE terminal.account_id = p_account AND terminal.refund_id = r.id
                        AND terminal.event_type IN ('refund_settle', 'refund_release'))
            ) THEN
                RAISE EXCEPTION 'payment already has an unresolved refund' USING ERRCODE = '23514';
            END IF;
            SELECT o.net_paise, o.tax_paise, p.amount_paise
                INTO STRICT purchase_net, purchase_tax, payment_gross
                FROM payments AS p JOIN orders AS o ON (p.account_id, p.order_id) = (o.account_id, o.id)
                WHERE p.account_id = p_account AND p.id = refund.payment_id;
            SELECT coalesce(sum(net),0),coalesce(sum(tax),0)
                INTO prior_refund_net,prior_refund_tax
                FROM (
                    SELECT r.net_paise AS net,r.tax_paise AS tax
                    FROM refunds AS r JOIN credit_moves AS m ON (m.account_id,m.refund_id) = (r.account_id,r.id)
                    WHERE (r.account_id,r.payment_id) = (p_account,refund.payment_id) AND m.event_type = 'refund_settle'
                    UNION ALL
                    SELECT d.amount_paise,d.reversal_gross_paise - d.amount_paise
                    FROM disputes AS d
                    WHERE (d.account_id,d.payment_id) = (p_account,refund.payment_id)
                      AND d.provider_reversal_id IS NOT NULL
                ) AS source_history;
            IF prior_refund_net + refund.net_paise > purchase_net
               OR prior_refund_tax + refund.tax_paise > purchase_tax
               OR prior_refund_net + prior_refund_tax + refund.gross_paise > payment_gross
               OR prior_refund_tax + refund.tax_paise <>
                  round((prior_refund_net + refund.net_paise) * purchase_tax / purchase_net) THEN
                RAISE EXCEPTION 'refund exceeds the purchase or its cumulative rounded tax' USING ERRCODE = '23514';
            END IF;
        ELSE
            SELECT * INTO STRICT original FROM credit_moves
                WHERE account_id = p_account AND event_type = 'refund_reserve' AND source_id = p_source;
            IF (p_event = 'refund_release' AND original.move_id IS DISTINCT FROM p_original)
               OR EXISTS (SELECT 1 FROM credit_moves WHERE account_id = p_account AND source_id = p_source
                          AND event_type IN ('refund_settle', 'refund_release')) THEN
                RAISE EXCEPTION 'refund already settled or reserve reference invalid';
            END IF;
        END IF;
    ELSIF p_event IN ('dispute_credit', 'source_reversal') THEN
        SELECT * INTO STRICT dispute FROM disputes WHERE account_id = p_account AND id = p_source;
        SELECT * INTO STRICT original FROM credit_moves WHERE account_id = p_account AND move_id = p_original;
        IF p_event = 'dispute_credit' THEN
            IF original.event_type <> 'run_capture' OR dispute.run_id IS DISTINCT FROM original.run_id
               OR p_amount <> dispute.amount_paise THEN
                RAISE EXCEPTION 'dispute credit must reference its original capture';
            END IF;
        ELSE
            IF original.event_type <> 'fund' OR dispute.payment_id IS DISTINCT FROM original.payment_id
               OR p_amount <> dispute.amount_paise - dispute.shortfall_paise THEN
                RAISE EXCEPTION 'source reversal must reference its original funding';
            END IF;
        END IF;
    ELSE
        RAISE EXCEPTION 'unknown credit event %', p_event;
    END IF;

    CASE p_event
        WHEN 'fund' THEN source_bucket := 'issued'; destination_bucket := 'available';
        WHEN 'run_reserve' THEN source_bucket := 'available'; destination_bucket := 'reserved';
        WHEN 'run_capture' THEN source_bucket := 'reserved'; destination_bucket := 'consumed';
        WHEN 'run_release' THEN source_bucket := 'reserved'; destination_bucket := 'available';
        WHEN 'refund_reserve' THEN source_bucket := 'available'; destination_bucket := 'refund_pending';
        WHEN 'refund_settle' THEN source_bucket := 'refund_pending'; destination_bucket := 'refunded';
        WHEN 'refund_release' THEN source_bucket := 'refund_pending'; destination_bucket := 'available';
        WHEN 'dispute_credit' THEN source_bucket := 'consumed'; destination_bucket := 'available';
        WHEN 'source_reversal' THEN source_bucket := 'available'; destination_bucket := 'refunded';
    END CASE;

    INSERT INTO credit_moves (account_id, event_type, source_id, run_id, payment_id, refund_id, dispute_id,
                              original_move_id, from_bucket, to_bucket, amount_paise)
    VALUES (p_account, p_event, p_source, receipt.id, source_payment, refund.id, dispute.id,
            p_original, source_bucket, destination_bucket, p_amount)
    RETURNING move_id INTO movement;

    FOR entry IN
        SELECT l.*, rl.held_paise - rl.captured_paise - rl.released_paise AS still_held,
               a.amount_paise - coalesce((
                   SELECT sum(ad.amount_paise) FROM credit_moves AS m JOIN lot_allocations AS ad USING (account_id, move_id)
                   WHERE m.account_id = p_account AND m.original_move_id = p_original AND ad.lot_id = l.id
               ), 0) AS still_reversible
        FROM credit_lots AS l
        LEFT JOIN run_lots AS rl ON (rl.account_id, rl.lot_id, rl.run_id) = (l.account_id, l.id, receipt.id)
        LEFT JOIN lot_allocations AS a ON (a.account_id, a.lot_id, a.move_id) = (l.account_id, l.id, p_original)
        WHERE l.account_id = p_account AND (
            (p_event = 'run_reserve' AND l.available_paise > 0)
            OR (p_event IN ('run_capture', 'run_release') AND rl.held_paise > rl.captured_paise + rl.released_paise)
            OR (source_lot = l.id)
            OR (p_event IN ('dispute_credit', 'source_reversal') AND a.move_id IS NOT NULL)
        )
        ORDER BY l.created_at, l.id FOR UPDATE OF l
    LOOP
        piece := least(remaining, CASE p_event
            WHEN 'fund' THEN entry.issued_paise
            WHEN 'run_reserve' THEN entry.available_paise
            WHEN 'run_capture' THEN entry.still_held
            WHEN 'run_release' THEN entry.still_held
            WHEN 'refund_reserve' THEN entry.available_paise
            WHEN 'refund_settle' THEN entry.refund_pending_paise
            WHEN 'refund_release' THEN entry.refund_pending_paise
            WHEN 'dispute_credit' THEN least(entry.still_reversible, entry.consumed_paise)
            WHEN 'source_reversal' THEN least(entry.still_reversible, entry.available_paise)
        END);
        CONTINUE WHEN piece <= 0;

        available_delta := piece * ((destination_bucket = 'available')::int - (source_bucket = 'available')::int);
        reserved_delta := piece * ((destination_bucket = 'reserved')::int - (source_bucket = 'reserved')::int);
        refund_delta := piece * ((destination_bucket = 'refund_pending')::int - (source_bucket = 'refund_pending')::int);
        UPDATE credit_lots SET available_paise = available_paise + available_delta,
            reserved_paise = reserved_paise + reserved_delta, refund_pending_paise = refund_pending_paise + refund_delta,
            consumed_paise = consumed_paise + piece * ((destination_bucket = 'consumed')::int - (source_bucket = 'consumed')::int),
            refunded_paise = refunded_paise + piece * (destination_bucket = 'refunded')::int
            WHERE account_id = p_account AND id = entry.id;
        INSERT INTO lot_allocations (account_id, move_id, lot_id, amount_paise)
            VALUES (p_account, movement, entry.id, piece);

        IF p_event = 'run_reserve' THEN
            INSERT INTO run_lots (account_id, run_id, lot_id, held_paise)
                VALUES (p_account, receipt.id, entry.id, piece);
        ELSIF p_event IN ('run_capture', 'run_release') THEN
            UPDATE run_lots SET captured_paise = captured_paise + piece * (p_event = 'run_capture')::int,
                released_paise = released_paise + piece * (p_event = 'run_release')::int
                WHERE account_id = p_account AND run_id = receipt.id AND lot_id = entry.id;
        END IF;
        remaining := remaining - piece;
        EXIT WHEN remaining = 0;
    END LOOP;
    IF remaining <> 0 THEN
        RAISE EXCEPTION 'insufficient eligible lot credit';
    END IF;

    UPDATE balances SET
        available_paise = available_paise + p_amount * ((destination_bucket = 'available')::int - (source_bucket = 'available')::int),
        reserved_paise = reserved_paise + p_amount * ((destination_bucket = 'reserved')::int - (source_bucket = 'reserved')::int),
        refund_pending_paise = refund_pending_paise + p_amount * ((destination_bucket = 'refund_pending')::int - (source_bucket = 'refund_pending')::int)
        WHERE account_id = p_account;
    IF receipt.id IS NOT NULL THEN
        UPDATE spend_days
        SET reserved_paise = reserved_paise + p_amount * ((p_event = 'run_reserve')::int - (p_event <> 'run_reserve')::int),
            captured_paise = captured_paise + p_amount * (p_event = 'run_capture')::int
        WHERE account_id = p_account AND ist_date = receipt.budget_date_ist
          AND ((scope_type = 'account' AND scope_id = p_account)
            OR (scope_type = 'key' AND scope_id = receipt.key_id));
    END IF;
    RETURN movement;
END;
$$;

-- Grant only to the trusted payment service after it verifies the PA capture.
COMMIT;
