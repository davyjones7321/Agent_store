BEGIN;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_store_payments') THEN
        CREATE ROLE agent_store_payments NOLOGIN NOSUPERUSER NOBYPASSRLS;
    END IF;
END $$;
GRANT USAGE ON SCHEMA public TO agent_store_payments;

ALTER TABLE orders ADD COLUMN dispatch_started_at timestamptz,
    ADD COLUMN paid_observed_at timestamptz,
    ADD COLUMN next_check_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE refunds ADD COLUMN next_check_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE webhook_events ADD COLUMN next_check_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN disposition reason_code,
    ADD COLUMN provider_dispute_id text;
ALTER TABLE disputes ADD COLUMN provider_reversal_id text, ADD COLUMN reversal_gross_paise public_paise;
-- Cumulative rounding can leave a verified gross reversal with zero new entitlement to reverse.
ALTER TABLE disputes DROP CONSTRAINT disputes_amount_paise_check,
    ADD CHECK (amount_paise > 0 OR (payment_id IS NOT NULL AND provider_reversal_id IS NOT NULL
        AND coalesce(reversal_gross_paise,0) > 0));
CREATE UNIQUE INDEX disputes_source_reversal ON disputes (payment_id,provider_reversal_id)
    WHERE provider_reversal_id IS NOT NULL;
CREATE UNIQUE INDEX disputes_run_charge ON disputes (account_id,run_id) WHERE run_id IS NOT NULL;
CREATE INDEX orders_payment_work ON orders (next_check_at) WHERE state IN ('pending','created');
CREATE INDEX refunds_payment_work ON refunds (next_check_at) WHERE state IN ('requested','pending');
CREATE INDEX webhook_payment_work ON webhook_events (next_check_at) WHERE processed_at IS NULL;

-- Only the payment connection can discover work across tenants. Its posting
-- functions still check the transaction-local tenant before touching money.
DO $$
DECLARE relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['orders','payments','webhook_events','refunds','credit_lots',
        'credit_moves','lot_allocations','accounts','billing_docs','settlement_lines','balances','spend_days',
        'run_lots','runs','audit_events','disputes'] LOOP
        EXECUTE format('CREATE POLICY payment_service ON %I TO agent_store_payments USING (true)', relation);
    END LOOP;
END;
$$;
GRANT SELECT ON orders,payments,webhook_events,refunds,credit_lots,credit_moves,lot_allocations,accounts,
    billing_docs,settlement_lines,balances,spend_days,run_lots,runs TO agent_store_payments;
GRANT INSERT ON payments,webhook_events,billing_docs,audit_events TO agent_store_payments;
GRANT SELECT,INSERT ON disputes TO agent_store_payments;
GRANT UPDATE (dispatch_started_at,paid_observed_at,next_check_at,provider_order_id,state) ON orders TO agent_store_payments;
GRANT UPDATE (account_id,next_check_at,processed_at,disposition) ON webhook_events TO agent_store_payments;
GRANT UPDATE (next_check_at,provider_refund_id,state,resolved_at) ON refunds TO agent_store_payments;
GRANT UPDATE (status) ON accounts TO agent_store_payments;
CREATE SEQUENCE payment_billing_sequence;
GRANT USAGE ON SEQUENCE payment_billing_sequence TO agent_store_payments;

GRANT SELECT ON members,orders,refunds,payments,credit_lots TO agent_store_api;
GRANT SELECT (id,account_id,source_move_id) ON billing_docs TO agent_store_api;
GRANT INSERT ON orders,refunds,api_keys,audit_events TO agent_store_api;
GRANT SELECT,INSERT ON disputes TO agent_store_api;
GRANT UPDATE (daily_cap_paise) ON accounts TO agent_store_api;
GRANT UPDATE (scopes,allowed_tool_ids,call_cap_paise,daily_cap_paise,expires_at,paused,revoked_at)
    ON api_keys TO agent_store_api;

CREATE FUNCTION owner_accounts(p_subject text) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT account_id FROM members WHERE oidc_subject = p_subject AND role = 'owner' ORDER BY account_id
$$;

