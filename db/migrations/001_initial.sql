BEGIN;

CREATE DOMAIN public_paise AS bigint CHECK (VALUE BETWEEN 0 AND 9007199254740991);
CREATE DOMAIN digest_sha256 AS bytea CHECK (octet_length(VALUE) = 32);
CREATE DOMAIN reason_code AS text CHECK (VALUE ~ '^[a-z][a-z0-9_]{0,63}$');

CREATE FUNCTION valid_receipt_reason_codes(codes reason_code[]) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce(array_ndims(codes), 1) = 1
           AND cardinality(codes) <= 20 AND cardinality(codes) = count(DISTINCT code)
    FROM unnest(codes) AS items(code);
$$;

CREATE TABLE accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
    daily_cap_paise public_paise NOT NULL DEFAULT 5000 CHECK (daily_cap_paise <= 10000),
    legal_name text NOT NULL,
    billing_state text NOT NULL CHECK (billing_state ~ '^[0-9]{2}$'),
    billing_ciphertext bytea,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE members (
    account_id uuid REFERENCES accounts(id),
    oidc_subject text NOT NULL,
    role text NOT NULL CHECK (role IN ('owner', 'viewer')),
    PRIMARY KEY (account_id, oidc_subject)
);

CREATE TABLE api_keys (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id),
    public_prefix text NOT NULL UNIQUE,
    secret_hmac digest_sha256 NOT NULL,
    scopes text[] NOT NULL,
    allowed_tool_ids text[] NOT NULL,
    call_cap_paise public_paise NOT NULL DEFAULT 1250,
    daily_cap_paise public_paise NOT NULL DEFAULT 2000,
    expires_at timestamptz,
    paused boolean NOT NULL DEFAULT false,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (account_id, id)
);

CREATE TABLE tool_versions (
    tool_id text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    description text NOT NULL,
    unit text NOT NULL,
    unit_price_paise public_paise NOT NULL CHECK (unit_price_paise > 0),
    max_units integer NOT NULL CHECK (max_units BETWEEN 1 AND 5),
    billing_rule text NOT NULL,
    input_schema jsonb NOT NULL CHECK (jsonb_typeof(input_schema) = 'object'),
    output_schema jsonb NOT NULL CHECK (jsonb_typeof(output_schema) = 'object'),
    limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
    pipeline_version text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    admission_enabled boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tool_id, version),
    UNIQUE (tool_id, version, unit_price_paise, max_units)
);

CREATE FUNCTION immutable_tool_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'tool versions are immutable';
    END IF;
    IF (to_jsonb(NEW) - 'admission_enabled') IS DISTINCT FROM
       (to_jsonb(OLD) - 'admission_enabled') THEN
        RAISE EXCEPTION 'tool versions are immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER protect_tool_version BEFORE UPDATE OR DELETE ON tool_versions
FOR EACH ROW EXECUTE FUNCTION immutable_tool_version();

CREATE TABLE orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id),
    owner_subject text NOT NULL,
    request_key uuid NOT NULL,
    request_hmac digest_sha256 NOT NULL,
    pack_version text NOT NULL CHECK (pack_version = 'usage_100_v1'),
    net_paise public_paise NOT NULL CHECK (net_paise = 10000),
    tax_paise public_paise NOT NULL CHECK (tax_paise = 1800),
    gross_paise public_paise NOT NULL CHECK (gross_paise = net_paise + tax_paise),
    tax_snapshot jsonb NOT NULL,
    billing_snapshot_ciphertext bytea NOT NULL,
    currency text NOT NULL CHECK (currency = 'INR'),
    state text NOT NULL CHECK (state IN ('pending', 'created', 'funded', 'failed', 'quarantined')),
    provider text NOT NULL,
    merchant_id text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('test', 'live')),
    merchant_order_id text NOT NULL,
    provider_order_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (account_id, owner_subject) REFERENCES members(account_id, oidc_subject),
    UNIQUE (account_id, id),
    UNIQUE (account_id, id, provider, merchant_id, environment),
    UNIQUE (account_id, request_key),
    UNIQUE (provider, merchant_id, environment, merchant_order_id),
    UNIQUE (provider, merchant_id, environment, provider_order_id)
);

CREATE TABLE payments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    order_id uuid NOT NULL,
    provider text NOT NULL,
    merchant_id text NOT NULL,
    environment text NOT NULL,
    provider_payment_id text NOT NULL,
    amount_paise public_paise NOT NULL CHECK (amount_paise > 0),
    currency text NOT NULL,
    provider_status text NOT NULL,
    captured_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (account_id, order_id, provider, merchant_id, environment)
        REFERENCES orders(account_id, id, provider, merchant_id, environment),
    UNIQUE (account_id, id),
    UNIQUE (account_id, order_id, id),
    UNIQUE (account_id, id, provider, merchant_id, environment),
    UNIQUE (provider, merchant_id, environment, provider_payment_id)
);

CREATE TABLE webhook_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid REFERENCES accounts(id),
    provider text NOT NULL,
    merchant_id text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('test', 'live')),
    provider_event_id text NOT NULL,
    event_type text NOT NULL,
    provider_order_id text,
    provider_payment_id text,
    provider_refund_id text,
    payload_digest digest_sha256 NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    UNIQUE (provider, merchant_id, environment, provider_event_id)
);
CREATE INDEX webhook_order_lookup ON webhook_events (provider, merchant_id, environment, provider_order_id);
CREATE INDEX webhook_payment_lookup ON webhook_events (provider, merchant_id, environment, provider_payment_id);

