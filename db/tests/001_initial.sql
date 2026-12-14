-- Run with psql -X -v ON_ERROR_STOP=1 -f db/tests/001_initial.sql after applying 001_initial.sql.
BEGIN;

CREATE ROLE fixture_payment NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT EXECUTE ON FUNCTION fund_purchase(uuid, uuid) TO fixture_payment;

DO $$
DECLARE
    tenant uuid := gen_random_uuid();
    other_tenant uuid := gen_random_uuid();
    issuing_key uuid := gen_random_uuid();
    other_key uuid := gen_random_uuid();
    purchase uuid := gen_random_uuid();
    payment uuid := gen_random_uuid();
    lot uuid;
    funding_move uuid;
    second_purchase uuid := gen_random_uuid();
    second_payment uuid := gen_random_uuid();
    second_lot uuid;
    run uuid := 'b027105c-6e08-4de1-a7b9-a3225d30a078';
    rejected_run uuid;
    web_run uuid := gen_random_uuid();
    upload uuid := '5ee99b22-ddbf-43aa-ba29-75e5768abb6d';
    replacement_upload uuid := gen_random_uuid();
    wire_id uuid;
    refund uuid := gen_random_uuid();
    fifo_refund uuid := gen_random_uuid();
    missing_job boolean;
    capture_move uuid;
    refund_move uuid;
    violated_constraint text;
    fingerprint bytea := decode(repeat('ab', 32), 'hex');
    admitted_at timestamptz := '2026-12-14 18:29:59+00';
