import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  canonicalRequestDigest, createContractAjv, GST_INVOICE_MAX_PAGES, GST_INVOICE_PAGE_PRICE_PAISE,
  GST_INVOICE_TOOL_ID, restSchemasV1, validateRunReceiptV1,
} from "@agent-store/shared";
import type {
  BalanceV1, CanonicalRequestV1, GstInvoiceInputV1, RunReceiptV1, ToolListingV1, UploadReceiptV1, UsagePageV1,
} from "@agent-store/shared";
import { ApiError, authorize, lockPolicy, paise, seal, transaction, unseal } from "./db.js";
import type { Identity, Principal } from "./db.js";
import type { TransientUploads } from "./uploads.js";

export interface ApiSecrets { apiKey: Buffer; request: Buffer; encryption: Buffer }
export interface ApiLimits { admissionsPerMinute: number; pollsPerMinute: number; uploadBytesPerHour: number; openPerKey: number; openPerAccount: number }
const defaults: ApiLimits = {
  admissionsPerMinute: 10, pollsPerMinute: 60, uploadBytesPerHour: 20 * 1024 * 1024, openPerKey: 2, openPerAccount: 4,
};
export type Submission = CanonicalRequestV1 & { idempotency_key: string };
const ajv = createContractAjv();
const invoiceSchema = ajv.compile<{ payload: GstInvoiceInputV1 }>(restSchemasV1.submitInvoice);
const validId = ajv.compile<string>(restSchemasV1.resourceId);
const ist = "(clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date";
const missing = () => new ApiError(404, "not_found", "The resource is unavailable.");

interface ReceiptRow {
  id: string; tool_id: string; version: number; state: string; outcome: string | null;
  hold_paise: string; charged_paise: string; released_paise: string; billed_units: number;
  reason_codes: string[]; ciphertext: Buffer | null; purge_at: Date | null;
}
const receiptMetadata = `
  r.id, r.tool_id, r.version, r.state, r.outcome, r.hold_paise, r.charged_paise, r.released_paise,
  r.billed_units, ARRAY(SELECT unnest(r.reason_codes)::text) AS reason_codes`;
const receiptColumns = `${receiptMetadata},
  CASE WHEN s.purge_at > statement_timestamp() AND d.deleted_at IS NULL THEN s.ciphertext END AS ciphertext, s.purge_at`;
const receiptTables = `
  FROM runs r LEFT JOIN run_results s ON (s.account_id,s.run_id) = (r.account_id,r.id)
  LEFT JOIN deletion_queue d ON (d.account_id,d.run_id) = (r.account_id,r.id) AND d.kind = 'result'`;

export class MeteringService {
  private readonly limits: ApiLimits;
  constructor(readonly pool: Pool, readonly secrets: ApiSecrets, private readonly uploads: TransientUploads,
    private readonly invoiceAvailable: boolean, limits?: Partial<ApiLimits>) {
    this.limits = { ...defaults, ...limits };
    if (Object.values(secrets).some(key => key.length !== 32)) throw new Error("Each service secret must contain 32 bytes");
    if (Object.values(this.limits).some(value => !Number.isSafeInteger(value) || value < 1)) throw new Error("Invalid API limits");
  }

  private receipt(account: string, row: ReceiptRow): RunReceiptV1 {
    const amounts = {
      run_id: row.id, tool_id: row.tool_id, version: row.version, state: row.state,
      hold_paise: paise(row.hold_paise), charged_paise: paise(row.charged_paise), released_paise: paise(row.released_paise),
    };
    const open = row.state === "queued" || row.state === "running";
    let body: unknown;
    if (open) {
      body = { ...amounts, reserved_paise: amounts.hold_paise, poll_after_ms: 2000 };
    } else if (row.state === "succeeded") {
      const delivery = row.ciphertext ? {
        result: JSON.parse(unseal(this.secrets.encryption, `result:${account}:${row.id}`, row.ciphertext).toString("utf8")) as unknown,
        result_expires_at: row.purge_at?.toISOString(),
      } : { result: null, result_expired: true };
      body = { ...amounts, outcome: row.outcome, reserved_paise: 0, billed_units: row.billed_units, ...delivery };
    } else {
      body = { ...amounts, outcome: row.outcome, reserved_paise: 0, billed_units: 0, reason_codes: row.reason_codes };
    }
    if (!validateRunReceiptV1(body)) throw new Error("Stored receipt violates the v1 contract");
    return body;
  }