CREATE TYPE run_outcome_v1 AS ENUM (
    'accepted', 'needs_review', 'unsupported', 'blocked', 'no_content', 'failed', 'cancelled', 'timed_out'
);

CREATE TABLE runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    key_id uuid NOT NULL,
    idempotency_key uuid NOT NULL,
    request_hmac digest_sha256 NOT NULL,
    tool_id text NOT NULL,
    version integer NOT NULL,
    price_paise public_paise NOT NULL,
    version_max_units integer NOT NULL,
    authorised_units integer NOT NULL CHECK (authorised_units BETWEEN 1 AND version_max_units),
    ceiling_paise public_paise NOT NULL,
    hold_paise public_paise NOT NULL CHECK (hold_paise > 0 AND hold_paise <= ceiling_paise),
    charged_paise public_paise NOT NULL DEFAULT 0,
    released_paise public_paise NOT NULL DEFAULT 0,
    billed_units integer NOT NULL DEFAULT 0,
    budget_date_ist date NOT NULL,
    state text NOT NULL DEFAULT 'queued',
    outcome run_outcome_v1,
    reason_codes reason_code[] NOT NULL DEFAULT '{}'
        CONSTRAINT runs_reason_codes_valid CHECK (valid_receipt_reason_codes(reason_codes)),
    created_at timestamptz NOT NULL DEFAULT now(),
    deadline_at timestamptz NOT NULL CHECK (deadline_at > created_at),
    settled_at timestamptz CHECK (settled_at >= created_at),
    FOREIGN KEY (account_id, key_id) REFERENCES api_keys(account_id, id),
    FOREIGN KEY (tool_id, version, price_paise, version_max_units)
        REFERENCES tool_versions(tool_id, version, unit_price_paise, max_units),
    UNIQUE (account_id, id),
    UNIQUE (account_id, key_id, id),
    UNIQUE (account_id, key_id, idempotency_key),
    CHECK (budget_date_ist = (created_at AT TIME ZONE 'Asia/Kolkata')::date),
    CHECK (hold_paise = price_paise * authorised_units),
    CHECK (
        (state IN ('queued', 'running') AND outcome IS NULL AND settled_at IS NULL
         AND charged_paise = 0 AND released_paise = 0 AND billed_units = 0)
        OR
        (state IN ('succeeded', 'failed', 'expired') AND outcome IS NOT NULL AND settled_at IS NOT NULL
         AND charged_paise + released_paise = hold_paise
         AND (
             (state = 'succeeded' AND outcome = 'accepted' AND settled_at < deadline_at
              AND billed_units BETWEEN 1 AND authorised_units AND charged_paise = price_paise * billed_units)
             OR (state = 'failed' AND outcome NOT IN ('accepted', 'timed_out') AND billed_units = 0 AND charged_paise = 0)
             OR (state = 'expired' AND outcome = 'timed_out' AND billed_units = 0 AND charged_paise = 0)
         ))
    )
);
CREATE INDEX runs_open_deadlines ON runs (deadline_at, id) WHERE settled_at IS NULL;
CREATE INDEX runs_account_receipts ON runs (account_id, created_at DESC, id DESC);
CREATE INDEX runs_key_receipts ON runs (account_id, key_id, created_at DESC, id DESC);

CREATE TABLE uploads (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    key_id uuid NOT NULL,
    object_version text,
    byte_length integer NOT NULL CHECK (byte_length BETWEEN 1 AND 5242880),
    media_hint text NOT NULL CHECK (media_hint IN ('application/pdf', 'image/png', 'image/jpeg')),
    content_hmac digest_sha256,
    sealed_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    bound_run_id uuid UNIQUE,
    purged_at timestamptz,
    FOREIGN KEY (account_id, key_id) REFERENCES api_keys(account_id, id),
    FOREIGN KEY (account_id, key_id, bound_run_id) REFERENCES runs(account_id, key_id, id),
    UNIQUE (account_id, id),
    CHECK (expires_at > sealed_at AND expires_at <= sealed_at + interval '15 minutes'),
    CHECK ((purged_at IS NULL AND object_version IS NOT NULL AND content_hmac IS NOT NULL)
        OR (purged_at IS NOT NULL AND object_version IS NULL AND content_hmac IS NULL))
);
CREATE INDEX uploads_orphan_expiry ON uploads (expires_at) WHERE bound_run_id IS NULL AND purged_at IS NULL;

