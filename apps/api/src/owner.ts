import { randomBytes, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import type { PoolClient } from "pg";
import { createContractAjv, restSchemasV1 } from "@agent-store/shared";
import type { AccountSpendPolicyV1, KeyPolicyV1, OrderRequestV1, RefundRequestV1, UsagePageV1 } from "@agent-store/shared";
import { ApiError, keyDigest, paise, releaseBlockedRun, releaseFrozenAccountRuns, transaction } from "./db.js";
import type { OwnerIdentity, OwnerSession } from "./owner-auth.js";
import type { Payments } from "./payments.js";
import type { MeteringService } from "./service.js";

const ajv = createContractAjv();
const uuid = ajv.compile<string>(restSchemasV1.resourceId);
const spendPolicy = ajv.compile<AccountSpendPolicyV1>(restSchemasV1.updateSpendPolicy);
const createKey = ajv.compile<KeyPolicyV1>(restSchemasV1.createKey);
const updateKey = ajv.compile<Partial<KeyPolicyV1>>(restSchemasV1.updateKey);
const createOrder = ajv.compile<OrderRequestV1>(restSchemasV1.createOrder);
const refundRequest = ajv.compile<RefundRequestV1>(restSchemasV1.refundRequest);
const badCommand = () => new ApiError(400,"invalid_command","The command is invalid.");
const missing = () => new ApiError(404,"not_found","The resource is unavailable.");
const keyFields = "id,public_prefix,scopes,allowed_tool_ids,call_cap_paise,daily_cap_paise,expires_at,paused,revoked_at";
type Key = {
  id: string; scopes: string[]; allowed_tool_ids: string[]; call_cap_paise: string; daily_cap_paise: string;
  expires_at: Date | null; paused: boolean; revoked_at: Date | null;
};

function resource(value: unknown) {
  if (!uuid(value)) throw badCommand();
  return value;
}

function fresh(session: OwnerSession) {
  if (session.authTime < Date.now() / 1000 - 300) throw new ApiError(403,"reauthentication_required","Sign in again to increase spending authority.");
}

function publicKey(key: Key) {
  return { ...key,call_cap_paise: paise(key.call_cap_paise),daily_cap_paise: paise(key.daily_cap_paise) };
}

export function usageCsv(page: UsagePageV1) {
  const fields = ["run_id","tool_id","version","state","outcome","billed_units","hold_paise","reserved_paise","charged_paise","released_paise"];
  const escape = (value: unknown) => {
    const text = String(value ?? "");
    const safe = typeof value === "string" && /^[\s\u0000-\u001f]*[=+\-@\t\r\n]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"','""') + '"';
  };
  return [fields.join(","),...page.receipts.map(receipt => fields.map(field =>
    escape((receipt as unknown as Record<string,unknown>)[field])).join(","))].join("\r\n") + "\r\n";
}

export class OwnerAccounts {
  constructor(readonly service: MeteringService, readonly identity: OwnerIdentity) {}

  async resolve(request: Request) {
    const session = this.identity.session(request);
    const { rows } = await this.service.pool.query<{ account_id: string }>(
      "SELECT owner_accounts($1) AS account_id",[session.sub]);
    const accounts = rows.map(row => row.account_id);
    const account = request.headers.get("x-account-id") ?? accounts[0];
    if (!account || !accounts.includes(account)) throw missing();
    return { account,accounts,session };
  }

  async run<T>(request: Request, mutate: boolean, work: (db: PoolClient, account: string, session: OwnerSession) => Promise<T>) {
    const { account,session } = await this.resolve(request);
    if (mutate) this.identity.checkCsrf(request,session);
    return transaction(this.service.pool,account,async db => {
      if (mutate) await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE",[account]);
      if (!(await db.query("SELECT 1 FROM members WHERE account_id = $1 AND oidc_subject = $2 AND role = 'owner'",
        [account,session.sub])).rowCount) throw missing();
      return work(db,account,session);
    });
  }

  private audit(db: PoolClient, account: string, actor: string, action: string, target: string) {
    return db.query(`INSERT INTO audit_events (account_id,actor,action,target_id,reason,trace_id)
      VALUES ($1,$2,$3,$4,'owner_request',$5)`,[account,actor,action,target,randomUUID()]);
  }

  register<V extends { Variables: object }>(app: Hono<V>, json: (req: Request) => Promise<unknown>,
    payments?: Payments, reportError?: () => void) {
    const processor = () => {
      if (!payments) throw new ApiError(503,"checkout_unavailable","Payments are temporarily unavailable.");
      return payments;
    };
    app.get("/auth/login",() => this.identity.start());
    app.get("/auth/callback",c => this.identity.callback(c.req.raw));
    app.post("/auth/logout",c => {
      this.identity.checkCsrf(c.req.raw,this.identity.session(c.req.raw));
      return this.identity.logout();
    });
    app.get("/v1/account/session",async c => {
      const { account,accounts,session } = await this.resolve(c.req.raw);
      return c.json({ account_id: account,account_ids: accounts,csrf_token: session.csrf });
    });
    app.get("/v1/account",async c => c.json(await this.run(c.req.raw,false,async (db,account) => {
      const { rows: [summary] } = await db.query<{
        status: string; daily_cap_paise: string; available_paise: string; reserved_paise: string;
        refund_pending_paise: string; remaining_paise: string;
      }>(`SELECT a.status,a.daily_cap_paise,b.available_paise,b.reserved_paise,b.refund_pending_paise,
        greatest(0,a.daily_cap_paise - coalesce(s.reserved_paise + s.captured_paise,0)) AS remaining_paise
        FROM accounts a JOIN balances b ON b.account_id = a.id
        LEFT JOIN spend_days s ON s.account_id = a.id AND s.scope_type = 'account'
          AND s.ist_date = (statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date WHERE a.id = $1`,[account]);
      if (!summary) throw missing();
      return { status: summary.status,currency: "INR",daily_cap_paise: paise(summary.daily_cap_paise),
        available_paise: paise(summary.available_paise),reserved_paise: paise(summary.reserved_paise),
        refund_pending_paise: paise(summary.refund_pending_paise),account_remaining_today_paise: paise(summary.remaining_paise) };
    })));
    app.patch("/v1/account/spend-policy",async c => {
      const input = await json(c.req.raw);
      if (!spendPolicy(input)) throw badCommand();
      const cap = input.daily_cap_paise;
      await this.run(c.req.raw,true,async (db,account,session) => {
        const { rows: [prior] } = await db.query<{ daily_cap_paise: string }>("SELECT daily_cap_paise FROM accounts WHERE id = $1",[account]);
        if (cap > paise(prior!.daily_cap_paise)) fresh(session);
        await db.query("UPDATE accounts SET daily_cap_paise = $2 WHERE id = $1",[account,cap]);
        await this.audit(db,account,session.sub,"spend_policy",account);
      });
      return c.json({ daily_cap_paise: cap });
    });
    app.get("/v1/keys",async c => c.json(await this.run(c.req.raw,false,async (db,account) => {
      const { rows } = await db.query<Key>(`SELECT ${keyFields} FROM api_keys WHERE account_id = $1 ORDER BY created_at DESC,id DESC`,[account]);
      return { keys: rows.map(publicKey) };
    })));
    app.post("/v1/keys",async c => {
      const input = await json(c.req.raw);
      if (!createKey(input)) throw badCommand();
      return c.json(await this.run(c.req.raw,true,async (db,account,session) => {
        fresh(session);
        const expires = this.expiry(input.expires_at,null);
        const prefix = randomBytes(12).toString("base64url");
        const token = prefix + "." + randomBytes(32).toString("base64url");
        const id = randomUUID();
        await db.query(`INSERT INTO api_keys
          (id,account_id,public_prefix,secret_hmac,scopes,allowed_tool_ids,call_cap_paise,daily_cap_paise,expires_at,paused)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[id,account,prefix,keyDigest(this.service.secrets.apiKey,token),
          input.scopes,input.allowed_tool_ids,input.call_cap_paise,input.daily_cap_paise,expires,input.paused ?? false]);
        await this.audit(db,account,session.sub,"key_create",id);
        return { key_id:id,public_prefix:prefix,secret:token };
      }),201);
    });
    app.patch("/v1/keys/:id",async c => {
      const id = resource(c.req.param("id"));
      const input = await json(c.req.raw);
      if (!updateKey(input)) throw badCommand();
      return c.json(await this.run(c.req.raw,true,async (db,account,session) => {
        const { rows: [prior] } = await db.query<Key>(`SELECT ${keyFields} FROM api_keys
          WHERE (account_id,id) = ($1,$2) AND revoked_at IS NULL FOR NO KEY UPDATE`,[account,id]);
        if (!prior) throw missing();
        const selected = input.scopes ?? prior.scopes;
        const tools = input.allowed_tool_ids ?? prior.allowed_tool_ids;
        const call = input.call_cap_paise ?? paise(prior.call_cap_paise);
        const daily = input.daily_cap_paise ?? paise(prior.daily_cap_paise);
        const expires = this.expiry(input.expires_at,prior.expires_at);
        const paused = input.paused ?? prior.paused;
        if (call > paise(prior.call_cap_paise) || daily > paise(prior.daily_cap_paise) ||
            tools.some(tool => !prior.allowed_tool_ids.includes(tool)) || selected.some(scope => !prior.scopes.includes(scope)) ||
            (prior.paused && !paused) || (prior.expires_at && (!expires || expires > prior.expires_at))) fresh(session);
        const { rows: [updated] } = await db.query<Key>(`UPDATE api_keys SET scopes = $3,allowed_tool_ids = $4,call_cap_paise = $5,
          daily_cap_paise = $6,expires_at = $7,paused = $8 WHERE (account_id,id) = ($1,$2) RETURNING ${keyFields}`,
        [account,id,selected,tools,call,daily,expires,paused]);
        await this.audit(db,account,session.sub,"key_update",id);
        return publicKey(updated!);
      }));
    });
    app.delete("/v1/keys/:id",async c => {
      const id = resource(c.req.param("id"));
      await this.run(c.req.raw,true,async (db,account,session) => {
        const updated = await db.query(`UPDATE api_keys SET revoked_at = coalesce(revoked_at,clock_timestamp())
          WHERE (account_id,id) = ($1,$2)`,[account,id]);
        if (!updated.rowCount) throw missing();
        await db.query("SELECT freeze_key_revocation_reservation_mismatch($1,$2)",[account,id]);
        const { rows: open } = await db.query<{ id: string }>(`SELECT id FROM runs
          WHERE (account_id,key_id) = ($1,$2) AND settled_at IS NULL ORDER BY id`, [account,id]);
        for (const run of open) {
          await releaseBlockedRun(db,account,run.id,session.sub,"key_revoke_release_failed");
        }
        await releaseFrozenAccountRuns(db,account,session.sub,id);
        await this.audit(db,account,session.sub,"key_revoke",id);
      });
      return c.body(null,204);
    });
    for (const [path,kind] of [["runs","result"],["uploads","upload"]]) {
      app.delete("/v1/" + path + "/:id",async c => {
        const id = resource(c.req.param("id"));
        return this.run(c.req.raw,true,async (db,account,session) => {
          const { rows: [row] } = await db.query<{ state: string }>("SELECT owner_delete_content($1,$2,$3) AS state",
            [account,kind,id]);
          if (row?.state === "missing") throw missing();
          if (row?.state === "running") throw new ApiError(409,"run_open","Wait for the run to finish before deleting its content.");
          await this.audit(db,account,session.sub,"content_delete",id);
          return row?.state === "scheduled" ? c.json({ state:"scheduled" },202) : c.body(null,204);
        });
      });
    }
    app.post("/v1/runs/:id/disputes",async c => {
      const run = resource(c.req.param("id"));
      if (c.req.raw.body !== null) throw badCommand();
      return this.run(c.req.raw,true,async (db,account,session) => {
        const charged = await db.query("SELECT 1 FROM runs WHERE (account_id,id) = ($1,$2) AND charged_paise > 0",
          [account,run]);
        if (!charged.rowCount) throw missing();
        const { rows: [created] } = await db.query<{ id: string }>(`INSERT INTO disputes (account_id,run_id,amount_paise,reason)
          SELECT account_id,id,charged_paise,'owner_charge_dispute' FROM runs WHERE (account_id,id) = ($1,$2)
          ON CONFLICT (account_id,run_id) WHERE run_id IS NOT NULL DO NOTHING RETURNING id`,[account,run]);
        const dispute = created ?? (await db.query<{ id: string }>("SELECT id FROM disputes WHERE (account_id,run_id) = ($1,$2)",
          [account,run])).rows[0]!;
        if (created) await this.audit(db,account,session.sub,"run_dispute",dispute.id);
        return c.json({ case_id:dispute.id },202);
      });
    });
    app.post("/v1/orders",async c => {
      const key = resource(c.req.header("Idempotency-Key"));
      if (!createOrder(await json(c.req.raw))) throw badCommand();
      const pay = processor();
      const { order,isNew } = await this.run(c.req.raw,true,(db,account,session) => pay.create(db,account,session.sub,key));
      if (order.state === "pending") await pay.dispatchOrder(order.id).catch(() => reportError?.());
      const view = await this.run(c.req.raw,false,async (db,account) => pay.view(await pay.get(db,account,order.id)));
      c.header("Location","/v1/orders/" + order.id);
      return c.json(view,view.state === "pending" ? 202 : isNew ? 201 : 200);
    });
    app.get("/v1/orders",async c => c.json(await this.run(c.req.raw,false,async (db,account) => {
      const { rows } = await db.query<{ id: string; state: string; created_at: Date }>(`SELECT id,state,created_at FROM orders
        WHERE account_id = $1 ORDER BY created_at DESC,id DESC LIMIT 100`,[account]);
      return { orders: rows };
    })));
    app.get("/v1/orders/:id",async c => {
      const id = resource(c.req.param("id"));
      return c.json(await this.run(c.req.raw,false,async (db,account) => {
        const pay = processor();
        const order = pay.view(await pay.get(db,account,id));
        const { rows: [document] } = await db.query<{ id: string }>(`SELECT d.id FROM payments p
          JOIN credit_moves j ON (j.account_id,j.payment_id,j.event_type) = (p.account_id,p.id,'fund')
          JOIN billing_docs d ON (d.account_id,d.source_move_id) = (j.account_id,j.move_id)
          WHERE (p.account_id,p.order_id) = ($1,$2)`,[account,id]);
        const { rows } = await db.query<{ id: string; state: string; net_paise: string; tax_paise: string; gross_paise: string }>(`
          SELECT r.id,r.state,r.net_paise,r.tax_paise,r.gross_paise FROM refunds r
          JOIN payments p ON (p.account_id,p.id) = (r.account_id,r.payment_id)
          WHERE (p.account_id,p.order_id) = ($1,$2) ORDER BY r.created_at DESC,r.id DESC`,[account,id]);
        return { ...order,...(document && { billing_document_id:document.id }),refunds: rows.map(row =>
          ({ ...row,net_paise:paise(row.net_paise),tax_paise:paise(row.tax_paise),gross_paise:paise(row.gross_paise) })) };
      }));
    });
    app.post("/v1/orders/:id/refund-requests",async c => {
      const id = resource(c.req.param("id"));
      const operation = resource(c.req.header("Idempotency-Key"));
      const input = await json(c.req.raw);
      if (!refundRequest(input)) throw badCommand();
      const refund = await this.run(c.req.raw,true,(db,account) =>
        processor().reserveRefund(db,account,id,operation,input.net_paise,input.reason));
      return c.json(refund,202);
    });
  }

  private expiry(input: string | null | undefined, previous: Date | null) {
    if (input === undefined) return previous;
    if (input === null) return null;
    const expiry = new Date(input);
    if (!(expiry.valueOf() > Date.now()) && expiry.valueOf() !== previous?.valueOf()) throw badCommand();
    return expiry;
  }
}