  private async readReceipt(db: PoolClient, id: Identity, runId: string) {
    const { rows: [row] } = await db.query<ReceiptRow>(`
      SELECT ${receiptColumns} ${receiptTables} WHERE (r.account_id,r.key_id,r.id) = ($1,$2,$3)`,
      [id.account_id, id.key_id, runId]);
    if (!row) throw missing();
    return row;
  }

  // Postgres arbitrates the window across API replicas. A rejected business
  // operation leaves this counter committed while its savepoint is rolled back.
  private async rate(db: PoolClient, id: Identity, kind: "admission" | "poll" | "upload", bytes = 0) {
    const upload = kind === "upload";
    const limit = upload ? this.limits.uploadBytesPerHour
      : kind === "poll" ? this.limits.pollsPerMinute : this.limits.admissionsPerMinute;
    const window = upload ? "hour" : "minute";
    const meter = upload ? "upload_bytes" : "attempts";
    const { rowCount } = await db.query(`
      WITH window_bounds AS (SELECT date_trunc('${window}', clock_timestamp()) AS start)
      INSERT INTO rate_windows (account_id,scope_type,scope_id,key_id,kind,window_start,expires_at,attempts,upload_bytes)
      SELECT $1,'key',$2,$2,$3,start,start + interval '1 ${window}',1,$4 FROM window_bounds WHERE $5::bigint >= $6::bigint
      ON CONFLICT (account_id,scope_type,scope_id,kind,window_start) DO UPDATE
      SET attempts = rate_windows.attempts + 1, upload_bytes = rate_windows.upload_bytes + EXCLUDED.upload_bytes
      WHERE rate_windows.${meter} <= $5::bigint - $6::bigint`,
      [id.account_id, id.key_id, kind, bytes, limit, upload ? bytes : 1]);
    if (!rowCount) throw new ApiError(429, "rate_limit", "The key has reached its request limit.", upload ? 3600 : 60);
  }

