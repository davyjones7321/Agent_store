import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type ErrorStatus = 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 503;
export class ApiError extends Error {
  constructor(readonly status: ErrorStatus, readonly code: string, message: string, readonly retryAfter?: number) {
    super(message);
  }
}

export interface Identity { account_id: string; key_id: string }
interface Key {
  secret_hmac: Buffer;
  live: boolean;
  paused: boolean;
  revoked_at: Date | null;
  scopes: string[];
  allowed_tool_ids: string[];
  call_cap_paise: string;
  daily_cap_paise: string;
}
export interface Account { status: string; daily_cap_paise: string }
export interface Principal extends Identity { digest: Buffer }

export async function transaction<T>(pool: Pool, accountId: string, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('agent_store.account_id', $1, true)", [accountId]);
    const value = await work(db);
    await db.query("COMMIT");
    return value;
  } catch (error) {
    try { await db.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    db.release(discard);
  }
}

export function postingFailure(error: unknown) {
  const code = (error as { code?: string }).code;
  return code?.startsWith("23") || code === "P0001" || code === "P0002";
}

export async function releaseBlockedRun(db: PoolClient, account: string, run: string, actor: string,
  action: "freeze_release_failed" | "key_revoke_release_failed") {
  await db.query("SAVEPOINT release_blocked_run");
  try {
    await db.query("SELECT cancel_authorised_run($1,$2,'spend_blocked')", [account,run]);
    await db.query("SET CONSTRAINTS ALL IMMEDIATE");
    await db.query("SET CONSTRAINTS ALL DEFERRED");
  } catch (error) {
    if (!postingFailure(error)) throw error;
    await db.query("ROLLBACK TO SAVEPOINT release_blocked_run");
    await db.query(`INSERT INTO audit_events (account_id,actor,action,target_id,reason,trace_id)
      VALUES ($1,$2,$3,$4,'reconciliation_required',$5) ON CONFLICT DO NOTHING`,
    [account,actor,action,run,randomUUID()]);
    if (action === "key_revoke_release_failed") {
      await db.query("SELECT freeze_failed_key_release($1,$2)",[account,run]);
    }
  }
  await db.query("RELEASE SAVEPOINT release_blocked_run");
}

export async function releaseFrozenAccountRuns(db: PoolClient, account: string, actor: string, excludedKey?: string) {
  const { rows } = await db.query<{ id: string }>(`SELECT r.id FROM runs r JOIN accounts a ON a.id = r.account_id
    WHERE r.account_id = $1 AND a.status = 'frozen' AND r.settled_at IS NULL
      AND ($2::uuid IS NULL OR r.key_id <> $2) ORDER BY r.key_id,r.id`, [account,excludedKey ?? null]);
  for (const { id } of rows) {
    await releaseBlockedRun(db,account,id,actor,"freeze_release_failed");
  }
}

export const keyDigest = (secret: Buffer, token: string): Buffer =>
  createHmac("sha256", secret).update("api-key:v1\0").update(token).digest();

const missingDigest = Buffer.alloc(32);
const invalidKey = () => new ApiError(401, "invalid_credential", "A valid bearer key is required.");

export async function authenticate(pool: Pool, secret: Buffer, authorization: string | undefined): Promise<Principal> {
  const match = authorization?.match(/^Bearer (([A-Za-z0-9_-]{1,64})\.[A-Za-z0-9_-]{43})$/i);
  if (!match?.[1] || !match[2]) throw invalidKey();
  const digest = keyDigest(secret, match[1]);
  const { rows: [key] } = await pool.query<Identity & { secret_hmac: Buffer; live: boolean }>(
    "SELECT * FROM api_key_locator($1)", [match[2]],
  );
  if (!timingSafeEqual(digest, key?.secret_hmac ?? missingDigest) || !key?.live) throw invalidKey();
  return { account_id: key.account_id, key_id: key.key_id, digest };
}

export async function lockPolicy(db: PoolClient, id: Identity): Promise<{ account: Account; key: Key }> {
  const { rows: [account] } = await db.query<Account>(
    "SELECT status, daily_cap_paise FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [id.account_id],
  );
  const { rows: [key] } = await db.query<Key>(`
    SELECT *, revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp()) AS live
    FROM api_keys WHERE account_id = $1 AND id = $2 FOR NO KEY UPDATE`, [id.account_id, id.key_id],
  );
  if (!account || !key) throw invalidKey();
  return { account, key };
}

export function authorize(principal: Principal, key: Key, scope: string) {
  if (!timingSafeEqual(principal.digest, key.secret_hmac) || !key.live) throw invalidKey();
  if (!key.scopes.includes(scope)) throw new ApiError(403, "insufficient_scope", "The key lacks the required scope.");
}

export function seal(key: Buffer, context: string, bytes: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(context));
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
}

export function unseal(key: Buffer, context: string, bytes: Buffer): Buffer {
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}

export function paise(value: string): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Invalid monetary projection");
  return amount;
}