CREATE FUNCTION protect_sealed_upload() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF EXISTS (SELECT 1 FROM runs WHERE id = OLD.bound_run_id AND settled_at IS NULL) THEN
            RAISE EXCEPTION 'cannot delete the bound upload of an open run' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF OLD.purged_at IS NOT NULL OR
           (NEW.id, NEW.account_id, NEW.key_id, NEW.byte_length, NEW.media_hint, NEW.sealed_at, NEW.expires_at)
           IS DISTINCT FROM
           (OLD.id, OLD.account_id, OLD.key_id, OLD.byte_length, OLD.media_hint, OLD.sealed_at, OLD.expires_at)
           OR (OLD.bound_run_id IS NOT NULL AND OLD.bound_run_id IS DISTINCT FROM NEW.bound_run_id)
           OR (NEW.purged_at IS NULL AND (NEW.object_version, NEW.content_hmac)
               IS DISTINCT FROM (OLD.object_version, OLD.content_hmac)) THEN
            RAISE EXCEPTION 'sealed upload identity, content and binding are immutable';
        END IF;
        IF OLD.bound_run_id IS NOT NULL THEN
            RETURN NEW;
        END IF;
    END IF;
    IF NEW.bound_run_id IS NOT NULL AND
       (NEW.purged_at IS NOT NULL OR NEW.expires_at <= clock_timestamp() OR NOT EXISTS (
           SELECT 1 FROM runs WHERE account_id = NEW.account_id AND key_id = NEW.key_id
             AND id = NEW.bound_run_id AND tool_id = 'in.gst_invoice.extract' AND settled_at IS NULL
       )) THEN
        RAISE EXCEPTION 'upload binding requires a live invoice run and unexpired sealed bytes';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER protect_upload BEFORE INSERT OR UPDATE OR DELETE ON uploads
FOR EACH ROW EXECUTE FUNCTION protect_sealed_upload();

CREATE TABLE run_inputs (
    run_id uuid PRIMARY KEY,
    account_id uuid NOT NULL,
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 16448),
    purge_at timestamptz NOT NULL,
    FOREIGN KEY (account_id, run_id) REFERENCES runs(account_id, id)
);
CREATE INDEX run_inputs_purge ON run_inputs (purge_at);

CREATE FUNCTION protect_run_input() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (NEW.run_id, NEW.account_id, NEW.ciphertext) IS DISTINCT FROM
           (OLD.run_id, OLD.account_id, OLD.ciphertext) THEN
            RAISE EXCEPTION 'bound working input is immutable' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'DELETE' THEN
        IF EXISTS (SELECT 1 FROM runs WHERE (account_id, id) = (OLD.account_id, OLD.run_id)
                   AND settled_at IS NULL) THEN
            RAISE EXCEPTION 'open run requires a bound working input' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;

    IF EXISTS (SELECT 1 FROM runs WHERE (account_id, id) = (NEW.account_id, NEW.run_id)
               AND settled_at IS NOT NULL) THEN
        RAISE EXCEPTION 'terminal run cannot bind a working input' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER preserve_bound_run_input BEFORE INSERT OR UPDATE OR DELETE ON run_inputs
FOR EACH ROW EXECUTE FUNCTION protect_run_input();

CREATE TABLE run_results (
    run_id uuid PRIMARY KEY,
    account_id uuid NOT NULL,
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 262208),
    schema_version integer NOT NULL CHECK (schema_version > 0),
    purge_at timestamptz NOT NULL,
    FOREIGN KEY (account_id, run_id) REFERENCES runs(account_id, id)
);
CREATE INDEX run_results_purge ON run_results (purge_at);

CREATE TABLE balances (
    account_id uuid PRIMARY KEY REFERENCES accounts(id),
    available_paise public_paise NOT NULL DEFAULT 0,
    reserved_paise public_paise NOT NULL DEFAULT 0,
    refund_pending_paise public_paise NOT NULL DEFAULT 0
);

CREATE TABLE credit_lots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    order_id uuid NOT NULL UNIQUE,
    payment_id uuid NOT NULL UNIQUE,
    issued_paise public_paise NOT NULL CHECK (issued_paise > 0),
    available_paise public_paise NOT NULL DEFAULT 0,
    reserved_paise public_paise NOT NULL DEFAULT 0,
    consumed_paise public_paise NOT NULL DEFAULT 0,
    refund_pending_paise public_paise NOT NULL DEFAULT 0,
    refunded_paise public_paise NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (account_id, order_id, payment_id) REFERENCES payments(account_id, order_id, id),
    UNIQUE (account_id, id),
    UNIQUE (account_id, id, payment_id),
    CHECK (available_paise + reserved_paise + consumed_paise + refund_pending_paise + refunded_paise <= issued_paise)
);
CREATE INDEX credit_lots_fifo ON credit_lots (account_id, created_at, id) WHERE available_paise > 0;

CREATE TABLE run_lots (
    account_id uuid NOT NULL,
    run_id uuid NOT NULL,
    lot_id uuid NOT NULL,
    held_paise public_paise NOT NULL CHECK (held_paise > 0),
    captured_paise public_paise NOT NULL DEFAULT 0,
    released_paise public_paise NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, lot_id),
    FOREIGN KEY (account_id, run_id) REFERENCES runs(account_id, id),
    FOREIGN KEY (account_id, lot_id) REFERENCES credit_lots(account_id, id),
    CHECK (captured_paise + released_paise <= held_paise)
);
CREATE INDEX run_lots_outstanding ON run_lots (account_id, lot_id)
    WHERE captured_paise + released_paise < held_paise;

CREATE TABLE spend_days (
    account_id uuid NOT NULL REFERENCES accounts(id),
    scope_type text NOT NULL,
    scope_id uuid NOT NULL,
    key_id uuid,
    ist_date date NOT NULL,
    reserved_paise public_paise NOT NULL DEFAULT 0,
    captured_paise public_paise NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, scope_type, scope_id, ist_date),
    FOREIGN KEY (account_id, key_id) REFERENCES api_keys(account_id, id),
    CHECK ((scope_type = 'account' AND scope_id = account_id AND key_id IS NULL)
        OR (scope_type = 'key' AND key_id IS NOT NULL AND scope_id = key_id))
);