BEGIN
    INSERT INTO accounts (id, legal_name, billing_state)
      VALUES (tenant, 'Fabricated tenant', '27'), (other_tenant, 'Fabricated other tenant', '27');
    UPDATE accounts SET daily_cap_paise = 0 WHERE id = tenant;
    UPDATE accounts SET daily_cap_paise = 10000 WHERE id = tenant;
    BEGIN
        UPDATE accounts SET daily_cap_paise = 10001 WHERE id = tenant;
        RAISE EXCEPTION 'account cap above pilot maximum was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    IF NOT EXISTS (SELECT 1 FROM balances WHERE account_id = tenant AND available_paise = 0 AND reserved_paise = 0) THEN
        RAISE EXCEPTION 'new account has no zero balance';
    END IF;
    INSERT INTO members VALUES (tenant, 'fabricated-owner', 'owner');
    INSERT INTO api_keys (id, account_id, public_prefix, secret_hmac, scopes, allowed_tool_ids)
      VALUES (issuing_key, tenant, 'fixture-1', fingerprint, ARRAY['tools:run'], ARRAY['in.gst_invoice.extract', 'in.web.clean_read']),
             (other_key, other_tenant, 'fixture-2', fingerprint, ARRAY['tools:run'], ARRAY['in.gst_invoice.extract']);

    INSERT INTO tool_versions (tool_id, version, description, unit, unit_price_paise, max_units,
                               billing_rule, input_schema, output_schema, limits, pipeline_version)
      VALUES ('in.gst_invoice.extract', 1, 'Fabricated version', 'physical_page', 250, 5,
              'accepted_document', '{}', '{}', '{}', 'fixture-v1'),
             ('in.web.clean_read', 1, 'Fabricated web version', 'document', 100, 1,
              'accepted_document', '{}', '{}', '{}', 'fixture-v1');
    UPDATE tool_versions SET admission_enabled = true WHERE version = 1;

    INSERT INTO orders (id, account_id, owner_subject, request_key, request_hmac, pack_version,
                        net_paise, tax_paise, gross_paise, tax_snapshot, billing_snapshot_ciphertext,
                        currency, state, provider, merchant_id, environment, merchant_order_id)
      VALUES (purchase, tenant, 'fabricated-owner', gen_random_uuid(), fingerprint, 'usage_100_v1',
              10000, 1800, 11800, '{}', fingerprint, 'INR', 'created', 'razorpay', 'fixture', 'test', 'fixture-order'),
             (second_purchase, tenant, 'fabricated-owner', gen_random_uuid(), fingerprint, 'usage_100_v1',
              10000, 1800, 11800, '{}', fingerprint, 'INR', 'created', 'razorpay', 'fixture', 'test', 'fixture-order-2');
    INSERT INTO payments (id, account_id, order_id, provider, merchant_id, environment, provider_payment_id,
                          amount_paise, currency, provider_status, captured_at)
      VALUES (payment, tenant, purchase, 'razorpay', 'fixture', 'test', 'fixture-payment',
              11800, 'INR', 'captured', admitted_at),
             (second_payment, tenant, second_purchase, 'razorpay', 'fixture', 'test', 'fixture-payment-2',
              11800, 'INR', 'captured', admitted_at);
    BEGIN
        INSERT INTO credit_lots (account_id, order_id, payment_id, issued_paise, available_paise)
          VALUES (tenant, purchase, payment, 10000, 10000);
        SET CONSTRAINTS purchase_lot_funded IMMEDIATE;
        RAISE EXCEPTION 'credit lot opened with an unjournaled balance';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'purchase lot requires its funding move' THEN RAISE; END IF;
    END;

    BEGIN
        UPDATE payments SET provider_status = 'authorized', captured_at = NULL WHERE id = payment;
        SET LOCAL ROLE fixture_payment;
        PERFORM fund_purchase(tenant, payment);
        RAISE EXCEPTION 'uncaptured payment was funded';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'funding must match a verified capture and its purchase' THEN RAISE; END IF;
    END;
    IF EXISTS (SELECT 1 FROM credit_lots WHERE account_id = tenant)
       OR EXISTS (SELECT 1 FROM credit_moves WHERE account_id = tenant)
       OR (SELECT available_paise FROM balances WHERE account_id = tenant) IS DISTINCT FROM 0::bigint THEN
        RAISE EXCEPTION 'rejected funding left a lot, journal move or balance';
    END IF;

    SET LOCAL ROLE fixture_payment;
    IF has_table_privilege('credit_lots', 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege('credit_lots', 'INSERT,UPDATE')
       OR has_function_privilege('post_credit_move(uuid,text,uuid,bigint,uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'payment role can write lot projections or use the generic posting function';
    END IF;
    funding_move := fund_purchase(tenant, payment);
    IF funding_move IS NULL OR fund_purchase(tenant, payment) IS DISTINCT FROM funding_move THEN
        RAISE EXCEPTION 'funding replay returned a different move';
    END IF;
    SET CONSTRAINTS purchase_lot_funded, credit_move_balanced, lot_allocation_balanced, run_moves_balanced IMMEDIATE;
    SET CONSTRAINTS purchase_lot_funded, credit_move_balanced, lot_allocation_balanced, run_moves_balanced DEFERRED;
    RESET ROLE;

    SELECT id INTO STRICT lot FROM credit_lots WHERE payment_id = payment;
    IF (SELECT available_paise FROM balances WHERE account_id = tenant) IS DISTINCT FROM 10000::bigint
       OR (SELECT count(*) FROM credit_lots WHERE account_id = tenant) <> 1
       OR (SELECT count(*) FROM credit_moves WHERE account_id = tenant) <> 1
       OR NOT EXISTS (
           SELECT 1 FROM credit_moves AS m JOIN lot_allocations AS a USING (account_id, move_id)
           JOIN credit_lots AS l ON (a.account_id, a.lot_id) = (l.account_id, l.id)
           WHERE m.move_id = funding_move AND m.event_type = 'fund' AND m.payment_id = payment
             AND a.lot_id = lot AND a.amount_paise = 10000 AND l.available_paise = 10000
       ) THEN
        RAISE EXCEPTION 'funding and replay did not leave exactly one balanced purchase';
    END IF;
    PERFORM fund_purchase(tenant, second_payment);
    SELECT id INTO STRICT second_lot FROM credit_lots WHERE payment_id = second_payment;
    INSERT INTO refunds (id, account_id, lot_id, payment_id, operation_id, provider, merchant_id,
                         environment, net_paise, tax_paise, gross_paise, reason, state)
      VALUES (fifo_refund, tenant, lot, payment, gen_random_uuid(), 'razorpay', 'fixture',
              'test', 9400, 1692, 11092, 'fixture_fifo', 'pending');
    PERFORM post_credit_move(tenant, 'refund_reserve', fifo_refund, 9400);
    PERFORM post_credit_move(tenant, 'refund_settle', fifo_refund, 9400);

    FOREACH missing_job IN ARRAY ARRAY[true, false] LOOP
        rejected_run := gen_random_uuid();
        BEGIN
            INSERT INTO runs (id, account_id, key_id, idempotency_key, request_hmac, tool_id, version,
                price_paise, version_max_units, authorised_units, ceiling_paise, hold_paise, budget_date_ist,
                created_at, deadline_at)
              VALUES (rejected_run, tenant, issuing_key, gen_random_uuid(), fingerprint, 'in.gst_invoice.extract',
                1, 250, 5, 5, 1250, 1250, '2026-12-14', admitted_at, admitted_at + interval '2 minutes');
            IF missing_job THEN
                INSERT INTO uploads (account_id, key_id, object_version, byte_length, media_hint,
                    content_hmac, expires_at, bound_run_id)
                  VALUES (tenant, issuing_key, 'fabricated-uncommitted-object', 1024, 'application/pdf',
                    fingerprint, now() + interval '15 minutes', rejected_run);
            ELSE
                INSERT INTO jobs (account_id, run_id, kind, dedupe_key)
                  VALUES (tenant, rejected_run, 'execute_run', rejected_run::text);
            END IF;
            PERFORM post_credit_move(tenant, 'run_reserve', rejected_run, 1250);
            SET CONSTRAINTS ALL IMMEDIATE;
            RAISE EXCEPTION 'incomplete admission committed';
        EXCEPTION WHEN check_violation THEN
            IF SQLERRM <> (CASE WHEN missing_job THEN 'open run requires an unfinished execution job'
                                ELSE 'open run requires a bound working input' END) THEN RAISE; END IF;
        END;
        IF EXISTS (SELECT 1 FROM runs WHERE id = rejected_run)
           OR EXISTS (SELECT 1 FROM jobs WHERE run_id = rejected_run)
           OR EXISTS (SELECT 1 FROM uploads WHERE bound_run_id = rejected_run)
           OR EXISTS (SELECT 1 FROM run_lots WHERE run_id = rejected_run)
           OR EXISTS (SELECT 1 FROM credit_moves WHERE run_id = rejected_run)
           OR EXISTS (SELECT 1 FROM spend_days WHERE account_id = tenant)
           OR EXISTS (SELECT 1 FROM credit_lots WHERE account_id = tenant AND reserved_paise <> 0)
           OR NOT EXISTS (SELECT 1 FROM balances WHERE account_id = tenant AND reserved_paise = 0 AND available_paise = 10600) THEN
            RAISE EXCEPTION 'incomplete admission left credit, budgets, lots or work behind';
        END IF;
    END LOOP;

    BEGIN
        INSERT INTO runs (account_id, key_id, idempotency_key, request_hmac, tool_id, version, price_paise,
                          version_max_units, authorised_units, ceiling_paise, hold_paise, budget_date_ist,
                          created_at, deadline_at)
          VALUES (tenant, other_key, gen_random_uuid(), fingerprint, 'in.gst_invoice.extract', 1, 250,
                  5, 5, 1250, 1250, '2026-12-14', admitted_at, admitted_at + interval '2 minutes');
        RAISE EXCEPTION 'cross-tenant key accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;

    INSERT INTO runs (id, account_id, key_id, idempotency_key, request_hmac, tool_id, version,
                      price_paise, version_max_units, authorised_units, ceiling_paise, hold_paise,
                      budget_date_ist, created_at, deadline_at)
      VALUES (run, tenant, issuing_key, '1744b247-68ae-4973-b01c-884f00e465cd', fingerprint, 'in.gst_invoice.extract', 1, 250,
              5, 5, 1250, 1250, '2026-12-14', admitted_at, admitted_at + interval '2 minutes');
    INSERT INTO jobs (account_id, run_id, kind, dedupe_key)
      VALUES (tenant, run, 'execute_run', run::text);
    INSERT INTO uploads (id, account_id, key_id, object_version, byte_length, media_hint,
                         content_hmac, expires_at)
      VALUES (upload, tenant, issuing_key, 'fabricated-object-version', 1024, 'application/pdf',
              fingerprint, now() + interval '15 minutes');
    UPDATE uploads SET bound_run_id = run WHERE id = upload;
    FOREACH wire_id IN ARRAY ARRAY[run, upload, (SELECT idempotency_key FROM runs WHERE id = run)] LOOP
        BEGIN
            PERFORM ('urn:uuid:' || wire_id)::uuid;
            RAISE EXCEPTION 'PostgreSQL accepted a URN-prefixed wire identifier';
        EXCEPTION WHEN invalid_text_representation THEN NULL;
        END;
    END LOOP;
    BEGIN
        UPDATE uploads SET object_version = 'replacement' WHERE id = upload;
        RAISE EXCEPTION 'upload replacement unexpectedly succeeded' USING ERRCODE = '23514';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'sealed upload identity, content and binding are immutable' THEN RAISE; END IF;
    END;

    PERFORM post_credit_move(tenant, 'run_reserve', run, 1250);
    BEGIN
        DELETE FROM uploads WHERE id = upload;
        INSERT INTO uploads (id, account_id, key_id, object_version, byte_length, media_hint,
                             content_hmac, expires_at, bound_run_id)
          VALUES (replacement_upload, tenant, issuing_key, 'replacement', 1024, 'application/pdf',
                  decode(repeat('cd', 32), 'hex'), now() + interval '15 minutes', run);
        SET CONSTRAINTS ALL IMMEDIATE;
        RAISE EXCEPTION 'open run accepted a replacement upload';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'cannot delete the bound upload of an open run' THEN RAISE; END IF;
    END;
    IF NOT EXISTS (SELECT 1 FROM uploads WHERE bound_run_id = run AND id = upload AND content_hmac = fingerprint)
       OR EXISTS (SELECT 1 FROM uploads WHERE id = replacement_upload) THEN
        RAISE EXCEPTION 'open run did not retain its original upload ID and content HMAC';
    END IF;

    INSERT INTO refunds (id, account_id, lot_id, payment_id, operation_id, provider, merchant_id,
                         environment, net_paise, tax_paise, gross_paise, reason, state)
      VALUES (refund, tenant, second_lot, second_payment, gen_random_uuid(), 'razorpay', 'fixture',
              'test', 9500, 1710, 11210, 'fixture', 'pending');
    BEGIN
        INSERT INTO credit_moves (account_id, event_type, source_id, refund_id, from_bucket, to_bucket, amount_paise)
          VALUES (other_tenant, 'refund_reserve', refund, refund, 'available', 'refund_pending', 9500);
        RAISE EXCEPTION 'cross-account refund journal link accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO settlement_lines (account_id, provider, merchant_id, environment, provider_line_id, batch_id,
            payment_id, refund_id, gross_paise, fee_paise, tax_paise, net_paise)
          VALUES (tenant, 'razorpay', 'fixture', 'test', 'fixture-line', 'fixture-batch',
                  payment, refund, 11210, 0, 1710, 9500);
        RAISE EXCEPTION 'settlement linked a refund to the wrong payment';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    BEGIN
        PERFORM post_credit_move(tenant, 'refund_reserve', refund, 9500);
        RAISE exception 'refund unexpectedly drew reserved credit' USING ERRCODE = '23514';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'insufficient eligible lot credit' THEN RAISE; END IF;
    END;

    capture_move := post_credit_move(tenant, 'run_capture', run, 750);
    PERFORM post_credit_move(tenant, 'run_release', run, 500);
    INSERT INTO run_results (run_id, account_id, ciphertext, schema_version, purge_at)
      VALUES (run, tenant, fingerprint, 1, admitted_at + interval '12 hours');
    UPDATE runs SET state = 'succeeded', outcome = 'accepted', billed_units = 3, charged_paise = 750,
                    released_paise = 500, settled_at = admitted_at + interval '3 seconds'
      WHERE id = run;
    UPDATE jobs SET done_at = admitted_at + interval '3 seconds' WHERE run_id = run;
    IF capture_move IS DISTINCT FROM post_credit_move(tenant, 'run_capture', run, 750) THEN
        RAISE EXCEPTION 'capture replay returned a different move';
    END IF;
    IF (SELECT count(*) FROM spend_days WHERE account_id = tenant AND ist_date = '2026-12-14'
           AND reserved_paise = 0 AND captured_paise = 750) <> 2 THEN
        RAISE EXCEPTION 'settlement did not reconcile both original IST budgets';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM run_lots WHERE (run_id, lot_id) = (run, lot)
                                              AND held_paise = 600 AND captured_paise = 600 AND released_paise = 0)
       OR NOT EXISTS (SELECT 1 FROM run_lots WHERE (run_id, lot_id) = (run, second_lot)
                                              AND held_paise = 650 AND captured_paise = 150 AND released_paise = 500) THEN
        RAISE EXCEPTION 'capture and release did not settle against the two FIFO lots';
    END IF;

    refund_move := post_credit_move(tenant, 'refund_reserve', refund, 9500);
    PERFORM post_credit_move(tenant, 'refund_release', refund, 9500, refund_move);
    IF NOT EXISTS (SELECT 1 FROM balances WHERE account_id = tenant AND available_paise = 9850
                                              AND reserved_paise = 0 AND refund_pending_paise = 0) THEN
        RAISE EXCEPTION 'balances did not reconcile after refund release';
    END IF;

    INSERT INTO runs (id, account_id, key_id, idempotency_key, request_hmac, tool_id, version,
                      price_paise, version_max_units, authorised_units, ceiling_paise, hold_paise,
                      budget_date_ist, created_at, deadline_at)
      VALUES (web_run, tenant, issuing_key, gen_random_uuid(), fingerprint, 'in.web.clean_read', 1, 100,
              1, 1, 100, 100, '2026-12-14', admitted_at, admitted_at + interval '30 seconds');
    INSERT INTO jobs (account_id, run_id, kind, dedupe_key)
      VALUES (tenant, web_run, 'execute_run', web_run::text);
    INSERT INTO run_inputs (run_id, account_id, ciphertext, purge_at)
      VALUES (web_run, tenant, fingerprint, admitted_at + interval '15 minutes');
    PERFORM post_credit_move(tenant, 'run_reserve', web_run, 100);
    SET CONSTRAINTS ALL IMMEDIATE;
    BEGIN
        UPDATE run_inputs SET ciphertext = decode('cd', 'hex') WHERE run_id = web_run;
        RAISE EXCEPTION 'bound working input was replaced';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'bound working input is immutable' THEN RAISE; END IF;
    END;
    SET CONSTRAINTS ALL DEFERRED;
    BEGIN
        DELETE FROM run_inputs WHERE run_id = web_run;
        RAISE EXCEPTION 'live input was removed from an open run';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'open run requires a bound working input' THEN RAISE; END IF;
    END;
    SET CONSTRAINTS ALL IMMEDIATE;
    BEGIN
        UPDATE jobs SET done_at = admitted_at + interval '3 seconds' WHERE run_id = web_run;
        RAISE EXCEPTION 'job retired while its run was open';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'open run requires an unfinished execution job' THEN RAISE; END IF;
    END;
    SET CONSTRAINTS ALL DEFERRED;

    PERFORM post_credit_move(tenant, 'run_release', web_run, 100);
    BEGIN
        UPDATE runs SET state = 'failed', outcome = 'no_content', released_paise = 100,
                        reason_codes = ARRAY['provider_error', 'source_conflict', 'provider_error']::reason_code[],
                        settled_at = admitted_at + interval '3 seconds' WHERE id = web_run;
        RAISE EXCEPTION 'receipt accepted duplicate reason codes';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
        IF violated_constraint <> 'runs_reason_codes_valid' THEN RAISE; END IF;
    END;
    UPDATE runs SET state = 'failed', outcome = 'no_content', released_paise = 100,
                    reason_codes = ARRAY['provider_error', 'source_conflict']::reason_code[],
                    settled_at = admitted_at + interval '3 seconds' WHERE id = web_run;
    UPDATE jobs SET done_at = admitted_at + interval '3 seconds' WHERE run_id = web_run;
