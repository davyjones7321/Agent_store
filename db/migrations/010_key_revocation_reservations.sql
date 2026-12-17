BEGIN;

CREATE FUNCTION freeze_key_revocation_reservation_mismatch(p_account uuid, p_key uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF p_account IS DISTINCT FROM nullif(current_setting('agent_store.account_id',true),'')::uuid THEN
        RAISE EXCEPTION 'missing scoped account';
    END IF;

    PERFORM id FROM accounts WHERE id = p_account FOR NO KEY UPDATE;
    UPDATE accounts SET status = 'frozen'
    WHERE id = p_account AND status = 'active'
      AND EXISTS (
          SELECT 1 FROM api_keys WHERE (account_id,id) = (p_account,p_key) AND revoked_at IS NOT NULL
      )
      AND NOT EXISTS (
          SELECT 1 FROM balances WHERE account_id = p_account AND reserved_paise = (
              SELECT coalesce(sum(hold_paise),0) FROM runs
              WHERE account_id = p_account AND settled_at IS NULL
          )
      );
END;
$$;

REVOKE ALL ON FUNCTION freeze_key_revocation_reservation_mismatch(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION freeze_key_revocation_reservation_mismatch(uuid,uuid) TO agent_store_api;

COMMIT;