CREATE TABLE rate_windows (
    account_id uuid NOT NULL REFERENCES accounts(id),
    scope_type text NOT NULL,
    scope_id uuid NOT NULL,
    key_id uuid,
    kind text NOT NULL CHECK (kind IN ('admission', 'poll', 'upload')),
    window_start timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at > window_start),
    attempts bigint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    upload_bytes bigint NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
    PRIMARY KEY (account_id, scope_type, scope_id, kind, window_start),
    FOREIGN KEY (account_id, key_id) REFERENCES api_keys(account_id, id),
    CHECK ((scope_type = 'account' AND scope_id = account_id AND key_id IS NULL)
        OR (scope_type = 'key' AND key_id IS NOT NULL AND scope_id = key_id))
);
CREATE INDEX rate_windows_expiry ON rate_windows (expires_at);

CREATE TABLE refunds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    lot_id uuid NOT NULL,
    payment_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    provider text NOT NULL,
    merchant_id text NOT NULL,
    environment text NOT NULL,
    provider_refund_id text,
    net_paise public_paise NOT NULL CHECK (net_paise > 0),
    tax_paise public_paise NOT NULL,
    gross_paise public_paise NOT NULL CHECK (gross_paise = net_paise + tax_paise),
    reason reason_code NOT NULL,
    state text NOT NULL CHECK (state IN ('requested', 'pending', 'succeeded', 'failed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    FOREIGN KEY (account_id, lot_id, payment_id) REFERENCES credit_lots(account_id, id, payment_id),
    FOREIGN KEY (account_id, payment_id, provider, merchant_id, environment)
        REFERENCES payments(account_id, id, provider, merchant_id, environment),
    UNIQUE (account_id, id),
    UNIQUE (account_id, payment_id, id),
    UNIQUE (account_id, operation_id),
    UNIQUE (provider, merchant_id, environment, provider_refund_id)
);
CREATE INDEX refunds_by_payment ON refunds (account_id, payment_id);

CREATE FUNCTION protect_refund_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.account_id, NEW.id, NEW.payment_id, NEW.lot_id, NEW.operation_id, NEW.provider,
        NEW.merchant_id, NEW.environment, NEW.net_paise, NEW.reason, NEW.created_at) IS DISTINCT FROM
       (OLD.account_id, OLD.id, OLD.payment_id, OLD.lot_id, OLD.operation_id, OLD.provider,
        OLD.merchant_id, OLD.environment, OLD.net_paise, OLD.reason, OLD.created_at)
       OR ((NEW.tax_paise, NEW.gross_paise) IS DISTINCT FROM (OLD.tax_paise, OLD.gross_paise)
           AND EXISTS (SELECT 1 FROM credit_moves WHERE account_id = OLD.account_id
                       AND event_type = 'refund_reserve' AND source_id = OLD.id)) THEN
        RAISE EXCEPTION 'refund identity and amount snapshot are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER refund_snapshot_immutable BEFORE UPDATE ON refunds
FOR EACH ROW EXECUTE FUNCTION protect_refund_snapshot();

CREATE TABLE disputes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id),
    run_id uuid,
    payment_id uuid,
    amount_paise public_paise NOT NULL CHECK (amount_paise > 0),
    shortfall_paise public_paise NOT NULL DEFAULT 0 CHECK (shortfall_paise <= amount_paise),
    case_owner text,
    reason reason_code NOT NULL,
    resolution reason_code,
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    FOREIGN KEY (account_id, run_id) REFERENCES runs(account_id, id),
    FOREIGN KEY (account_id, payment_id) REFERENCES payments(account_id, id),
    CHECK (num_nonnulls(run_id, payment_id) = 1),
    UNIQUE (account_id, id)
);

CREATE TABLE jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid REFERENCES accounts(id),
    kind text NOT NULL,
    run_id uuid,
    webhook_event_id uuid REFERENCES webhook_events(id),
    refund_id uuid,
    dedupe_key text NOT NULL UNIQUE,
    ready_at timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0 AND attempt_count <= epoch),
    done_at timestamptz,
    terminal_error reason_code,
    FOREIGN KEY (account_id, run_id) REFERENCES runs(account_id, id),
    FOREIGN KEY (account_id, refund_id) REFERENCES refunds(account_id, id),
    UNIQUE (kind, run_id),
    UNIQUE (webhook_event_id),
    UNIQUE (refund_id),
    UNIQUE (account_id, run_id, id),
    CHECK (done_at IS NULL OR lease_until IS NULL),
    CHECK (
        (kind = 'execute_run' AND account_id IS NOT NULL AND run_id IS NOT NULL
         AND webhook_event_id IS NULL AND refund_id IS NULL AND attempt_count <= 2)
        OR (kind = 'process_webhook' AND account_id IS NULL AND run_id IS NULL
            AND webhook_event_id IS NOT NULL AND refund_id IS NULL)
        OR (kind = 'process_refund' AND account_id IS NOT NULL AND run_id IS NULL
            AND webhook_event_id IS NULL AND refund_id IS NOT NULL)
    )
);
CREATE INDEX jobs_claimable ON jobs (kind, ready_at, id) INCLUDE (lease_until) WHERE done_at IS NULL;

