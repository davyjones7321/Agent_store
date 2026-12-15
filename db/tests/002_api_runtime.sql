BEGIN;

SELECT gen_random_uuid() AS account_id, gen_random_uuid() AS key_id, gen_random_uuid() AS run_id,
       gen_random_uuid() AS upload_id, gen_random_uuid() AS order_id, gen_random_uuid() AS payment_id,
       gen_random_uuid() AS storage_generation \gset
SELECT :'storage_generation' || ':' || gen_random_uuid() AS object_version \gset

INSERT INTO accounts (id, legal_name, billing_state) VALUES (:'account_id', 'Fabricated API tenant', '27');
INSERT INTO members VALUES (:'account_id', 'fabricated-owner', 'owner');
INSERT INTO api_keys (id,account_id,public_prefix,secret_hmac,scopes,allowed_tool_ids)
VALUES (:'key_id',:'account_id','fabricated-prefix',decode(repeat('ab',32),'hex'),
        ARRAY['tools:run','runs:read'],ARRAY['in.gst_invoice.extract']);
INSERT INTO orders (id,account_id,owner_subject,request_key,request_hmac,pack_version,net_paise,tax_paise,gross_paise,
    tax_snapshot,billing_snapshot_ciphertext,currency,state,provider,merchant_id,environment,merchant_order_id)
VALUES (:'order_id',:'account_id','fabricated-owner',gen_random_uuid(),decode(repeat('ab',32),'hex'),
    'usage_100_v1',10000,1800,11800,'{}',decode('00','hex'),'INR','created','razorpay','fixture','test','api-fixture-order');
INSERT INTO payments (id,account_id,order_id,provider,merchant_id,environment,provider_payment_id,
    amount_paise,currency,provider_status,captured_at)
VALUES (:'payment_id',:'account_id',:'order_id','razorpay','fixture','test','api-fixture-payment',11800,'INR','captured',now());
SELECT fund_purchase(:'account_id',:'payment_id');
UPDATE tool_versions SET admission_enabled = true WHERE tool_id = 'in.gst_invoice.extract';

SET LOCAL ROLE agent_store_api;
DO $$
BEGIN
    IF (SELECT count(*) FROM api_key_locator('fabricated-prefix') WHERE live) <> 1
        OR EXISTS (SELECT 1 FROM api_keys)
        OR has_function_privilege('coordinator_post_run(uuid,uuid,bigint,bigint)', 'EXECUTE')
        OR has_function_privilege('post_credit_move(uuid,text,uuid,bigint,uuid)', 'EXECUTE')
        OR has_function_privilege('fund_purchase(uuid,uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'API locator or money privileges are incorrect';
    END IF;
END;
$$;
SELECT set_config('agent_store.account_id', :'account_id', true);
SELECT 1 FROM accounts WHERE id = :'account_id' FOR NO KEY UPDATE;
SELECT 1 FROM api_keys WHERE id = :'key_id' FOR NO KEY UPDATE;
SELECT * FROM api_enabled_tool('in.gst_invoice.extract',1);
INSERT INTO uploads (id,account_id,key_id,object_version,byte_length,media_hint,content_hmac,sealed_at,expires_at)
VALUES (:'upload_id',:'account_id',:'key_id',:'object_version',1,'application/pdf',decode(repeat('ab',32),'hex'),
        now(),now() + interval '15 minutes');
INSERT INTO runs (id,account_id,key_id,idempotency_key,request_hmac,tool_id,version,price_paise,
    version_max_units,authorised_units,ceiling_paise,hold_paise,budget_date_ist,created_at,deadline_at)
VALUES (:'run_id',:'account_id',:'key_id',gen_random_uuid(),decode(repeat('ab',32),'hex'),'in.gst_invoice.extract',
    1,250,5,2,500,500,(now() AT TIME ZONE 'Asia/Kolkata')::date,now(),now() + interval '120 seconds');
UPDATE uploads SET bound_run_id = :'run_id' WHERE id = :'upload_id';
SELECT api_reserve_run(:'account_id',:'run_id',500);
INSERT INTO jobs (account_id,kind,run_id,dedupe_key) VALUES (:'account_id','execute_run',:'run_id','fixture-api-run');
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
RESET ROLE;

SET LOCAL ROLE agent_store_coordinator;
DO $$
BEGIN
    IF (SELECT count(*) FROM coordinator_candidates('claim')) <> 1
       OR EXISTS (SELECT 1 FROM coordinator_candidates('sweep'))
       OR has_function_privilege('api_key_locator(text)', 'EXECUTE')
       OR has_function_privilege('post_credit_move(uuid,text,uuid,bigint,uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'coordinator candidates or money privileges are incorrect';
    END IF;
END;
$$;
SELECT 1 FROM runs WHERE id = :'run_id' FOR UPDATE;
SELECT 1 FROM spend_days WHERE account_id = :'account_id' ORDER BY scope_type,scope_id FOR UPDATE;
SELECT 1 FROM credit_lots WHERE account_id = :'account_id' ORDER BY created_at,id FOR UPDATE;
SELECT 1 FROM jobs WHERE run_id = :'run_id' FOR UPDATE;
INSERT INTO run_results VALUES (:'run_id',:'account_id',decode(repeat('ab',29),'hex'),1,now() + interval '24 hours');
SELECT coordinator_post_run(:'account_id',:'run_id',250,250);
UPDATE jobs SET done_at = now() WHERE run_id = :'run_id';
UPDATE runs SET state = 'succeeded',outcome = 'accepted',settled_at = now(),billed_units = 1,
    charged_paise = 250,released_paise = 250 WHERE id = :'run_id';
SET CONSTRAINTS ALL IMMEDIATE;
RESET ROLE;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM balances WHERE available_paise = 9750 AND reserved_paise = 0)
       OR (SELECT count(*) FROM spend_days WHERE captured_paise = 250 AND reserved_paise = 0) <> 2 THEN
        RAISE EXCEPTION 'role-scoped posting must settle the original hold and both budgets';
    END IF;
END;
$$;

UPDATE deletion_queue SET purge_at = clock_timestamp() WHERE upload_id = :'upload_id';
SET LOCAL ROLE agent_store_coordinator;
SELECT set_config('agent_store.account_id', '', true);
SELECT * FROM coordinator_upload_purge_candidates(:'storage_generation');
SELECT coordinator_finish_upload_purge(:'account_id', :'upload_id', :'object_version');
SELECT set_config('agent_store.account_id', :'account_id', true);
SET CONSTRAINTS ALL DEFERRED;
SELECT coordinator_prepare_upload_purge(:'account_id', :'upload_id', :'object_version');
SET CONSTRAINTS ALL IMMEDIATE;
SELECT coordinator_finish_upload_purge(:'account_id', :'upload_id', :'object_version');
RESET ROLE;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM uploads WHERE object_version IS NULL AND content_hmac IS NULL AND purged_at IS NOT NULL)
       OR NOT EXISTS (SELECT 1 FROM deletion_queue WHERE kind = 'upload' AND deleted_at IS NOT NULL) THEN
        RAISE EXCEPTION 'the upload purge must clear its binding and retain its deletion receipt';
    END IF;
END;
$$;

ROLLBACK;