CREATE FUNCTION payment_post(p_account uuid, p_action text, p_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE amount bigint;
DECLARE original uuid;
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id',true),'')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    IF p_action = 'fund' AND pg_has_role(session_user,'agent_store_payments','MEMBER') THEN
        RETURN fund_purchase(p_account,p_id);
    END IF;
    IF p_action = 'source_reversal' AND pg_has_role(session_user,'agent_store_payments','MEMBER') THEN
        SELECT d.amount_paise - d.shortfall_paise,j.move_id INTO STRICT amount,original
        FROM disputes d JOIN credit_moves j ON (j.account_id,j.payment_id,j.event_type) = (d.account_id,d.payment_id,'fund')
        WHERE (d.account_id,d.id) = (p_account,p_id) AND d.provider_reversal_id IS NOT NULL;
        RETURN post_credit_move(p_account,p_action,p_id,amount,original);
    END IF;
    IF p_action IS NULL OR p_action NOT IN ('refund_reserve','refund_settle','refund_release') OR
       (p_action <> 'refund_reserve' AND NOT pg_has_role(session_user,'agent_store_payments','MEMBER')) THEN
        RAISE EXCEPTION 'invalid posting authority';
    END IF;
    SELECT net_paise INTO STRICT amount FROM refunds WHERE (account_id,id) = (p_account,p_id);
    IF p_action = 'refund_release' THEN
        SELECT move_id INTO STRICT original FROM credit_moves
            WHERE account_id = p_account AND refund_id = p_id AND event_type = 'refund_reserve';
    END IF;
    RETURN post_credit_move(p_account,p_action,p_id,amount,original);
END;
$$;

CREATE FUNCTION cancel_authorised_run(p_account uuid,p_run uuid,p_reason reason_code) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target runs%ROWTYPE;
DECLARE work jobs%ROWTYPE;
DECLARE stamp timestamptz;
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id',true),'')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    PERFORM 1 FROM accounts WHERE id = p_account FOR NO KEY UPDATE;
    SELECT * INTO target FROM runs WHERE (account_id,id) = (p_account,p_run);
    IF NOT FOUND OR target.settled_at IS NOT NULL THEN RETURN; END IF;
    PERFORM 1 FROM api_keys WHERE (account_id,id) = (p_account,target.key_id) FOR NO KEY UPDATE;
    PERFORM 1 FROM runs WHERE (account_id,id) = (p_account,p_run) FOR UPDATE;
    PERFORM 1 FROM spend_days WHERE account_id = p_account AND ist_date = target.budget_date_ist
        AND ((scope_type,scope_id) = ('account',p_account) OR (scope_type,scope_id) = ('key',target.key_id))
        ORDER BY scope_type,scope_id FOR UPDATE;
    PERFORM 1 FROM credit_lots l JOIN run_lots h ON (h.account_id,h.lot_id) = (l.account_id,l.id)
        WHERE (h.account_id,h.run_id) = (p_account,p_run) ORDER BY l.created_at,l.id FOR UPDATE OF l;
    SELECT * INTO STRICT work FROM jobs WHERE (account_id,run_id) = (p_account,p_run) FOR UPDATE;
    stamp := clock_timestamp();
    PERFORM post_credit_move(p_account,'run_release',p_run,target.hold_paise);
    UPDATE jobs SET done_at = stamp,lease_until = NULL,epoch = epoch + 1,terminal_error = p_reason WHERE id = work.id;
    UPDATE run_attempts SET ended_at = stamp,stage = 'cancelled',verified_units = 0
        WHERE run_id = p_run AND epoch = work.epoch AND ended_at IS NULL;
    UPDATE runs SET state = 'failed',outcome = 'cancelled',reason_codes = ARRAY[p_reason],
        settled_at = stamp,billed_units = 0,charged_paise = 0,released_paise = target.hold_paise WHERE id = p_run;
    -- Validate the job/result relationships here, with the posting owner's
    -- privileges. The payment worker has no permission to read invoice data.
    SET CONSTRAINTS run_has_execution,job_preserves_execution,run_has_accepted_result IMMEDIATE;
    SET CONSTRAINTS run_has_execution,job_preserves_execution,run_has_accepted_result DEFERRED;
END;
$$;
REVOKE ALL ON FUNCTION cancel_authorised_run(uuid,uuid,reason_code) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cancel_authorised_run(uuid,uuid,reason_code) TO agent_store_payments,agent_store_api;

CREATE FUNCTION owner_delete_content(p_account uuid,p_kind text,p_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE linked_run uuid;
DECLARE is_open boolean;
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id',true),'')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    IF p_kind = 'result' THEN
        SELECT settled_at IS NULL INTO is_open FROM runs WHERE (account_id,id) = (p_account,p_id);
        IF NOT FOUND THEN RETURN 'missing'; END IF;
        IF is_open THEN RETURN 'running'; END IF;
        DELETE FROM run_results WHERE (account_id,run_id) = (p_account,p_id);
        RETURN 'deleted';
    END IF;
    IF p_kind <> 'upload' THEN RAISE EXCEPTION 'invalid deletion target'; END IF;
    PERFORM 1 FROM accounts WHERE id = p_account FOR NO KEY UPDATE;
    SELECT bound_run_id INTO linked_run FROM uploads WHERE (account_id,id) = (p_account,p_id);
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    IF linked_run IS NOT NULL THEN
        PERFORM cancel_authorised_run(p_account,linked_run,'input_deleted');
    END IF;
    INSERT INTO deletion_queue (account_id,upload_id,kind,purge_at)
    VALUES (p_account,p_id,'upload',clock_timestamp())
    ON CONFLICT (upload_id) WHERE upload_id IS NOT NULL DO UPDATE
      SET purge_at = least(deletion_queue.purge_at,excluded.purge_at);
    RETURN 'scheduled';
END;
$$;

REVOKE ALL ON FUNCTION owner_accounts(text),payment_post(uuid,text,uuid),owner_delete_content(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION owner_accounts(text),payment_post(uuid,text,uuid),owner_delete_content(uuid,text,uuid) TO agent_store_api;
GRANT EXECUTE ON FUNCTION payment_post(uuid,text,uuid) TO agent_store_payments;

COMMIT;