END;
$$;

SET CONSTRAINTS ALL IMMEDIATE;

SELECT json_build_object(
    'receipt', json_build_object(
        'run_id', failure.id, 'tool_id', failure.tool_id, 'version', failure.version,
        'state', failure.state, 'outcome', failure.outcome, 'hold_paise', failure.hold_paise,
        'reserved_paise', 0, 'charged_paise', failure.charged_paise, 'released_paise', failure.released_paise,
        'billed_units', failure.billed_units, 'reason_codes', failure.reason_codes),
    'submission', json_build_object(
        'tool_id', invoice.tool_id, 'version', invoice.version, 'max_price_paise', invoice.ceiling_paise,
        'idempotency_key', invoice.idempotency_key,
        'payload', json_build_object('upload_id', u.id, 'max_pages', invoice.authorised_units)),
    'invoice_run_id', invoice.id
) AS wire_fixture
FROM runs AS failure
JOIN runs AS invoice ON invoice.account_id = failure.account_id AND invoice.tool_id = 'in.gst_invoice.extract'
JOIN uploads AS u ON u.bound_run_id = invoice.id
WHERE failure.tool_id = 'in.web.clean_read' AND failure.state = 'failed'
\gset
\echo v1 wire fixture :wire_fixture

DO $$
DECLARE
    tenant uuid := (SELECT id FROM accounts WHERE legal_name = 'Fabricated other tenant');
    purchase uuid := gen_random_uuid();
    payment uuid := gen_random_uuid();
    lot uuid;
    case_id uuid;
    unresolved_id uuid;
    blocked_id uuid;
    reserve_move uuid;
    fingerprint bytea := decode(repeat('ab', 32), 'hex');
    portion record;