  async submit(id: Principal, command: Submission): Promise<RunReceiptV1> {
    if (!validId(command.idempotency_key)) throw new ApiError(400, "invalid_idempotency_key", "A UUID idempotency key is required.");
    let digest: Buffer;
    try { digest = canonicalRequestDigest(this.secrets.request, command); }
    catch { throw new ApiError(400, "invalid_command", "The request is not canonical JSON."); }
    const result = await transaction(this.pool, id.account_id, async db => {
      const { account, key } = await lockPolicy(db, id);
      // Check credential validity before looking up the tombstone. Replay and
      // first admission have independent scopes.
      if (!key.live || !timingSafeEqual(id.digest, key.secret_hmac)) {
        throw new ApiError(401, "invalid_credential", "A valid bearer key is required.");
      }
      const { rows: [previous] } = await db.query<{ id: string; request_hmac: Buffer }>(`
        SELECT id, request_hmac FROM runs WHERE (account_id,key_id,idempotency_key) = ($1,$2,$3) FOR UPDATE`,
        [id.account_id, id.key_id, command.idempotency_key]);
      if (previous) {
        authorize(id, key, "runs:read");
        if (!timingSafeEqual(digest, previous.request_hmac)) {
          throw new ApiError(409, "idempotency_conflict", "The idempotency key already identifies a different request.");
        }
        return this.readReceipt(db, id, previous.id);
      }
      authorize(id, key, "tools:run");
      await this.rate(db, id, "admission");
      await db.query("SAVEPOINT admission");
      try {
        if (account.status !== "active" || key.paused) throw new ApiError(403, "spend_blocked", "Spending is paused.");
        if (command.tool_id !== GST_INVOICE_TOOL_ID) throw missing();
        if (!key.allowed_tool_ids.includes(command.tool_id)) throw new ApiError(403, "tool_forbidden", "The tool is outside the key allowlist.");
        if (!this.invoiceAvailable) throw new ApiError(503, "admission_unavailable", "Invoice execution is unavailable.");
        const { rows: [tool] } = await db.query<{ unit_price_paise: string; max_units: number }>(`
          SELECT unit_price_paise, max_units FROM api_enabled_tool($1,$2)`, [command.tool_id, command.version]);
        if (!tool || command.version !== 1 || paise(tool.unit_price_paise) !== GST_INVOICE_PAGE_PRICE_PAISE ||
            tool.max_units !== GST_INVOICE_MAX_PAGES) throw new ApiError(409, "version_unavailable", "Rediscover the enabled tool version.");
        const body = { version: command.version, max_price_paise: command.max_price_paise, payload: command.payload };
        if (!invoiceSchema(body)) throw new ApiError(422, "invalid_payload", "The invoice payload is invalid.");
        const { upload_id: uploadId, max_pages: units } = body.payload;
        const hold = paise(tool.unit_price_paise) * units;
        if (hold > command.max_price_paise) throw new ApiError(409, "price_ceiling", "The hold exceeds the caller ceiling.");
        if (hold > paise(key.call_cap_paise)) throw new ApiError(403, "call_cap", "The hold exceeds the key call cap.");
        const { rows: [upload] } = await db.query<{ expired: boolean; bound_run_id: string | null; object_version: string | null }>(`
          SELECT u.purged_at IS NOT NULL OR u.expires_at <= clock_timestamp() OR EXISTS (
            SELECT 1 FROM deletion_queue d WHERE (d.account_id,d.upload_id) = (u.account_id,u.id)
          ) AS expired,u.bound_run_id,u.object_version
          FROM uploads u WHERE (u.account_id,u.key_id,u.id) = ($1,$2,$3) AND u.object_ready FOR UPDATE`, [id.account_id, id.key_id, uploadId]);
        if (!upload) throw missing();
        if (upload.expired || !this.uploads.owns(upload.object_version)) {
          throw new ApiError(410, "upload_expired", "The sealed upload has expired.");
        }
        if (upload.bound_run_id) throw new ApiError(409, "upload_bound", "The upload is already bound to a run.");
        const { rows: [budget] } = await db.query<{
          admitted_at: string; available_paise: string; account_spend: string; key_spend: string; account_open: number; key_open: number;
        }>(`
          WITH wall AS MATERIALIZED (SELECT clock_timestamp() AS admitted_at)
          SELECT wall.admitted_at::text, b.available_paise,
            coalesce(a.reserved_paise + a.captured_paise,0) AS account_spend,
            coalesce(k.reserved_paise + k.captured_paise,0) AS key_spend,
            (SELECT count(*)::int FROM runs WHERE account_id = $1 AND settled_at IS NULL) AS account_open,
            (SELECT count(*)::int FROM runs WHERE account_id = $1 AND key_id = $2 AND settled_at IS NULL) AS key_open
          FROM wall CROSS JOIN balances b
          LEFT JOIN spend_days a ON (a.account_id,a.scope_type,a.scope_id,a.ist_date) =
            (b.account_id,'account',b.account_id,(wall.admitted_at AT TIME ZONE 'Asia/Kolkata')::date)
          LEFT JOIN spend_days k ON (k.account_id,k.scope_type,k.scope_id,k.ist_date) =
            (b.account_id,'key',$2,(wall.admitted_at AT TIME ZONE 'Asia/Kolkata')::date)
          WHERE b.account_id = $1`, [id.account_id, id.key_id]);
        if (!budget) throw new Error("Missing account balance");
        if (paise(budget.available_paise) < hold) throw new ApiError(402, "insufficient_credit", "Available credit cannot cover the hold.");
        if (BigInt(budget.account_spend) + BigInt(hold) > BigInt(account.daily_cap_paise) ||
            BigInt(budget.key_spend) + BigInt(hold) > BigInt(key.daily_cap_paise)) {
          throw new ApiError(403, "daily_cap", "The hold exceeds a daily spend cap.");
        }
        if (budget.account_open >= this.limits.openPerAccount || budget.key_open >= this.limits.openPerKey) {
          throw new ApiError(429, "concurrency_limit", "The open-run limit has been reached.", 2);
        }
        const runId = randomUUID();
        await db.query(`
          INSERT INTO runs (id,account_id,key_id,idempotency_key,request_hmac,tool_id,version,
            price_paise,version_max_units,authorised_units,ceiling_paise,hold_paise,budget_date_ist,created_at,deadline_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,($13::timestamptz AT TIME ZONE 'Asia/Kolkata')::date,
            $13::timestamptz,$13::timestamptz + interval '120 seconds')`,
          [runId, id.account_id, id.key_id, command.idempotency_key, digest, command.tool_id, command.version,
            tool.unit_price_paise, tool.max_units, units, command.max_price_paise, hold, budget.admitted_at]);
        const binding = await db.query(`
          UPDATE uploads SET bound_run_id = $1 WHERE (account_id,key_id,id) = ($2,$3,$4)
            AND expires_at > clock_timestamp() AND purged_at IS NULL AND bound_run_id IS NULL`,
          [runId, id.account_id, id.key_id, uploadId]);
        if (!binding.rowCount) throw new ApiError(410, "upload_expired", "The sealed upload has expired.");
        await db.query("SELECT api_reserve_run($1,$2,$3)", [id.account_id, runId, hold]);
        await db.query("INSERT INTO jobs (account_id,kind,run_id,dedupe_key) VALUES ($1,'execute_run',$2::uuid,'execute_run:' || $2::uuid::text)", [id.account_id, runId]);
        return this.readReceipt(db, id, runId);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        await db.query("ROLLBACK TO SAVEPOINT admission");
        return error;
      }
    });
    if (result instanceof ApiError) throw result;
    return this.receipt(id.account_id, result);
  }

