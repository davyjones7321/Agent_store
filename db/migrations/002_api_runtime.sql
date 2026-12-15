BEGIN;

ALTER TABLE uploads ADD COLUMN object_ready boolean NOT NULL DEFAULT true;
ALTER TABLE uploads ADD CHECK (bound_run_id IS NULL OR object_ready);
CREATE UNIQUE INDEX uploads_object_version_unique ON uploads(object_version) WHERE object_version IS NOT NULL;
ALTER TABLE deletion_queue ADD COLUMN upload_object_version text;

-- The prefix is public. The API compares the keyed digest before selecting
-- an account context and rechecks it under the tenant's policy locks.
CREATE FUNCTION api_key_locator(p_prefix text)
RETURNS TABLE (account_id uuid, key_id uuid, secret_hmac bytea, live boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT account_id,id,secret_hmac,revoked_at IS NULL AND (expires_at IS NULL OR expires_at > statement_timestamp())
    FROM api_keys WHERE public_prefix = p_prefix
$$;

CREATE FUNCTION api_enabled_tool(p_id text, p_version int)
RETURNS TABLE (unit_price_paise bigint, max_units integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT unit_price_paise,max_units FROM tool_versions
    WHERE tool_id = p_id AND version = p_version AND admission_enabled FOR SHARE
$$;

CREATE FUNCTION api_reserve_run(p_account uuid, p_run uuid, p_hold bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id', true), '')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    PERFORM post_credit_move(p_account, 'run_reserve', p_run, p_hold);
END;
$$;

CREATE FUNCTION coordinator_post_run(p_account uuid, p_run uuid, p_capture bigint, p_release bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id', true), '')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    IF p_capture > 0 THEN PERFORM post_credit_move(p_account, 'run_capture', p_run, p_capture); END IF;
    IF p_release > 0 THEN PERFORM post_credit_move(p_account, 'run_release', p_run, p_release); END IF;
END;
$$;

CREATE FUNCTION coordinator_candidates(p_mode text)
RETURNS TABLE (account_id uuid, key_id uuid, run_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    WITH wall AS MATERIALIZED (SELECT clock_timestamp() AS stamp)
    SELECT r.account_id, r.key_id, r.id
    FROM wall, runs r JOIN accounts a ON a.id = r.account_id
    JOIN api_keys k ON (k.account_id,k.id) = (r.account_id,r.key_id)
    JOIN jobs j ON (j.account_id,j.run_id) = (r.account_id,r.id) AND j.kind = 'execute_run'
    WHERE r.settled_at IS NULL AND j.done_at IS NULL AND (
        (p_mode = 'sweep' AND (r.deadline_at <= stamp OR a.status <> 'active' OR k.revoked_at IS NOT NULL))
        OR (p_mode = 'claim' AND r.tool_id = 'in.gst_invoice.extract' AND a.status = 'active' AND k.revoked_at IS NULL
            AND r.deadline_at > stamp AND j.ready_at <= stamp AND coalesce(j.lease_until <= stamp,true)
            AND j.attempt_count < 2 AND NOT EXISTS (
                SELECT 1 FROM run_attempts w WHERE (w.run_id,w.epoch) = (r.id,j.epoch)
                  AND w.dispatch_intent_at IS NOT NULL))
    )
    ORDER BY r.deadline_at,r.id LIMIT CASE WHEN p_mode = 'claim' THEN 256 END
$$;

CREATE FUNCTION coordinator_upload_purge_candidates(p_generation uuid)
RETURNS TABLE (account_id uuid, upload_id uuid, object_version text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT candidate.account_id,candidate.upload_id,candidate.object_version FROM (
        SELECT u.account_id,u.id AS upload_id,u.object_version,coalesce(d.purge_at,u.expires_at) AS due_at
        FROM uploads u
        LEFT JOIN deletion_queue d ON d.upload_id = u.id
        WHERE u.purged_at IS NULL AND coalesce(d.purge_at,
            CASE WHEN u.bound_run_id IS NULL THEN u.expires_at END) <= statement_timestamp()
        UNION ALL
        SELECT d.account_id,d.upload_id,d.upload_object_version,d.purge_at
        FROM deletion_queue d WHERE d.deleted_at IS NULL AND d.upload_object_version IS NOT NULL
    ) AS candidate
    WHERE split_part(candidate.object_version, ':', 1) = p_generation::text
    ORDER BY candidate.due_at,candidate.upload_id LIMIT 256
$$;

CREATE FUNCTION coordinator_prepare_upload_purge(p_account uuid, p_upload uuid, p_object text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '100ms' AS $$
BEGIN
    -- The caller keeps the tenant context through commit for the deferred upload check.
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id', true), '')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;
    UPDATE uploads u SET purged_at = clock_timestamp(),object_version = NULL,content_hmac = NULL
        WHERE (u.account_id,u.id,u.object_version) = (p_account,p_upload,p_object) AND u.purged_at IS NULL AND (
            (u.bound_run_id IS NULL AND u.expires_at <= statement_timestamp()) OR
            EXISTS (SELECT 1 FROM deletion_queue d WHERE d.upload_id = u.id AND d.purge_at <= statement_timestamp()));
    IF FOUND THEN
        INSERT INTO deletion_queue (account_id,upload_id,kind,purge_at,upload_object_version)
        VALUES (p_account,p_upload,'upload',clock_timestamp(),p_object)
        ON CONFLICT (upload_id) WHERE upload_id IS NOT NULL DO UPDATE
            SET upload_object_version = excluded.upload_object_version;
        RETURN true;
    END IF;
    RETURN EXISTS (SELECT 1 FROM deletion_queue
        WHERE (account_id,upload_id,upload_object_version) = (p_account,p_upload,p_object) AND deleted_at IS NULL);
END;
$$;

CREATE FUNCTION coordinator_finish_upload_purge(p_account uuid, p_upload uuid, p_object text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '100ms' AS $$
    UPDATE deletion_queue SET deleted_at = clock_timestamp(),upload_object_version = NULL
    WHERE (account_id,upload_id,upload_object_version) = (p_account,p_upload,p_object) AND deleted_at IS NULL
        AND p_account = nullif(current_setting('agent_store.account_id', true), '')::uuid
$$;

CREATE FUNCTION coordinator_upload_object_exists(p_object text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM uploads WHERE object_version = p_object)
$$;

CREATE FUNCTION coordinator_purge_expired() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '100ms' AS $$
BEGIN
    DELETE FROM run_results WHERE run_id IN (
        SELECT run_id FROM run_results WHERE purge_at <= clock_timestamp()
        ORDER BY purge_at,run_id LIMIT 256 FOR UPDATE SKIP LOCKED
    );
    DELETE FROM rate_windows WHERE ctid IN (
        SELECT ctid FROM rate_windows WHERE expires_at <= clock_timestamp()
        ORDER BY expires_at LIMIT 256 FOR UPDATE SKIP LOCKED
    );
END;
$$;

REVOKE ALL ON FUNCTION api_key_locator(text), api_enabled_tool(text,int), api_reserve_run(uuid,uuid,bigint),
    coordinator_post_run(uuid,uuid,bigint,bigint), coordinator_candidates(text), coordinator_purge_expired(),
    coordinator_upload_purge_candidates(uuid),coordinator_prepare_upload_purge(uuid,uuid,text),
    coordinator_finish_upload_purge(uuid,uuid,text),
    coordinator_upload_object_exists(text) FROM PUBLIC;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_store_api') THEN
        CREATE ROLE agent_store_api NOLOGIN NOSUPERUSER NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_store_coordinator') THEN
        CREATE ROLE agent_store_coordinator NOLOGIN NOSUPERUSER NOBYPASSRLS;
    END IF;
END;
$$;
GRANT USAGE ON SCHEMA public TO agent_store_api,agent_store_coordinator;
GRANT SELECT ON accounts,api_keys,runs,tool_versions,run_results,deletion_queue,jobs,uploads,run_inputs,credit_moves,run_lots,lot_allocations
    TO agent_store_api,agent_store_coordinator;
GRANT SELECT ON balances,spend_days,rate_windows TO agent_store_api;
GRANT INSERT ON runs,jobs,uploads,rate_windows TO agent_store_api;
GRANT UPDATE (bound_run_id,object_ready) ON uploads TO agent_store_api;
GRANT UPDATE (attempts,upload_bytes) ON rate_windows TO agent_store_api;
-- PostgreSQL requires an UPDATE privilege for row locks.
GRANT UPDATE (id) ON accounts,api_keys,runs TO agent_store_api,agent_store_coordinator;
GRANT EXECUTE ON FUNCTION api_key_locator(text),api_enabled_tool(text,int),api_reserve_run(uuid,uuid,bigint) TO agent_store_api;
GRANT SELECT ON spend_days,credit_lots,run_attempts TO agent_store_coordinator;
GRANT UPDATE (account_id) ON spend_days,credit_lots TO agent_store_coordinator;
GRANT UPDATE (state,outcome,reason_codes,settled_at,billed_units,charged_paise,released_paise) ON runs TO agent_store_coordinator;
GRANT UPDATE (epoch,attempt_count,lease_until,done_at,terminal_error) ON jobs TO agent_store_coordinator;
GRANT INSERT ON run_results,run_attempts TO agent_store_coordinator;
GRANT UPDATE (ended_at,stage,verified_units,dispatch_intent_at,provider_operation_ref) ON run_attempts TO agent_store_coordinator;
GRANT EXECUTE ON FUNCTION coordinator_post_run(uuid,uuid,bigint,bigint),coordinator_candidates(text),
    coordinator_purge_expired(),coordinator_upload_purge_candidates(uuid),coordinator_prepare_upload_purge(uuid,uuid,text),
    coordinator_finish_upload_purge(uuid,uuid,text),coordinator_upload_object_exists(text) TO agent_store_coordinator;

COMMIT;