BEGIN
    SET CONSTRAINTS ALL DEFERRED;
    INSERT INTO members VALUES (tenant, 'fabricated-rounding-owner', 'owner');
    INSERT INTO orders (id, account_id, owner_subject, request_key, request_hmac, pack_version,
                        net_paise, tax_paise, gross_paise, tax_snapshot, billing_snapshot_ciphertext,
                        currency, state, provider, merchant_id, environment, merchant_order_id)
      VALUES (purchase, tenant, 'fabricated-rounding-owner', gen_random_uuid(), fingerprint, 'usage_100_v1',
              10000, 1800, 11800, '{}', fingerprint, 'INR', 'created', 'razorpay', 'fixture', 'test', 'fixture-rounding-order');
    INSERT INTO payments (id, account_id, order_id, provider, merchant_id, environment, provider_payment_id,
                          amount_paise, currency, provider_status, captured_at)
      VALUES (payment, tenant, purchase, 'razorpay', 'fixture', 'test', 'fixture-rounding-payment',
              11800, 'INR', 'captured', now());
    PERFORM fund_purchase(tenant, payment);
    SELECT id INTO STRICT lot FROM credit_lots WHERE payment_id = payment;

    INSERT INTO refunds (account_id, lot_id, payment_id, operation_id, provider, merchant_id,
                         environment, net_paise, tax_paise, gross_paise, reason, state)
      VALUES (tenant, lot, payment, gen_random_uuid(), 'razorpay', 'fixture', 'test',
              3, 1, 4, 'fixture_unresolved', 'pending')
      RETURNING id INTO unresolved_id;
    reserve_move := post_credit_move(tenant, 'refund_reserve', unresolved_id, 3);
    IF post_credit_move(tenant, 'refund_reserve', unresolved_id, 3) IS DISTINCT FROM reserve_move THEN
        RAISE EXCEPTION 'retry of the unresolved reservation did not replay';
    END IF;
    INSERT INTO refunds (account_id, lot_id, payment_id, operation_id, provider, merchant_id,
                         environment, net_paise, tax_paise, gross_paise, reason, state)
      VALUES (tenant, lot, payment, gen_random_uuid(), 'razorpay', 'fixture', 'test',
              3, 0, 3, 'fixture_second_unresolved', 'pending')
      RETURNING id INTO blocked_id;
    BEGIN
        PERFORM post_credit_move(tenant, 'refund_reserve', blocked_id, 3);
        RAISE EXCEPTION 'two refunds reserved against the same payment';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'payment already has an unresolved refund' THEN RAISE; END IF;
    END;
    PERFORM post_credit_move(tenant, 'refund_release', unresolved_id, 3, reserve_move);
    BEGIN
        PERFORM post_credit_move(tenant, 'refund_reserve', blocked_id, 3);
        RAISE EXCEPTION 'second refund retained stale zero tax after release';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'refund exceeds the purchase or its cumulative rounded tax' THEN RAISE; END IF;
    END;
    IF EXISTS (SELECT 1 FROM credit_moves WHERE refund_id = blocked_id) THEN
        RAISE EXCEPTION 'rejected reservation posted a movement';
    END IF;

    FOR portion IN SELECT * FROM (VALUES
        (1, 3, 2, false, false),    -- Too much tax on the first partial refund.
        (2, 3, 1, true, true),     -- A failed provider operation returns the reserved credit.
        (3, 3, 1, true, false),
        (4, 22, 4, true, false),   -- The running 25 paise allocates 4.5 paise of tax, rounded up.
        (5, 9975, 1796, false, false), -- Standalone rounding would exceed the original GST and gross.
        (6, 9975, 1795, true, false)
    ) AS parts(step, net, tax, allowed, should_release) ORDER BY step LOOP
        INSERT INTO refunds (account_id, lot_id, payment_id, operation_id, provider, merchant_id,
                             environment, net_paise, tax_paise, gross_paise, reason, state)
          VALUES (tenant, lot, payment, gen_random_uuid(), 'razorpay', 'fixture', 'test',
                  portion.net, portion.tax, portion.net + portion.tax, 'fixture_rounding', 'pending')
          RETURNING id INTO case_id;
        BEGIN
            reserve_move := post_credit_move(tenant, 'refund_reserve', case_id, portion.net);
            IF NOT portion.allowed THEN RAISE EXCEPTION 'excess refund tax was accepted'; END IF;
        EXCEPTION WHEN check_violation THEN
            IF portion.allowed OR SQLERRM <> 'refund exceeds the purchase or its cumulative rounded tax' THEN RAISE; END IF;
        END;
        IF portion.allowed AND portion.should_release THEN
            PERFORM post_credit_move(tenant, 'refund_release', case_id, portion.net, reserve_move);
        ELSIF portion.allowed THEN
            PERFORM post_credit_move(tenant, 'refund_settle', case_id, portion.net);
        END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM credit_lots WHERE id = lot AND refunded_paise = 10000
                   AND available_paise = 0 AND refund_pending_paise = 0) THEN
        RAISE EXCEPTION 'successive refunds did not reconcile to the original lot';
    END IF;
    SET CONSTRAINTS ALL IMMEDIATE;