  async status(id: Principal, runId: string): Promise<RunReceiptV1> {
    if (!validId(runId)) throw new ApiError(400, "invalid_run_id", "A UUID run ID is required.");
    const row = await transaction(this.pool, id.account_id, async db => {
      const { key } = await lockPolicy(db, id);
      authorize(id, key, "runs:read");
      await this.rate(db, id, "poll");
      return this.readReceipt(db, id, runId).catch(error => {
        if (error instanceof ApiError) return error;
        throw error;
      });
    });
    if (row instanceof ApiError) throw row;
    return this.receipt(id.account_id, row);
  }

  async catalogue(id: Principal, query = "", limit = 5): Promise<ToolListingV1[]> {
    return transaction(this.pool, id.account_id, async db => {
      const { key } = await lockPolicy(db, id);
      authorize(id, key, "tools:run");
      if (!this.invoiceAvailable) return [];
      const { rows } = await db.query<Omit<ToolListingV1, "unit_price_paise"> & { unit_price_paise: string }>(`
        SELECT tool_id,version,unit,unit_price_paise,max_units,billing_rule,input_schema,output_schema,limits FROM tool_versions
        WHERE admission_enabled AND version = 1 AND tool_id = $1 AND tool_id = ANY($2::text[])
          AND strpos(lower(tool_id || ' ' || description), lower($3)) > 0 AND unit_price_paise = $5 AND max_units = $6
        ORDER BY tool_id LIMIT $4`, [GST_INVOICE_TOOL_ID, key.allowed_tool_ids, query, limit, GST_INVOICE_PAGE_PRICE_PAISE, GST_INVOICE_MAX_PAGES]);
      return rows.map(row => ({ ...row, unit_price_paise: paise(row.unit_price_paise) }));
    });
  }

  async balance(id: Principal): Promise<BalanceV1> {
    return transaction(this.pool, id.account_id, async db => {
      const { key, account } = await lockPolicy(db, id);
      authorize(id, key, "balance:read");
      const { rows: [row] } = await db.query<{
        available_paise: string; reserved_paise: string; refund_pending_paise: string; account_left: string; key_left: string;
      }>(`
        WITH day AS MATERIALIZED (SELECT ${ist} AS date)
        SELECT b.*, greatest(0,$3::bigint-coalesce(a.captured_paise+a.reserved_paise,0)) AS account_left,
          greatest(0,$4::bigint-coalesce(k.captured_paise+k.reserved_paise,0)) AS key_left
        FROM day CROSS JOIN balances b
        LEFT JOIN spend_days a ON (a.account_id,a.scope_type,a.scope_id,a.ist_date) = (b.account_id,'account',b.account_id,day.date)
        LEFT JOIN spend_days k ON (k.account_id,k.scope_type,k.scope_id,k.ist_date) = (b.account_id,'key',$2,day.date)
        WHERE b.account_id = $1`, [id.account_id, id.key_id, account.daily_cap_paise, key.daily_cap_paise]);
      if (!row) throw new Error("Missing account balance");
      return {
        currency: "INR", available_paise: paise(row.available_paise), reserved_paise: paise(row.reserved_paise),
        refund_pending_paise: paise(row.refund_pending_paise), account_remaining_today_paise: paise(row.account_left),
        key_remaining_today_paise: paise(row.key_left),
      };
    });
  }

  async usage(id: Principal, cursor?: string): Promise<UsagePageV1> {
    return this.usageForAccount(id.account_id,cursor,id);
  }

