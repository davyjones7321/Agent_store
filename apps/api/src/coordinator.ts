import type { Pool, PoolClient } from "pg";
import { FAILURE_OUTCOMES, GST_INVOICE_TOOL_ID, INVOICE_RESULT_MAX_BYTES, validateGstInvoiceResultV1 } from "@agent-store/shared";
import type { GstInvoiceResultV1 } from "@agent-store/shared";
import { lockPolicy, paise, seal, transaction, unseal } from "./db.js";
import type { Identity } from "./db.js";
import type { TransientUploads } from "./uploads.js";

interface RunIdentity extends Identity { run_id: string }
export interface RunLease extends RunIdentity { epoch: string }
interface Run {
  settled_at: Date | null; hold_paise: string; price_paise: string; authorised_units: number;
  budget_date: string; tool_id: string; version: number; pipeline_version: string;
}
interface Job { id: string; epoch: string; done_at: Date | null; attempt_count: number }
type Failure = (typeof FAILURE_OUTCOMES)[number] | "timed_out";
export type Completion = { outcome: "accepted"; result: unknown } | { outcome: Failure; reason_codes: string[] };
export type Settlement = "settled" | "duplicate" | "stale";
export interface InvoiceInput { bytes: Buffer; media: string; maxPages: number }

/** The host's independent source-evidence and accounting gate. The worker never supplies this decision. */
export type VerifyInvoice = (lease: RunLease, result: GstInvoiceResultV1, signal?: AbortSignal) => Promise<boolean>;
export type DispatchInvoice = (input: InvoiceInput, signal: AbortSignal) => Promise<Completion>;

function snapshotResult(value: unknown): { bytes: Buffer; invoice: GstInvoiceResultV1 } | undefined {
  try {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > INVOICE_RESULT_MAX_BYTES) return;
    const invoice: unknown = JSON.parse(bytes.toString("utf8"));
    if (validateGstInvoiceResultV1(invoice)) return { bytes, invoice };
  } catch {
    // A malformed coordinator message is a zero-charge result.
  }
}

export class Coordinator {
  constructor(private readonly pool: Pool, private readonly encryption: Buffer, private readonly uploads: TransientUploads,
    private readonly verifyInvoice?: VerifyInvoice) {
    if (encryption.length !== 32) throw new Error("A 32-byte encryption key is required");
  }

  private async run(db: PoolClient, id: RunIdentity): Promise<Run | undefined> {
    const { rows: [run] } = await db.query<Run>(`
      SELECT r.*,r.budget_date_ist::text AS budget_date,t.pipeline_version FROM runs r
      JOIN tool_versions t USING (tool_id,version)
      WHERE (r.account_id,r.key_id,r.id) = ($1,$2,$3) FOR UPDATE OF r`,
      [id.account_id, id.key_id, id.run_id]);
    return run;
  }

  private async job(db: PoolClient, id: RunIdentity): Promise<Job | undefined> {
    const { rows: [job] } = await db.query<Job>(`
      SELECT id,epoch,done_at,attempt_count FROM jobs WHERE (account_id,run_id) = ($1,$2) AND kind = 'execute_run' FOR UPDATE`,
      [id.account_id, id.run_id]);
    return job;
  }

  private async clock(db: PoolClient, id: RunIdentity, job: Job) {
    const { rows: [now] } = await db.query<{ timestamp: string; overdue: boolean; live: boolean }>(`
      WITH wall AS MATERIALIZED (SELECT clock_timestamp() AS stamp)
      SELECT stamp::text AS timestamp, r.deadline_at <= stamp AS overdue, coalesce(j.lease_until > stamp,false) AS live
      FROM wall,runs r,jobs j WHERE (r.account_id,r.id,j.id) = ($1,$2,$3)`, [id.account_id, id.run_id, job.id]);
    if (!now) throw new Error("Run or job disappeared under lock");
    return now;
  }

