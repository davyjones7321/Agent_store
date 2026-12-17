BEGIN;

CREATE OR REPLACE FUNCTION recover_source_refund_shortfall(p_account uuid, p_refund uuid, p_dispute uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    source disputes%ROWTYPE;
    original uuid;
    lot uuid;
    recovered bigint;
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
    IF source.shortfall_paise = 0 OR EXISTS (
        SELECT 1 FROM credit_moves WHERE (account_id,event_type,source_id) =
            (p_account,'source_reversal_recovery',p_dispute)
    ) THEN RETURN; END IF;

    -- A partially used purchase may still have a shortfall after the reservation is released.
    SELECT m.move_id,l.id,least(source.shortfall_paise,l.available_paise) INTO STRICT original,lot,recovered
    FROM credit_moves m JOIN lot_allocations a USING (account_id,move_id)
    JOIN credit_lots l ON (l.account_id,l.id) = (a.account_id,a.lot_id)
    WHERE (m.account_id,m.payment_id,m.event_type) = (p_account,source.payment_id,'fund')
    FOR UPDATE OF l;
    IF recovered = 0 THEN RETURN; END IF;

    INSERT INTO credit_moves (account_id,event_type,source_id,dispute_id,original_move_id,from_bucket,to_bucket,amount_paise)
    VALUES (p_account,'source_reversal_recovery',p_dispute,p_dispute,original,'available','refunded',recovered)
    RETURNING move_id INTO movement;
    UPDATE credit_lots SET available_paise = available_paise - recovered,
        refunded_paise = refunded_paise + recovered
        WHERE (account_id,id) = (p_account,lot);
    INSERT INTO lot_allocations (account_id,move_id,lot_id,amount_paise)
    VALUES (p_account,movement,lot,recovered);
    UPDATE balances SET available_paise = available_paise - recovered WHERE account_id = p_account;
    UPDATE disputes SET shortfall_paise = shortfall_paise - recovered WHERE (account_id,id) = (p_account,p_dispute);
END;
$$;

COMMIT;