  async usageForAccount(account: string, cursor?: string, id?: Principal, includeResults = true): Promise<UsagePageV1> {
    if (cursor !== undefined && !validId(cursor)) throw new ApiError(400, "invalid_cursor", "The usage cursor is invalid.");
    const { rows, mayReadResults } = await transaction(this.pool,account,async db => {
      let mayReadResults = includeResults;
      if (id) {
        const { key } = await lockPolicy(db,id);
        authorize(id,key,"usage:read");
        mayReadResults &&= key.scopes.includes("runs:read");
      }
      const filter = "account_id = $1 AND ($2::uuid IS NULL OR key_id = $2)";
      const params = [account,id?.key_id ?? null,cursor ?? null];
      if (cursor && !(await db.query(`SELECT 1 FROM runs WHERE ${filter} AND id = $3`,params)).rowCount) throw missing();
      const result = await db.query<ReceiptRow>(`
        SELECT ${mayReadResults ? receiptColumns : `${receiptMetadata}, NULL AS ciphertext, NULL AS purge_at`}
        ${mayReadResults ? receiptTables : "FROM runs r"}
        WHERE r.account_id = $1 AND ($2::uuid IS NULL OR r.key_id = $2) AND ($3::uuid IS NULL OR
          (r.created_at,r.id) < (SELECT created_at,id FROM runs WHERE ${filter} AND id = $3))
        ORDER BY r.created_at DESC,r.id DESC LIMIT 51`,params);
      return { rows: result.rows, mayReadResults };
    });
    const receipts = rows.slice(0, 50).map(row => {
      const receipt = this.receipt(account,row);
      if (mayReadResults || receipt.state !== "succeeded") return receipt;
      const { result: _result, result_expires_at: _expiry, result_expired: _expired, ...metadata } = receipt;
      return metadata;
    });
    return { receipts, next_cursor: rows.length > 50 ? rows[49]!.id : null };
  }

  async ownerStatus(account: string, run: string): Promise<RunReceiptV1> {
    if (!validId(run)) throw new ApiError(400,"invalid_run_id","A UUID run ID is required.");
    const row = await transaction(this.pool,account,async db => {
      const result = await db.query<ReceiptRow>(`SELECT ${receiptColumns} ${receiptTables} WHERE (r.account_id,r.id) = ($1,$2)`,[account,run]);
      return result.rows[0];
    });
    if (!row) throw missing();
    return this.receipt(account,row);
  }

  async requireUploadScope(id: Principal) {
    await transaction(this.pool, id.account_id, async db => {
      const { key } = await lockPolicy(db, id);
      authorize(id, key, "uploads:write");
    });
  }

  async upload(id: Principal, media: string, bytes: Buffer): Promise<UploadReceiptV1> {
    const uploadId = randomUUID();
    const objectRef = this.uploads.createReference();
    const ciphertext = seal(this.secrets.encryption, `upload:${id.account_id}:${uploadId}`, bytes);
    const digest = createHmac("sha256", this.secrets.request).update("upload:v1\0").update(bytes).digest();
    const expiresAt = await transaction(this.pool, id.account_id, async db => {
      const { account, key } = await lockPolicy(db, id);
      authorize(id, key, "uploads:write");
      if (account.status !== "active" || key.paused) throw new ApiError(403, "spend_blocked", "New uploads are paused.");
      await this.rate(db, id, "upload", bytes.length);
      const { rows: [stored] } = await db.query<{ expires_at: Date }>(`
        WITH wall AS MATERIALIZED (SELECT clock_timestamp() AS sealed_at)
        INSERT INTO uploads (id,account_id,key_id,object_version,byte_length,media_hint,content_hmac,sealed_at,expires_at,object_ready)
        SELECT $1,$2,$3,$4,$5,$6,$7,sealed_at,sealed_at + interval '15 minutes',false FROM wall
        RETURNING expires_at`, [uploadId, id.account_id, id.key_id, objectRef, bytes.length, media, digest]);
      if (!stored) throw new Error("Upload insert returned no row");
      return stored.expires_at;
    });
    await this.uploads.write(objectRef, ciphertext);
    const published = await transaction(this.pool, id.account_id, db => db.query(`
      UPDATE uploads SET object_ready = true WHERE (account_id,key_id,id) = ($1,$2,$3)
        AND object_version = $4 AND expires_at > clock_timestamp() AND purged_at IS NULL`,
      [id.account_id, id.key_id, uploadId, objectRef]));
    if (!published.rowCount) {
      await this.uploads.remove(objectRef);
      throw new ApiError(410, "upload_expired", "The sealed upload has expired.");
    }
    return { upload_id: uploadId, bytes: bytes.length, expires_at: expiresAt.toISOString() };
  }
}
