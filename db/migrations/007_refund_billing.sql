BEGIN;

ALTER TABLE refunds ADD COLUMN provider_reported_fully_refunded boolean NOT NULL DEFAULT false;
GRANT UPDATE (provider_reported_fully_refunded) ON refunds TO agent_store_payments;

ALTER TABLE billing_docs ALTER COLUMN source_move_id DROP NOT NULL,
    ADD COLUMN source_dispute_id uuid,
    ADD FOREIGN KEY (account_id, source_dispute_id) REFERENCES disputes(account_id, id),
    ADD UNIQUE (account_id, source_dispute_id),
    ADD CHECK (source_move_id IS NOT NULL OR source_dispute_id IS NOT NULL),
    ADD CHECK (source_dispute_id IS NULL OR
        (document_type = 'source_refund' AND original_document_id IS NOT NULL));

-- Link existing verified external refunds to their purchase documents.
-- Existing adjustments keep their fiscal sequence and consume the pack first.
WITH legacy AS (
    SELECT d.account_id, d.id, d.created_at, d.amount_paise AS net,
        greatest(0, d.reversal_gross_paise - d.amount_paise) AS tax,
        original.id AS original_id, reversal.move_id,
        original.taxable_paise + billed.net AS net_remaining,
        original.cgst_paise + original.sgst_paise + original.igst_paise AS original_tax,
        -billed.tax AS prior_tax, original.igst_paise = 0 AS is_local
    FROM disputes d
    JOIN credit_moves fund ON (fund.account_id, fund.payment_id, fund.event_type) =
        (d.account_id, d.payment_id, 'fund')
    JOIN billing_docs original ON (original.account_id, original.source_move_id) =
        (fund.account_id, fund.move_id) AND original.document_type = 'purchase'
    LEFT JOIN credit_moves reversal ON (reversal.account_id, reversal.dispute_id, reversal.event_type) =
        (d.account_id, d.id, 'source_reversal')
    CROSS JOIN LATERAL (
        SELECT coalesce(sum(taxable_paise), 0)::bigint AS net,
            coalesce(sum(cgst_paise + sgst_paise + igst_paise), 0)::bigint AS tax
        FROM billing_docs
        WHERE (account_id, original_document_id) = (original.account_id, original.id)
            AND document_type = 'source_refund'
    ) billed
    WHERE d.reason = 'external_source_refund' AND d.provider_reversal_id IS NOT NULL
), ordered AS (
    SELECT legacy.*,
        coalesce(sum(net) OVER earlier, 0)::bigint AS preceding_net,
        coalesce(sum(tax) OVER earlier, 0)::bigint AS preceding_tax
    FROM legacy
    WINDOW earlier AS (PARTITION BY original_id ORDER BY created_at, id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
), adjustments AS (
    SELECT ordered.*,
        least(net, greatest(0, net_remaining - preceding_net)) AS adjusted_net,
        least(tax, greatest(0, original_tax - prior_tax - preceding_tax)) AS adjusted_tax,
        least(original_tax, prior_tax + preceding_tax) AS tax_before
    FROM ordered
), components AS (
    SELECT adjustments.*,
        CASE WHEN is_local THEN (tax_before + adjusted_tax) / 2 - tax_before / 2 ELSE 0 END AS central
    FROM adjustments
)
INSERT INTO billing_docs (account_id, document_type, fiscal_sequence, source_move_id,
    original_document_id, source_dispute_id, taxable_paise, cgst_paise, sgst_paise, igst_paise)
SELECT account_id, 'source_refund', 'AS-' || nextval('payment_billing_sequence')::text, move_id,
    original_id, id, -adjusted_net, -central, CASE WHEN is_local THEN central - adjusted_tax ELSE 0 END,
    CASE WHEN is_local THEN 0 ELSE -adjusted_tax END
FROM components ORDER BY created_at, id;

CREATE UNIQUE INDEX audit_blocked_run_release_failure ON audit_events (account_id, action, target_id)
    WHERE action = 'key_revoke_release_failed';

COMMIT;