  async claim(): Promise<RunLease | null> {
    const { rows } = await this.pool.query<RunIdentity>("SELECT * FROM coordinator_candidates('claim')");
    for (const id of rows) {
      const claimed = await transaction(this.pool, id.account_id, async db => {
        const available = await db.query("SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED", [id.account_id]);
        if (!available.rowCount) return null;
        const { account, key } = await lockPolicy(db, id);
        if (account.status !== "active" || key.revoked_at) return null;
        const run = await this.run(db, id);
        if (!run || run.settled_at) return null;
        const job = await this.job(db, id);
        if (!job || job.done_at || job.attempt_count >= 2) return null;
        const now = await this.clock(db, id, job);
        if (now.overdue || now.live) return null;
        // An earlier external dispatch may have executed. Only an attempt
        // with no dispatch intent is automatically eligible for another lease.
        const previous = await db.query(`
          SELECT 1 FROM run_attempts WHERE run_id = $1 AND epoch = $2 AND dispatch_intent_at IS NOT NULL`,
          [id.run_id, job.epoch]);
        if (previous.rowCount) return null;
        await db.query(`
          UPDATE run_attempts SET ended_at = $3,stage = 'lease_lost'
          WHERE run_id = $1 AND epoch = $2 AND ended_at IS NULL`, [id.run_id, job.epoch, now.timestamp]);
        const { rows: [next] } = await db.query<{ epoch: string; attempt_count: number }>(`
          UPDATE jobs SET epoch = epoch + 1, attempt_count = attempt_count + 1,
            lease_until = least((SELECT deadline_at FROM runs WHERE id = $2),$3::timestamptz + interval '15 seconds')
          WHERE id = $1 RETURNING epoch,attempt_count`, [job.id, id.run_id, now.timestamp]);
        if (!next) throw new Error("Job claim failed under lock");
        await db.query(`
          INSERT INTO run_attempts (account_id,run_id,job_id,epoch,attempt_number,started_at,stage)
          VALUES ($1,$2,$3,$4,$5,$6,'claimed')`, [id.account_id, id.run_id, job.id, next.epoch, next.attempt_count, now.timestamp]);
        if (job.attempt_count === 0) await db.query("UPDATE runs SET state = 'running' WHERE id = $1", [id.run_id]);
        return { ...id, epoch: next.epoch };
      });
      if (claimed) return claimed;
    }
    return null;
  }

  async heartbeat(lease: RunLease): Promise<boolean> {
    return (await this.withLease(lease, async (db, job, stamp) => {
      await db.query(`
        UPDATE jobs SET lease_until = least(r.deadline_at, a.started_at + interval '60 seconds',
          $3::timestamptz + interval '15 seconds')
        FROM runs r JOIN run_attempts a ON a.run_id = r.id
        WHERE jobs.id = $1 AND r.id = $2 AND a.epoch = jobs.epoch`, [job.id, lease.run_id, stamp]);
      return true;
    })) ?? false;
  }