CREATE TABLE run_attempts (
    account_id uuid NOT NULL,
    run_id uuid NOT NULL,
    job_id uuid NOT NULL,
    epoch bigint NOT NULL CHECK (epoch > 0),
    attempt_number integer NOT NULL CHECK (attempt_number BETWEEN 1 AND 2),
    started_at timestamptz NOT NULL DEFAULT now(),
    ended_at timestamptz CHECK (ended_at >= started_at),
    stage reason_code NOT NULL,
    dispatch_intent_at timestamptz CHECK (dispatch_intent_at >= started_at),
    provider_operation_ref text CHECK (length(provider_operation_ref) <= 256),
    verified_units integer NOT NULL DEFAULT 0 CHECK (verified_units BETWEEN 0 AND 5),
    input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    provider_cost_paise bigint NOT NULL DEFAULT 0 CHECK (provider_cost_paise >= 0),
    PRIMARY KEY (run_id, epoch),
    UNIQUE (run_id, attempt_number),
    FOREIGN KEY (account_id, run_id, job_id) REFERENCES jobs(account_id, run_id, id),
    CHECK (provider_operation_ref IS NULL OR dispatch_intent_at IS NOT NULL)
);

CREATE TYPE credit_bucket AS ENUM ('issued', 'available', 'reserved', 'consumed', 'refund_pending', 'refunded');

CREATE TABLE credit_moves (
    move_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id),
    event_type text NOT NULL,
    source_id uuid NOT NULL,
    run_id uuid,
    payment_id uuid,
    refund_id uuid,
    dispute_id uuid,
    original_move_id uuid,
    from_bucket credit_bucket NOT NULL,
    to_bucket credit_bucket NOT NULL,
    amount_paise public_paise NOT NULL CHECK (amount_paise > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (account_id, move_id),
    UNIQUE (account_id, event_type, source_id),
    FOREIGN KEY (account_id, run_id) REFERENCES runs(account_id, id),
    FOREIGN KEY (account_id, payment_id) REFERENCES payments(account_id, id),
    FOREIGN KEY (account_id, refund_id) REFERENCES refunds(account_id, id),
    FOREIGN KEY (account_id, dispute_id) REFERENCES disputes(account_id, id),
    FOREIGN KEY (account_id, original_move_id) REFERENCES credit_moves(account_id, move_id),
    CHECK (num_nonnulls(run_id, payment_id, refund_id, dispute_id) = 1),
    CHECK (source_id = coalesce(run_id, payment_id, refund_id, dispute_id)),
    CHECK ((event_type IN ('refund_release', 'dispute_credit', 'source_reversal')) = (original_move_id IS NOT NULL)),
    CHECK (
        (event_type = 'fund' AND payment_id IS NOT NULL AND from_bucket = 'issued' AND to_bucket = 'available')
        OR (event_type = 'run_reserve' AND run_id IS NOT NULL AND from_bucket = 'available' AND to_bucket = 'reserved')
        OR (event_type = 'run_capture' AND run_id IS NOT NULL AND from_bucket = 'reserved' AND to_bucket = 'consumed')
        OR (event_type = 'run_release' AND run_id IS NOT NULL AND from_bucket = 'reserved' AND to_bucket = 'available')
        OR (event_type = 'refund_reserve' AND refund_id IS NOT NULL AND from_bucket = 'available' AND to_bucket = 'refund_pending')
        OR (event_type = 'refund_settle' AND refund_id IS NOT NULL AND from_bucket = 'refund_pending' AND to_bucket = 'refunded')
        OR (event_type = 'refund_release' AND refund_id IS NOT NULL AND from_bucket = 'refund_pending' AND to_bucket = 'available')
        OR (event_type = 'dispute_credit' AND dispute_id IS NOT NULL AND from_bucket = 'consumed' AND to_bucket = 'available')
        OR (event_type = 'source_reversal' AND dispute_id IS NOT NULL AND from_bucket = 'available' AND to_bucket = 'refunded')
    )
);
CREATE INDEX credit_moves_original ON credit_moves (account_id, original_move_id) WHERE original_move_id IS NOT NULL;

CREATE TABLE lot_allocations (
    account_id uuid NOT NULL,
    move_id uuid NOT NULL,
    lot_id uuid NOT NULL,
    amount_paise public_paise NOT NULL CHECK (amount_paise > 0),
    PRIMARY KEY (move_id, lot_id),
    FOREIGN KEY (account_id, move_id) REFERENCES credit_moves(account_id, move_id),
    FOREIGN KEY (account_id, lot_id) REFERENCES credit_lots(account_id, id)
);
CREATE INDEX lot_allocation_history ON lot_allocations (account_id, lot_id, move_id);

CREATE TABLE deletion_queue (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id),
    run_id uuid,
    upload_id uuid,
    kind text NOT NULL CHECK (kind IN ('upload', 'run_input', 'intermediates', 'result')),
    purge_at timestamptz NOT NULL,
    deleted_at timestamptz,
    FOREIGN KEY (account_id, run_id) REFERENCES runs(account_id, id),
    FOREIGN KEY (account_id, upload_id) REFERENCES uploads(account_id, id),
    CHECK ((kind = 'upload' AND upload_id IS NOT NULL AND run_id IS NULL)
        OR (kind <> 'upload' AND run_id IS NOT NULL AND upload_id IS NULL))
);
CREATE UNIQUE INDEX deletion_run_tombstone ON deletion_queue (run_id, kind) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX deletion_upload_tombstone ON deletion_queue (upload_id) WHERE upload_id IS NOT NULL;
CREATE INDEX deletion_due ON deletion_queue (purge_at, id) WHERE deleted_at IS NULL;