END;
$$;

CREATE ROLE fixture_tenant_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT SELECT ON runs, run_results TO fixture_tenant_reader;
SELECT
    set_config('agent_store.fixture_account', (SELECT id::text FROM accounts WHERE legal_name = 'Fabricated tenant'), true),
    set_config('agent_store.fixture_other', (SELECT id::text FROM accounts WHERE legal_name = 'Fabricated other tenant'), true);

SET LOCAL ROLE fixture_tenant_reader;
DO $$
DECLARE
    own_account uuid := current_setting('agent_store.fixture_account')::uuid;
    other_account uuid := current_setting('agent_store.fixture_other')::uuid;
BEGIN
    IF NOT (row_security_active('runs') AND row_security_active('run_results')) THEN
        RAISE EXCEPTION 'tenant reader must be subject to row-level security';
    END IF;
    PERFORM set_config('agent_store.account_id', own_account::text, true);
    IF (SELECT count(*) FROM runs) <> 2 OR (SELECT count(*) FROM run_results) <> 1
       OR NOT EXISTS (SELECT 1 FROM runs AS r JOIN run_results AS result
                       ON (r.account_id, r.id) = (result.account_id, result.run_id)
                       WHERE r.account_id = own_account AND r.charged_paise = 750) THEN
        RAISE EXCEPTION 'tenant reader cannot read its own receipts and accepted result';
    END IF;
    PERFORM set_config('agent_store.account_id', other_account::text, true);
    IF EXISTS (SELECT 1 FROM runs) OR EXISTS (SELECT 1 FROM run_results) THEN
        RAISE EXCEPTION 'tenant reader can see another account receipts or results';
    END IF;