  async markDispatchIntent(lease: RunLease, operationRef: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(operationRef)) throw new TypeError("Invalid provider operation reference");
    return (await this.withLease(lease, async (db, _job, stamp) => {
      const update = await db.query(`
        UPDATE run_attempts SET dispatch_intent_at = $3,provider_operation_ref = $4,stage = 'dispatch_intent'
        WHERE run_id = $1 AND epoch = $2 AND dispatch_intent_at IS NULL`, [lease.run_id, lease.epoch, stamp, operationRef]);
      return update.rowCount === 1;
    })) ?? false;
  }

  private async withLease<T>(lease: RunLease, work: (db: PoolClient, job: Job, timestamp: string) => Promise<T>): Promise<T | null> {
    return transaction(this.pool, lease.account_id, async db => {
      const { account, key } = await lockPolicy(db, lease);
      if (account.status !== "active" || key.revoked_at) return null;
      const run = await this.run(db, lease);
      if (!run || run.settled_at) return null;
      const job = await this.job(db, lease);
      if (!job || job.done_at || job.epoch !== lease.epoch) return null;
      const now = await this.clock(db, lease, job);
      return now.live && !now.overdue ? work(db, job, now.timestamp) : null;
    });
  }

  async readInvoice(lease: RunLease): Promise<InvoiceInput | null> {
    const input = await this.withLease(lease, async db => {
      const { rows: [row] } = await db.query<{ id: string; media_hint: string; object_version: string; authorised_units: number }>(`
        SELECT u.id,u.media_hint,u.object_version,r.authorised_units FROM uploads u
        JOIN runs r ON (r.account_id,r.id) = (u.account_id,u.bound_run_id)
        WHERE (u.account_id,u.key_id,u.bound_run_id) = ($1,$2,$3) AND u.object_ready AND u.purged_at IS NULL`,
        [lease.account_id, lease.key_id, lease.run_id]);
      return row;
    });
    if (!input) return null;
    const ciphertext = await this.uploads.read(input.object_version);
    if (!ciphertext) return null;
    return {
      bytes: unseal(this.encryption, `upload:${lease.account_id}:${input.id}`, ciphertext),
      media: input.media_hint, maxPages: input.authorised_units,
    };
  }

  async complete(lease: RunLease, completion: Completion, signal?: AbortSignal): Promise<Settlement> {
    let outcome: Failure | "accepted" = completion.outcome;
    let codes: string[] = [];
    let accepted: { units: number; version: number; pipeline: string; ciphertext: Buffer } | undefined;
    if (completion.outcome === "accepted") {
      const snapshot = snapshotResult(completion.result);
      if (snapshot && this.verifyInvoice) {
        const { bytes, invoice } = snapshot;
        // Give the verifier its own copy. Only the exact snapshot it approved
        // can be encrypted and persisted by the settlement transaction.
        if (await this.verifyInvoice({ ...lease }, structuredClone(invoice), signal)) {
          accepted = {
            units: invoice.pages, version: invoice.schema_version, pipeline: invoice.pipeline_version,
            ciphertext: seal(this.encryption, `result:${lease.account_id}:${lease.run_id}`, bytes),
          };
        }
      }
      if (!accepted) {
        outcome = "needs_review";
        codes = ["result_not_verified"];
      }
    } else {
      if (!(completion.outcome === "timed_out" || FAILURE_OUTCOMES.includes(completion.outcome)) ||
          !Array.isArray(completion.reason_codes) ||
          completion.reason_codes.length > 20 ||
          !completion.reason_codes.every(code => typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code))) {
        throw new TypeError("Invalid completion");
      }
      codes = [...new Set(completion.reason_codes)];
    }
    signal?.throwIfAborted();
    return this.settle(lease, { outcome, codes, ...(accepted && { accepted }) });
  }

  private async settle(id: RunIdentity, completion?: {
    outcome: Failure | "accepted"; codes: string[];
    accepted?: { units: number; version: number; pipeline: string; ciphertext: Buffer };
  }): Promise<Settlement> {
    return transaction(this.pool, id.account_id, async db => {
      if (!completion) {
        await db.query("SET LOCAL lock_timeout = '100ms'");
        const available = await db.query("SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED", [id.account_id]);
        if (!available.rowCount) return "stale";
      }
      const { account, key } = await lockPolicy(db, id);
      const run = await this.run(db, id);
      if (!run) return "stale";
      const epoch = "epoch" in id ? (id as RunLease).epoch : null;
      if (run.settled_at) {
        const job = completion ? await this.job(db, id) : undefined;
        return epoch && job?.epoch === epoch && job.done_at ? "duplicate" : "stale";
      }
      await db.query(`
        SELECT 1 FROM spend_days WHERE account_id = $1 AND ist_date = $2
          AND ((scope_type,scope_id) = ('account',$1) OR (scope_type,scope_id) = ('key',$3))
        ORDER BY scope_type,scope_id FOR UPDATE`, [id.account_id, run.budget_date, id.key_id]);
      await db.query(`
        SELECT 1 FROM credit_lots l JOIN run_lots h ON (h.account_id,h.lot_id) = (l.account_id,l.id)
        WHERE (h.account_id,h.run_id) = ($1,$2) ORDER BY l.created_at,l.id FOR UPDATE OF l`, [id.account_id, id.run_id]);
      const job = await this.job(db, id);
      if (!job || job.done_at) return "stale";
      const now = await this.clock(db, id, job);
      const blocked = account.status !== "active" || key.revoked_at !== null;
      if (completion ? job.epoch !== epoch || blocked || now.overdue || !now.live : !blocked && !now.overdue) return "stale";
      let outcome = completion?.outcome ?? (blocked ? "cancelled" : "timed_out");
      let codes = completion?.codes ?? [blocked ? "spend_blocked" : "deadline_exceeded"];
      let accepted = completion?.accepted;
      if (accepted && (run.tool_id !== GST_INVOICE_TOOL_ID || accepted.units > run.authorised_units ||
          accepted.version !== run.version || accepted.pipeline !== run.pipeline_version)) {
        accepted = undefined;
        outcome = "needs_review";
        codes = ["result_outside_authorisation"];
      }
      const units = accepted?.units ?? 0;
      const captured = units * paise(run.price_paise);
      const released = paise(run.hold_paise) - captured;
      if (accepted) {
        await db.query(`
          INSERT INTO run_results (account_id,run_id,ciphertext,schema_version,purge_at)
          VALUES ($1,$2,$3,$4,$5::timestamptz + interval '24 hours')`,
          [id.account_id, id.run_id, accepted.ciphertext, accepted.version, now.timestamp]);
      }
      await db.query("SELECT coordinator_post_run($1,$2,$3,$4)", [id.account_id, id.run_id, captured, released]);
      await db.query(`
        UPDATE jobs SET done_at = $2,lease_until = NULL,epoch = epoch + $3,terminal_error = $4 WHERE id = $1`,
        [job.id, now.timestamp, completion ? 0 : 1, codes[0] ?? null]);
      await db.query(`
        UPDATE run_attempts SET ended_at = $3,stage = $4,verified_units = $5
        WHERE run_id = $1 AND epoch = $2 AND ended_at IS NULL`, [id.run_id, job.epoch, now.timestamp, outcome, units]);
      const state = accepted ? "succeeded" : outcome === "timed_out" ? "expired" : "failed";
      await db.query(`
        UPDATE runs SET state = $2,outcome = $3,reason_codes = $4,settled_at = $5,
          billed_units = $6,charged_paise = $7,released_paise = $8 WHERE id = $1`,
        [id.run_id, state, outcome, codes, now.timestamp, units, captured, released]);
      return "settled";
    });
  }

  async sweepOnce(): Promise<number> {
    try {
      return await this.settleOverdueHolds();
    } finally {
      await this.purgeExpiredContent();
    }
  }

  private async settleOverdueHolds(): Promise<number> {
    const { rows } = await this.pool.query<RunIdentity>("SELECT * FROM coordinator_candidates('sweep')");
    let settled = 0;
    const errors: unknown[] = [];
    for (const id of rows) {
      try {
        if (await this.settle(id) === "settled") settled++;
      } catch (error) {
        if ((error as { code?: string }).code !== "55P03") errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Overdue hold settlement failed");
    return settled;
  }

  private async purgeExpiredContent(): Promise<void> {
    const errors: unknown[] = [];
    await this.pool.query("SELECT coordinator_purge_expired()");
    const targets = await this.pool.query<{ account_id: string; upload_id: string; object_version: string }>(
      "SELECT * FROM coordinator_upload_purge_candidates($1)", [this.uploads.generation]);
    for (const target of targets.rows) {
      const { account_id, upload_id, object_version } = target;
      try {
        if (!this.uploads.owns(object_version)) continue;
        const args = [account_id, upload_id, object_version];
        const { rows: [prepared] } = await transaction(this.pool, account_id, db => db.query<{ ready: boolean }>(
          "SELECT coordinator_prepare_upload_purge($1,$2,$3) AS ready", args));
        if (!prepared?.ready) continue;
        await this.uploads.remove(object_version);
        await transaction(this.pool, account_id, db => db.query("SELECT coordinator_finish_upload_purge($1,$2,$3)", args));
      } catch (error) {
        if ((error as { code?: string }).code !== "55P03") errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Content cleanup failed");
  }

  startSweeper(onError: () => void): () => Promise<void> {
    let holdSweep: Promise<number | void> | undefined;
    const holdTimer = setInterval(() => {
      holdSweep ??= this.settleOverdueHolds().catch(onError).finally(() => { holdSweep = undefined; });
    }, 5000);
    holdTimer.unref();
    let contentSweep: Promise<void> | undefined;
    const contentTimer = setInterval(() => {
      contentSweep ??= this.purgeExpiredContent().catch(onError).finally(() => { contentSweep = undefined; });
    }, 5000);
    contentTimer.unref();
    let orphanSweep: Promise<void> | undefined;
    const cleanOrphans = () => {
      orphanSweep ??= this.removeOrphanUploads().catch(onError).finally(() => { orphanSweep = undefined; });
    };
    const orphanTimer = setInterval(cleanOrphans, 60 * 60 * 1000);
    orphanTimer.unref();
    cleanOrphans();
    return async () => {
      clearInterval(holdTimer);
      clearInterval(contentTimer);
      clearInterval(orphanTimer);
      await Promise.all([holdSweep, contentSweep, orphanSweep]);
    };
  }

  private async removeOrphanUploads(): Promise<void> {
    for await (const ref of this.uploads.oldObjects(Date.now() - 15 * 60 * 1000)) {
      const { rows: [row] } = await this.pool.query<{ present: boolean }>(
        "SELECT coordinator_upload_object_exists($1) AS present", [ref]);
      if (!row?.present) await this.uploads.remove(ref);
    }
  }

  startExecutor(dispatch: DispatchInvoice, onError: () => void): () => Promise<void> {
    if (!this.verifyInvoice) throw new Error("Invoice execution requires an independent verifier");
    const shutdown = new AbortController();
    let pending: Promise<void> | undefined;
    const timer = setInterval(() => {
      pending ??= this.executeNext(dispatch, shutdown.signal, onError).catch(onError).finally(() => { pending = undefined; });
    }, 250);
    timer.unref();
    return async () => {
      clearInterval(timer);
      shutdown.abort();
      await pending;
    };
  }

  private async executeNext(dispatch: DispatchInvoice, shutdown: AbortSignal, onError: () => void): Promise<void> {
    const lease = await this.claim();
    if (!lease || shutdown.aborted) return;
    const cancelled = new AbortController();
    const signal = AbortSignal.any([cancelled.signal, shutdown, AbortSignal.timeout(60_000)]);
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(() => {
      heartbeat ??= this.heartbeat(lease).then(live => {
        if (!live) cancelled.abort();
      }).catch(() => { cancelled.abort(); onError(); }).finally(() => { heartbeat = undefined; });
    }, 5000);
    try {
      const input = await this.readInvoice(lease);
      signal.throwIfAborted();
      if (!input) {
        await this.complete(lease, { outcome: "failed", reason_codes: ["input_unavailable"] });
      } else if (await this.markDispatchIntent(lease, lease.run_id)) {
        signal.throwIfAborted();
        const completion = await dispatch(input, signal);
        await this.complete(lease, completion, signal);
      }
    } catch {
      if (!cancelled.signal.aborted && !shutdown.aborted) {
        await this.complete(lease, { outcome: "failed", reason_codes: ["invoice_execution_failed"] });
      }
      if (!signal.aborted) onError();
    } finally {
      clearInterval(timer);
      await heartbeat;
    }
  }
}
