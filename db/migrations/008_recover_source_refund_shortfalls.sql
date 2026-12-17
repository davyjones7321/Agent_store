BEGIN;

ALTER TABLE credit_moves
    DROP CONSTRAINT credit_moves_check2,
    DROP CONSTRAINT credit_moves_check3,
    ADD CONSTRAINT credit_moves_original_required CHECK (
        (event_type IN ('refund_release', 'dispute_credit', 'source_reversal', 'source_reversal_recovery'))
        = (original_move_id IS NOT NULL)),
    ADD CONSTRAINT credit_moves_event_buckets CHECK (
        (event_type = 'fund' AND payment_id IS NOT NULL AND from_bucket = 'issued' AND to_bucket = 'available')
        OR (event_type = 'run_reserve' AND run_id IS NOT NULL AND from_bucket = 'available' AND to_bucket = 'reserved')
        OR (event_type = 'run_capture' AND run_id IS NOT NULL AND from_bucket = 'reserved' AND to_bucket = 'consumed')
        OR (event_type = 'run_release' AND run_id IS NOT NULL AND from_bucket = 'reserved' AND to_bucket = 'available')
        OR (event_type = 'refund_reserve' AND refund_id IS NOT NULL AND from_bucket = 'available' AND to_bucket = 'refund_pending')
        OR (event_type = 'refund_settle' AND refund_id IS NOT NULL AND from_bucket = 'refund_pending' AND to_bucket = 'refunded')
        OR (event_type = 'refund_release' AND refund_id IS NOT NULL AND from_bucket = 'refund_pending' AND to_bucket = 'available')
        OR (event_type = 'dispute_credit' AND dispute_id IS NOT NULL AND from_bucket = 'consumed' AND to_bucket = 'available')
        OR (event_type IN ('source_reversal', 'source_reversal_recovery') AND dispute_id IS NOT NULL
            AND from_bucket = 'available' AND to_bucket = 'refunded'));

-- A webhook can post part of the debit before the rejected owner refund releases its hold.
-- Recover the remainder against the same funding move and preserve the original postings.
CREATE FUNCTION recover_source_refund_shortfall(p_account uuid, p_refund uuid, p_dispute uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    source disputes%ROWTYPE;
    original uuid;
    lot uuid;
    movement uuid;
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id',true),'')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    PERFORM 1 FROM accounts WHERE id = p_account FOR UPDATE;
    SELECT d.* INTO STRICT source FROM disputes d
    JOIN refunds r ON (r.account_id,r.payment_id) = (d.account_id,d.payment_id)
    JOIN credit_moves release ON (release.account_id,release.refund_id,release.event_type) =
        (r.account_id,r.id,'refund_release')
    WHERE (d.account_id,d.id,r.id) = (p_account,p_dispute,p_refund)
      AND d.reason = 'external_source_refund' AND d.provider_reversal_id IS NOT NULL
    FOR UPDATE OF d;
    IF source.shortfall_paise = 0 THEN RETURN; END IF;

    SELECT m.move_id,a.lot_id INTO STRICT original,lot
    FROM credit_moves m JOIN lot_allocations a USING (account_id,move_id)
    WHERE (m.account_id,m.payment_id,m.event_type) = (p_account,source.payment_id,'fund');

    INSERT INTO credit_moves (account_id,event_type,source_id,dispute_id,original_move_id,from_bucket,to_bucket,amount_paise)
    VALUES (p_account,'source_reversal_recovery',p_dispute,p_dispute,original,'available','refunded',source.shortfall_paise)
    RETURNING move_id INTO movement;
    UPDATE credit_lots SET available_paise = available_paise - source.shortfall_paise,
        refunded_paise = refunded_paise + source.shortfall_paise
        WHERE (account_id,id) = (p_account,lot);
    INSERT INTO lot_allocations (account_id,move_id,lot_id,amount_paise)
    VALUES (p_account,movement,lot,source.shortfall_paise);
    UPDATE balances SET available_paise = available_paise - source.shortfall_paise WHERE account_id = p_account;
    UPDATE disputes SET shortfall_paise = 0 WHERE (account_id,id) = (p_account,p_dispute);
END;
$$;

CREATE FUNCTION freeze_failed_key_release(p_account uuid, p_run uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id',true),'')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    UPDATE accounts SET status = 'frozen' WHERE id = p_account AND status = 'active' AND EXISTS (
        SELECT 1 FROM runs r
        JOIN api_keys k ON (k.account_id,k.id) = (r.account_id,r.key_id)
        JOIN audit_events a ON (a.account_id,a.target_id) = (r.account_id,r.id)
        WHERE (r.account_id,r.id) = (p_account,p_run) AND k.revoked_at IS NOT NULL AND r.settled_at IS NULL
          AND a.action = 'key_revoke_release_failed' AND a.reason = 'reconciliation_required'
    );
END;
$$;

REVOKE ALL ON FUNCTION recover_source_refund_shortfall(uuid,uuid,uuid),freeze_failed_key_release(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION recover_source_refund_shortfall(uuid,uuid,uuid) TO agent_store_payments;
GRANT EXECUTE ON FUNCTION freeze_failed_key_release(uuid,uuid) TO agent_store_api;

COMMIT;