END;
$$;
RESET ROLE;

DO $$
DECLARE
    receipt runs%ROWTYPE;
    refund_case refunds%ROWTYPE;
    result run_results%ROWTYPE;
    web_receipt runs%ROWTYPE;
BEGIN
    SELECT r.* INTO STRICT receipt FROM runs AS r JOIN accounts AS a ON a.id = r.account_id
        WHERE a.legal_name = 'Fabricated tenant' AND r.tool_id = 'in.gst_invoice.extract';
    SELECT * INTO STRICT refund_case FROM refunds WHERE account_id = receipt.account_id AND reason = 'fixture';
    SELECT * INTO STRICT web_receipt FROM runs WHERE tool_id = 'in.web.clean_read';
    IF NOT EXISTS (SELECT 1 FROM deletion_queue WHERE kind = 'intermediates' AND run_id = web_receipt.id
                   AND purge_at = web_receipt.settled_at + interval '15 minutes')
       OR NOT EXISTS (SELECT 1 FROM deletion_queue AS q JOIN uploads AS u ON q.upload_id = u.id
                      WHERE u.bound_run_id = receipt.id AND q.kind = 'upload'
                        AND q.purge_at = receipt.settled_at + interval '15 minutes') THEN
        RAISE EXCEPTION 'settlement did not schedule working files for purge';
    END IF;
    BEGIN
        UPDATE run_inputs SET purge_at = web_receipt.settled_at + interval '15 minutes 1 second'
          WHERE run_id = web_receipt.id;
        RAISE EXCEPTION 'terminal input accepted a purge date beyond 15 minutes';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'working input must belong to a web run and have a bounded purge deadline' THEN RAISE; END IF;
    END;
    BEGIN
        INSERT INTO credit_moves (account_id, event_type, source_id, refund_id, from_bucket, to_bucket, amount_paise)
          VALUES (receipt.account_id, 'refund_settle', refund_case.id, refund_case.id, 'refund_pending', 'refunded', 9500);
        RAISE EXCEPTION 'unbalanced movement accepted';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'lot allocations must sum to the credit move' THEN RAISE; END IF;
    END;

    SELECT * INTO STRICT result FROM run_results WHERE run_id = receipt.id;
    BEGIN
        UPDATE run_results SET ciphertext = decode('cd', 'hex') WHERE run_id = receipt.id;
        RAISE EXCEPTION 'accepted result ciphertext was replaced';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'accepted result is immutable' THEN RAISE; END IF;
    END;
    IF (SELECT ciphertext FROM run_results WHERE run_id = receipt.id) IS DISTINCT FROM result.ciphertext THEN
        RAISE EXCEPTION 'accepted ciphertext changed';
    END IF;

    BEGIN
        -- A scheduled purge completes its existing request atomically.
        INSERT INTO deletion_queue (account_id, run_id, kind, purge_at)
          VALUES (receipt.account_id, receipt.id, 'result', result.purge_at);
        DELETE FROM run_results WHERE run_id = receipt.id;
        IF NOT EXISTS (SELECT 1 FROM deletion_queue WHERE run_id = receipt.id
                       AND kind = 'result' AND deleted_at IS NOT NULL) THEN
            RAISE EXCEPTION 'scheduled result deletion did not complete its tombstone';
        END IF;
        RAISE EXCEPTION 'roll back fixture purge' USING ERRCODE = 'P0002';
    EXCEPTION WHEN no_data_found THEN
        IF SQLERRM <> 'roll back fixture purge' THEN RAISE; END IF;
    END;
    IF NOT EXISTS (SELECT 1 FROM run_results WHERE run_id = receipt.id)
       OR EXISTS (SELECT 1 FROM deletion_queue WHERE run_id = receipt.id AND kind = 'result') THEN
        RAISE EXCEPTION 'rolling back the purge did not restore the result and queue';
    END IF;

    -- An immediate authorised deletion also writes its own tombstone.
    DELETE FROM run_results WHERE run_id = receipt.id;
    IF EXISTS (SELECT 1 FROM run_results WHERE run_id = receipt.id)
       OR NOT EXISTS (SELECT 1 FROM deletion_queue WHERE (account_id, run_id) = (receipt.account_id, receipt.id)
                      AND kind = 'result' AND deleted_at IS NOT NULL) THEN
        RAISE EXCEPTION 'result deletion did not record its tombstone';
    END IF;
    BEGIN
        DELETE FROM deletion_queue WHERE run_id = receipt.id AND kind = 'result';
        RAISE EXCEPTION 'result tombstone was removed';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'result deletion tombstone is immutable' THEN RAISE; END IF;
    END;
    BEGIN
        INSERT INTO run_results SELECT (result).*;
        RAISE EXCEPTION 'deleted result was resurrected';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'success requires a bounded accepted result' THEN RAISE; END IF;
    END;
    IF (SELECT to_jsonb(r) FROM runs AS r WHERE id = receipt.id) IS DISTINCT FROM to_jsonb(receipt)
       OR (SELECT amount_paise FROM credit_moves WHERE run_id = receipt.id
           AND event_type = 'run_capture') IS DISTINCT FROM 750::bigint THEN
        RAISE EXCEPTION 'result deletion changed the receipt';
    END IF;
    DELETE FROM run_inputs WHERE run_id = web_receipt.id;
    IF NOT FOUND THEN RAISE EXCEPTION 'terminal web input could not be purged'; END IF;
    BEGIN
        INSERT INTO run_inputs (run_id, account_id, ciphertext, purge_at)
          VALUES (web_receipt.id, web_receipt.account_id, result.ciphertext, web_receipt.settled_at);
        RAISE EXCEPTION 'purged terminal input was rebound';
    EXCEPTION WHEN check_violation THEN
        IF SQLERRM <> 'terminal run cannot bind a working input' THEN RAISE; END IF;
    END;
END;
$$;

ROLLBACK;