CREATE FUNCTION protect_accepted_result() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'accepted result is immutable' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER preserve_accepted_result BEFORE UPDATE ON run_results
FOR EACH ROW EXECUTE FUNCTION protect_accepted_result();

CREATE FUNCTION record_result_deletion() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    deletion_time timestamptz := clock_timestamp();
BEGIN
    INSERT INTO deletion_queue (account_id, run_id, kind, purge_at, deleted_at)
    VALUES (OLD.account_id, OLD.run_id, 'result', least(OLD.purge_at, deletion_time), deletion_time)
    ON CONFLICT (run_id, kind) WHERE run_id IS NOT NULL DO UPDATE
        SET purge_at = least(deletion_queue.purge_at, excluded.purge_at),
            deleted_at = excluded.deleted_at
        WHERE deletion_queue.deleted_at IS NULL;
    RETURN NULL;
END;
$$;

CREATE TRIGGER tombstone_deleted_result AFTER DELETE ON run_results
FOR EACH ROW EXECUTE FUNCTION record_result_deletion();

CREATE FUNCTION protect_result_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'result deletion tombstone is immutable' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER preserve_result_deletion BEFORE UPDATE OR DELETE ON deletion_queue
FOR EACH ROW WHEN (OLD.kind = 'result' AND OLD.deleted_at IS NOT NULL)
EXECUTE FUNCTION protect_result_deletion();

CREATE TABLE billing_docs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts(id),
    document_type reason_code NOT NULL,
    fiscal_sequence text NOT NULL UNIQUE,
    source_move_id uuid NOT NULL,
    original_document_id uuid,
    taxable_paise bigint NOT NULL,
    cgst_paise bigint NOT NULL,
    sgst_paise bigint NOT NULL,
    igst_paise bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    exported_at timestamptz,
    FOREIGN KEY (account_id, source_move_id) REFERENCES credit_moves(account_id, move_id),
    FOREIGN KEY (account_id, original_document_id) REFERENCES billing_docs(account_id, id),
    UNIQUE (account_id, id)
);

CREATE TABLE settlement_lines (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    provider text NOT NULL,
    merchant_id text NOT NULL,
    environment text NOT NULL,
    provider_line_id text NOT NULL,
    batch_id text NOT NULL,
    payment_id uuid NOT NULL,
    refund_id uuid,
    gross_paise bigint NOT NULL,
    fee_paise bigint NOT NULL,
    tax_paise bigint NOT NULL,
    net_paise bigint NOT NULL,
    bank_reference text,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (account_id, payment_id, provider, merchant_id, environment)
        REFERENCES payments(account_id, id, provider, merchant_id, environment),
    FOREIGN KEY (account_id, payment_id, refund_id) REFERENCES refunds(account_id, payment_id, id),
    UNIQUE (provider, merchant_id, environment, provider_line_id)
);

CREATE TABLE audit_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid REFERENCES accounts(id),
    actor text NOT NULL,
    action reason_code NOT NULL,
    target_id uuid,
    reason reason_code NOT NULL,
    trace_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION reject_journal_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'credit journal is append-only';
END;
$$;

CREATE TRIGGER credit_moves_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON credit_moves
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER lot_allocations_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON lot_allocations
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();

CREATE FUNCTION validate_move_allocations() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF (SELECT amount_paise FROM credit_moves WHERE move_id = NEW.move_id) IS DISTINCT FROM
       (SELECT sum(amount_paise) FROM lot_allocations WHERE move_id = NEW.move_id) THEN
        RAISE EXCEPTION 'lot allocations must sum to the credit move' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER credit_move_balanced AFTER INSERT ON credit_moves
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_move_allocations();
CREATE CONSTRAINT TRIGGER lot_allocation_balanced AFTER INSERT ON lot_allocations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_move_allocations();

CREATE FUNCTION require_lot_funding() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM credit_moves AS m JOIN lot_allocations AS a USING (account_id, move_id)
        WHERE m.account_id = NEW.account_id AND m.event_type = 'fund' AND m.payment_id = NEW.payment_id
          AND a.lot_id = NEW.id AND a.amount_paise = NEW.issued_paise AND m.amount_paise = NEW.issued_paise
    ) THEN
        RAISE EXCEPTION 'purchase lot requires its funding move' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER purchase_lot_funded AFTER INSERT ON credit_lots
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_lot_funding();

CREATE FUNCTION protect_run_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'run receipts and idempotency identities are durable';
    END IF;
    IF OLD.settled_at IS NOT NULL OR
       (to_jsonb(NEW) - ARRAY['state', 'outcome', 'reason_codes', 'billed_units', 'charged_paise', 'released_paise', 'settled_at'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['state', 'outcome', 'reason_codes', 'billed_units', 'charged_paise', 'released_paise', 'settled_at']) THEN
        RAISE EXCEPTION 'run identity, authorisation and terminal receipt are immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER runs_keep_tombstone BEFORE UPDATE OR DELETE ON runs
FOR EACH ROW EXECUTE FUNCTION protect_run_tombstone();

CREATE FUNCTION validate_run_money() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    receipt runs%ROWTYPE;
    held numeric;
    captured numeric;
    released numeric;
    run_identifier uuid;
BEGIN
    IF TG_TABLE_NAME = 'runs' THEN
        run_identifier := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
        run_identifier := OLD.run_id;
    ELSE
        run_identifier := NEW.run_id;
    END IF;
    IF run_identifier IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT * INTO STRICT receipt FROM runs WHERE id = run_identifier;
    SELECT coalesce(sum(held_paise), 0), coalesce(sum(captured_paise), 0), coalesce(sum(released_paise), 0)
        INTO held, captured, released FROM run_lots WHERE run_id = receipt.id;
    IF (held, captured, released) IS DISTINCT FROM (receipt.hold_paise, receipt.charged_paise, receipt.released_paise)
       OR EXISTS (
           SELECT 1
           FROM (SELECT * FROM run_lots WHERE run_id = receipt.id) AS l
           FULL JOIN (
               SELECT a.lot_id,
                      sum(a.amount_paise) FILTER (WHERE m.event_type = 'run_reserve') AS held,
                      sum(a.amount_paise) FILTER (WHERE m.event_type = 'run_capture') AS captured,
                      sum(a.amount_paise) FILTER (WHERE m.event_type = 'run_release') AS released
               FROM credit_moves AS m JOIN lot_allocations AS a USING (move_id, account_id)
               WHERE m.account_id = receipt.account_id AND m.run_id = receipt.id
               GROUP BY a.lot_id
           ) AS j ON l.lot_id = j.lot_id
           WHERE (l.held_paise, l.captured_paise, l.released_paise) IS DISTINCT FROM
                 (j.held, coalesce(j.captured, 0), coalesce(j.released, 0))
       ) THEN
        RAISE EXCEPTION 'run receipt, held lots and journal disagree' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER run_receipt_balanced AFTER INSERT OR UPDATE ON runs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_run_money();
CREATE CONSTRAINT TRIGGER run_lots_balanced AFTER INSERT OR UPDATE OR DELETE ON run_lots
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_run_money();
CREATE CONSTRAINT TRIGGER run_moves_balanced AFTER INSERT ON credit_moves
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_run_money();

CREATE FUNCTION validate_run_execution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    receipt runs%ROWTYPE;
    run_identifier uuid;
    input_purge_at timestamptz;
BEGIN
    IF TG_TABLE_NAME = 'runs' THEN
        run_identifier := NEW.id;
    ELSIF TG_TABLE_NAME = 'uploads' THEN
        run_identifier := CASE WHEN TG_OP = 'DELETE' THEN OLD.bound_run_id ELSE NEW.bound_run_id END;
    ELSE
        IF TG_OP = 'UPDATE' AND OLD.run_id IS DISTINCT FROM NEW.run_id THEN
            RAISE EXCEPTION 'run input and job bindings are immutable' USING ERRCODE = '23514';
        END IF;
        run_identifier := CASE WHEN TG_OP = 'DELETE' THEN OLD.run_id ELSE NEW.run_id END;
    END IF;
    IF run_identifier IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT * INTO STRICT receipt FROM runs WHERE id = run_identifier;
    SELECT purge_at INTO input_purge_at FROM run_inputs WHERE run_id = receipt.id AND account_id = receipt.account_id;
    IF input_purge_at IS NOT NULL AND (receipt.tool_id <> 'in.web.clean_read'
       OR input_purge_at > coalesce(receipt.settled_at, receipt.created_at) + interval '15 minutes') THEN
        RAISE EXCEPTION 'working input must belong to a web run and have a bounded purge deadline' USING ERRCODE = '23514';
    END IF;

    IF receipt.settled_at IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM jobs WHERE account_id = receipt.account_id AND run_id = receipt.id
                       AND kind = 'execute_run' AND done_at IS NULL) THEN
            RAISE EXCEPTION 'open run requires an unfinished execution job' USING ERRCODE = '23514';
        END IF;
        IF NOT (CASE receipt.tool_id
            WHEN 'in.gst_invoice.extract' THEN EXISTS (SELECT 1 FROM uploads WHERE account_id = receipt.account_id
                AND key_id = receipt.key_id AND bound_run_id = receipt.id AND purged_at IS NULL)
            WHEN 'in.web.clean_read' THEN coalesce(input_purge_at >= receipt.deadline_at, false)
            ELSE false
        END) THEN
            RAISE EXCEPTION 'open run requires a bound working input' USING ERRCODE = '23514';
        END IF;
    ELSIF EXISTS (SELECT 1 FROM jobs WHERE account_id = receipt.account_id AND run_id = receipt.id AND done_at IS NULL) THEN
        RAISE EXCEPTION 'terminal run cannot have an unfinished execution job' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER run_has_execution AFTER INSERT OR UPDATE ON runs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_run_execution();
CREATE CONSTRAINT TRIGGER upload_preserves_execution AFTER INSERT OR UPDATE OR DELETE ON uploads
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_run_execution();
CREATE CONSTRAINT TRIGGER input_preserves_execution AFTER INSERT OR UPDATE OR DELETE ON run_inputs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_run_execution();
CREATE CONSTRAINT TRIGGER job_preserves_execution AFTER INSERT OR UPDATE OF run_id, done_at OR DELETE ON jobs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_run_execution();

CREATE FUNCTION schedule_terminal_input_purge() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    purge_deadline timestamptz := NEW.settled_at + interval '15 minutes';
BEGIN
    UPDATE run_inputs SET purge_at = purge_deadline
        WHERE account_id = NEW.account_id AND run_id = NEW.id AND purge_at > purge_deadline;

    INSERT INTO deletion_queue (account_id, run_id, kind, purge_at)
    VALUES (NEW.account_id, NEW.id, 'intermediates', purge_deadline)
    ON CONFLICT (run_id, kind) WHERE run_id IS NOT NULL DO UPDATE
        SET purge_at = least(deletion_queue.purge_at, excluded.purge_at);

    INSERT INTO deletion_queue (account_id, upload_id, kind, purge_at)
    SELECT account_id, id, 'upload', purge_deadline FROM uploads
        WHERE account_id = NEW.account_id AND bound_run_id = NEW.id AND purged_at IS NULL
    ON CONFLICT (upload_id) WHERE upload_id IS NOT NULL DO UPDATE
        SET purge_at = least(deletion_queue.purge_at, excluded.purge_at);
    RETURN NULL;
END;
$$;

CREATE TRIGGER schedule_input_purge AFTER UPDATE OF settled_at ON runs
FOR EACH ROW WHEN (OLD.settled_at IS NULL AND NEW.settled_at IS NOT NULL)
EXECUTE FUNCTION schedule_terminal_input_purge();

CREATE FUNCTION validate_result_lifetime() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    receipt runs%ROWTYPE;
    result_purge_at timestamptz;
BEGIN
    IF TG_TABLE_NAME = 'runs' THEN
        SELECT * INTO STRICT receipt FROM runs WHERE id = NEW.id;
    ELSE
        SELECT * INTO STRICT receipt FROM runs WHERE account_id = NEW.account_id AND id = NEW.run_id;
    END IF;
    SELECT purge_at INTO result_purge_at FROM run_results
        WHERE account_id = receipt.account_id AND run_id = receipt.id;
    IF receipt.state = 'succeeded' THEN
        IF result_purge_at IS NULL OR result_purge_at <= receipt.settled_at
           OR result_purge_at > receipt.settled_at + interval '24 hours'
           OR EXISTS (SELECT 1 FROM deletion_queue WHERE account_id = receipt.account_id
                       AND run_id = receipt.id AND kind = 'result' AND deleted_at IS NOT NULL) THEN
            RAISE EXCEPTION 'success requires a bounded accepted result' USING ERRCODE = '23514';
        END IF;
    ELSIF result_purge_at IS NOT NULL THEN
        RAISE EXCEPTION 'only a succeeded run can store a result' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER run_has_accepted_result AFTER INSERT OR UPDATE ON runs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_result_lifetime();
CREATE CONSTRAINT TRIGGER result_has_succeeded_run AFTER INSERT OR UPDATE ON run_results
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_result_lifetime();

CREATE FUNCTION initialise_balance() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    INSERT INTO balances (account_id) VALUES (NEW.id);
    RETURN NEW;
END;
$$;

CREATE TRIGGER accounts_start_at_zero AFTER INSERT ON accounts
FOR EACH ROW EXECUTE FUNCTION initialise_balance();

-- Internal posting primitive for trusted transaction entry points. The caller
-- verifies PA data and performs admission or lease validation before posting.
-- Reserve, capture and release must commit with their run and job changes.
CREATE FUNCTION post_credit_move(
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
            SELECT coalesce(sum(r.net_paise), 0), coalesce(sum(r.tax_paise), 0)
                INTO prior_refund_net, prior_refund_tax
                FROM refunds AS r JOIN credit_moves AS m ON (m.account_id, m.refund_id) = (r.account_id, r.id)
                WHERE r.account_id = p_account AND r.payment_id = refund.payment_id AND m.event_type = 'refund_settle';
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
CREATE FUNCTION fund_purchase(p_account uuid, p_payment uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    purchase_net bigint;
BEGIN
    SELECT o.net_paise INTO STRICT purchase_net
        FROM payments AS p JOIN orders AS o ON (p.account_id, p.order_id) = (o.account_id, o.id)
        WHERE p.account_id = p_account AND p.id = p_payment;
    RETURN post_credit_move(p_account, 'fund', p_payment, purchase_net);
END;
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON FUNCTION post_credit_move(uuid, text, uuid, bigint, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION fund_purchase(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION protect_sealed_upload() FROM PUBLIC;
REVOKE ALL ON FUNCTION validate_move_allocations() FROM PUBLIC;
REVOKE ALL ON FUNCTION require_lot_funding() FROM PUBLIC;
REVOKE ALL ON FUNCTION initialise_balance() FROM PUBLIC;
REVOKE ALL ON FUNCTION schedule_terminal_input_purge() FROM PUBLIC;
REVOKE ALL ON FUNCTION record_result_deletion() FROM PUBLIC;

-- The migration owner can provision narrowly privileged roles. Tenant-facing
-- queries use a transaction-local account setting and explicit predicates.
DO $$
DECLARE
    relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY[
        'members', 'api_keys', 'orders', 'payments', 'webhook_events', 'runs', 'uploads',
        'run_inputs', 'run_results', 'balances', 'credit_lots', 'run_lots', 'spend_days',
        'rate_windows', 'refunds', 'disputes', 'jobs', 'run_attempts', 'credit_moves',
        'lot_allocations', 'deletion_queue', 'billing_docs', 'settlement_lines', 'audit_events'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
        EXECUTE format(
            'CREATE POLICY tenant_isolation ON %I USING (account_id = nullif(current_setting(''agent_store.account_id'', true), '''')::uuid)',
            relation
        );
    END LOOP;
END;
$$;
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts
    USING (id = nullif(current_setting('agent_store.account_id', true), '')::uuid);

COMMIT;
