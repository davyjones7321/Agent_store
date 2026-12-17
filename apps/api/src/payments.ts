import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { ApiError, paise, postingFailure, releaseFrozenAccountRuns, seal, transaction } from "./db.js";
import { providerId, RazorpayError } from "./razorpay.js";
import type { ProviderEntity, Razorpay } from "./razorpay.js";

export const PACK = "usage_100_v1";
type Order = {
  id: string; account_id: string; owner_subject: string; merchant_order_id: string;
  merchant_id: string; environment: string; state: string; provider_order_id: string | null;
  request_hmac: Buffer; dispatch_started_at: Date | null;
  net_paise: string; tax_paise: string; gross_paise: string; tax_snapshot: { local: boolean };
};
type Event = { id: string; provider_order_id: string | null; provider_payment_id: string | null;
  provider_refund_id: string | null; provider_dispute_id: string | null; event_type: string; received_at: Date };
type Refund = {
  id: string; account_id: string; payment_id: string; provider_payment_id: string;
  operation_id: string; gross_paise: string; tax_paise: string; net_paise: string;
  provider_refund_id: string | null; state: string; reason: string; provider_reported_fully_refunded: boolean;
};

const unavailable = () => new ApiError(404, "not_found", "The resource is unavailable.");
const conflict = () => new ApiError(409, "idempotency_conflict", "This request key was already used.");
const object = (value: unknown): ProviderEntity => value && typeof value === "object" ? value as ProviderEntity : {};
const fundingEvents = ["payment.authorized", "payment.captured", "order.paid"];
const recoveryWindowMs = 86_400_000;
const scoped = "provider = 'razorpay' AND merchant_id = $1 AND environment = $2";
const isCapture = (payment: ProviderEntity) => payment.status === "captured" && payment.captured === true;
const isReversalAmount = (entity: ProviderEntity) =>
  entity.currency === "INR" && Number.isSafeInteger(entity.amount) && Number(entity.amount) > 0 && Number(entity.amount) <= 11800;
type LocalPayment = { id: string; account_id: string; provider_order_id: string };

export class Payments {
  constructor(readonly pool: Pool, readonly provider: Razorpay, private readonly bindingKey: Buffer,
    private readonly sellerState: string, private readonly billingKey: Buffer = bindingKey) {
    if (!/^\d{2}$/.test(sellerState)) throw new Error("Invalid supplier state");
  }

  private binding(order: Pick<Order, "account_id" | "owner_subject" | "id">) {
    return createHmac("sha256", this.bindingKey).update(JSON.stringify([
      "razorpay-order:v1", this.provider.merchant, this.provider.environment, order.account_id, order.owner_subject, order.id,
    ])).digest("base64url").slice(0, 32);
  }

  async create(db: PoolClient, account: string, subject: string, key: string) {
    const digest = createHmac("sha256", this.bindingKey).update(JSON.stringify([PACK, account, subject])).digest();
    const prior = (await db.query<Order>("SELECT * FROM orders WHERE account_id = $1 AND request_key = $2", [account,key])).rows[0];
    if (prior) {
      if (!timingSafeEqual(prior.request_hmac, digest)) throw conflict();
      return { order:prior,isNew:false };
    }
    const { rows: [buyer] } = await db.query<{ legal_name: string; billing_state: string; billing_ciphertext: Buffer | null }>(
      "SELECT legal_name,billing_state,billing_ciphertext FROM accounts WHERE id = $1 AND status = 'active'",[account]);
    if (!buyer) throw new ApiError(403, "purchase_blocked", "Purchases are paused.");
    const id = randomUUID();
    const snapshot = seal(this.billingKey,"order-billing:" + account + ":" + id,Buffer.from(JSON.stringify(buyer)));
    const { rows: [order] } = await db.query<Order>(`
      INSERT INTO orders (id,account_id,owner_subject,request_key,request_hmac,pack_version,net_paise,tax_paise,gross_paise,
        tax_snapshot,billing_snapshot_ciphertext,currency,state,provider,merchant_id,environment,merchant_order_id)
      SELECT $1::uuid,id,$2,$3,$4,'usage_100_v1',10000,1800,11800,
        jsonb_build_object('local',billing_state = $7,'buyer_state',billing_state,'supplier_state',$7::text,'rate_pct',18),
        $8,'INR','pending','razorpay',$5,$6,$1::uuid::text
      FROM accounts WHERE id = $9 AND status = 'active' RETURNING *`,
    [id,subject,key,digest,this.provider.merchant,this.provider.environment,this.sellerState,snapshot,account]);
    if (!order) throw new ApiError(403, "purchase_blocked", "Purchases are paused.");
    return { order,isNew:true };
  }

  async get(db: PoolClient, account: string, id: string) {
    const { rows: [order] } = await db.query<Order>("SELECT * FROM orders WHERE (account_id,id) = ($1,$2)", [account,id]);
    if (!order) throw unavailable();
    return order;
  }

  view(order: Order) {
    const checkout = order.provider_order_id && order.state === "created" && order.merchant_id === this.provider.merchant &&
      order.environment === this.provider.environment ?
      { checkout_reference:order.provider_order_id,checkout_public_key:this.provider.keyId } : {};
    return {
      order_id:order.id,state:order.state,currency:"INR",net_paise:paise(order.net_paise),
      tax_paise: paise(order.tax_paise), gross_paise: paise(order.gross_paise),
      ...checkout,
    };
  }

  async reserveRefund(db: PoolClient, account: string, order: string, operation: string, amount: number, reason: string) {
    const { rows: [lot] } = await db.query<{
      id: string; payment_id: string; available_paise: string; merchant_id: string; environment: string;
    }>(`SELECT l.id,l.payment_id,l.available_paise,p.merchant_id,p.environment FROM credit_lots l JOIN payments p
      ON (p.account_id,p.id) = (l.account_id,l.payment_id)
      WHERE (l.account_id,l.order_id) = ($1,$2)`, [account,order]);
    if (!lot) throw unavailable();
    const { rows: [prior] } = await db.query<Refund>("SELECT * FROM refunds WHERE account_id = $1 AND operation_id = $2", [account,operation]);
    if (prior) {
      if (prior.payment_id !== lot.payment_id || paise(prior.net_paise) !== amount || prior.reason !== reason) throw conflict();
      return { case_id:prior.id,status:prior.state };
    }
    if (lot.merchant_id !== this.provider.merchant || lot.environment !== this.provider.environment) {
      throw new ApiError(503, "refund_unavailable", "The source refund processor is unavailable.");
    }
    if (amount > paise(lot.available_paise)) throw new ApiError(409, "insufficient_unreserved_credit", "The purchase has insufficient unused credit.");
    const { rows: [history] } = await db.query<{ pending: boolean | null; tax: string; net: string }>(`
      SELECT bool_or(state IN ('requested','pending')) AS pending,
        coalesce(sum(tax_paise) FILTER (WHERE state = 'succeeded'),0) +
          (SELECT coalesce(sum(reversal_gross_paise - amount_paise),0) FROM disputes
            WHERE (account_id,payment_id) = ($1,$2) AND provider_reversal_id IS NOT NULL) AS tax,
        coalesce(sum(net_paise) FILTER (WHERE state = 'succeeded'),0) +
          (SELECT coalesce(sum(amount_paise),0) FROM disputes
            WHERE (account_id,payment_id) = ($1,$2) AND provider_reversal_id IS NOT NULL) AS net
      FROM refunds WHERE (account_id,payment_id) = ($1,$2)`, [account,lot.payment_id]);
    if (history!.pending) throw new ApiError(409, "refund_pending", "This purchase has an unresolved refund.");
    const cumulativeNet = paise(history!.net) + amount;
    const cumulativeTax = Math.floor((cumulativeNet * 18 + 50) / 100);
    const tax = cumulativeTax - Number(history!.tax);
    if (cumulativeNet > 10000 || tax < 0)
      throw new ApiError(409,"refund_exceeds_purchase","The refund exceeds the remaining purchase amount.");
    if (amount + tax < 100) throw new ApiError(422,"refund_below_provider_minimum","The refund including GST must be at least INR 1.00.");
    const id = randomUUID();
    await db.query(`INSERT INTO refunds
      (id,account_id,lot_id,payment_id,operation_id,provider,merchant_id,environment,net_paise,tax_paise,gross_paise,reason,state)
      VALUES ($1,$2,$3,$4,$5,'razorpay',$6,$7,$8,$9,$10,$11,'requested')`,
    [id,account,lot.id,lot.payment_id,operation,lot.merchant_id,lot.environment,amount,tax,amount + tax,reason]);
    await db.query("SELECT payment_post($1,'refund_reserve',$2)", [account,id]);
    return { case_id:id,status:"requested" };
  }

  async inbox(bytes: Buffer, signature: string | undefined, eventId: string | undefined) {
    const signed = signature && /^[a-f0-9]{64}$/i.test(signature);
    const actual = signed ? Buffer.from(signature, "hex") : Buffer.alloc(32);
    let valid = 0;
    for (const secret of this.provider.webhookSecrets) {
      valid |= Number(timingSafeEqual(actual, createHmac("sha256", secret).update(bytes).digest()));
    }
    if (!signed || !valid) throw new ApiError(401, "invalid_signature", "The webhook signature is invalid.");
    let envelope: ProviderEntity;
    try { envelope = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
    catch { throw new ApiError(400, "invalid_json", "The webhook body is invalid."); }
    if (!eventId || !/^[A-Za-z0-9_-]{1,160}$/.test(eventId) || envelope.account_id !== this.provider.merchant
      || typeof envelope.event !== "string" || !/^[a-z_.]{1,64}$/.test(envelope.event)) {
      throw new ApiError(400, "invalid_event", "The webhook envelope is invalid.");
    }
    const payload = object(envelope.payload);
    const payment = object(object(payload.payment).entity);
    const refund = object(object(payload.refund).entity);
    const dispute = object(object(payload.dispute).entity);
    const orderId = payment.order_id ?? object(object(payload.order).entity).id;
    const paymentId = dispute.payment_id ?? payment.id ?? refund.payment_id;
    const digest = createHash("sha256").update(bytes).digest();
    const scope = this.scope;
    const result = await this.pool.query(`INSERT INTO webhook_events
      (provider,merchant_id,environment,provider_event_id,event_type,provider_order_id,provider_payment_id,provider_refund_id,
        payload_digest,provider_dispute_id)
      VALUES ('razorpay',$1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (provider,merchant_id,environment,provider_event_id) DO UPDATE
        SET processed_at = NULL,next_check_at = clock_timestamp()
        WHERE webhook_events.payload_digest = EXCLUDED.payload_digest AND webhook_events.disposition = 'funded'
          AND webhook_events.processed_at IS NOT NULL AND webhook_events.event_type IN ('payment.authorized','payment.captured','order.paid')`,
    [...scope,eventId,envelope.event,providerId(orderId,"order_") ? orderId : null,
      providerId(paymentId,"pay_") ? paymentId : null,providerId(refund.id,"rfnd_") ? refund.id : null,digest,
      providerId(dispute.id,"disp_") ? dispute.id : null]);
    if (!result.rowCount) {
      const existing = (await this.pool.query<{ payload_digest: Buffer }>(`
        SELECT payload_digest FROM webhook_events WHERE ${scoped} AND provider_event_id = $3`, [...scope,eventId])).rows[0];
      if (!existing || !timingSafeEqual(existing.payload_digest,digest)) throw conflict();
    }
  }

  private get scope() { return [this.provider.merchant,this.provider.environment]; }

  private matchesOrder(local: Order, order: ProviderEntity) {
    return providerId(order.id,"order_") && order.receipt === local.merchant_order_id &&
      object(order.notes).agent_store === this.binding(local) && order.amount === 11800 && order.currency === "INR";
  }

  async dispatchOrder(id: string) {
    // Razorpay Orders has no create-idempotency contract. Persist intent before
    // sending once. Recover uncertain replies with a bound receipt lookup.
    const { rows: [first] } = await this.pool.query<Order>(`
      UPDATE orders SET dispatch_started_at = clock_timestamp(), next_check_at = clock_timestamp() + interval '5 minutes'
      WHERE ${scoped} AND id = $3 AND state = 'pending' AND dispatch_started_at IS NULL RETURNING *`, [...this.scope,id]);
    const local = first ?? (await this.pool.query<Order>(`SELECT * FROM orders WHERE ${scoped} AND id = $3
      AND state = 'pending' AND dispatch_started_at < clock_timestamp() - interval '15 seconds'`, [...this.scope,id])).rows[0];
    if (!local) return;
    const matches = first ? [await this.provider.createOrder(local.merchant_order_id,this.binding(local))]
      : (await this.provider.findOrders(local.merchant_order_id)).filter(order => order.receipt === local.merchant_order_id);
    if (!matches.length) {
      await this.pool.query(`UPDATE orders SET state = 'failed' WHERE id = $1 AND state = 'pending'
        AND dispatch_started_at < clock_timestamp() - interval '1 day'`,[id]);
      return;
    }
    const providerOrder = matches[0]!;
    if (matches.length !== 1 || !this.matchesOrder(local,providerOrder)) {
      await this.pool.query(`UPDATE orders SET state = 'quarantined' WHERE id = $1 AND state = 'pending'`, [id]);
      return;
    }
    await this.pool.query(`UPDATE orders SET provider_order_id = $2,state = 'created',next_check_at = now()
      WHERE id = $1 AND state = 'pending'`, [id,providerOrder.id]);
  }

  async verifyPayment(local: Order, providerOrder: ProviderEntity, paymentId: string, payment: ProviderEntity) {
    if (!this.matchesOrder(local,providerOrder) || providerOrder.id !== local.provider_order_id ||
        payment.id !== paymentId || payment.order_id !== local.provider_order_id ||
        payment.amount !== 11800 || payment.currency !== "INR" || payment.method !== "upi") return "rejected";
    if (payment.status === "authorized" || payment.status === "created") return "waiting";
    if (!isCapture(payment) && payment.status !== "refunded") return "ignored";
    return transaction(this.pool,local.account_id,async db => {
      await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [local.account_id]);
      const { rows: [order] } = await db.query<Order>("SELECT * FROM orders WHERE (account_id,id) = ($1,$2) FOR UPDATE", [local.account_id,local.id]);
      if (!order || order.provider_order_id !== payment.order_id) return "rejected";
      if (order.state === "funded") {
        const { rows: [record] } = await db.query<{ id: string }>(`SELECT id FROM payments
          WHERE (account_id,order_id,provider_payment_id,merchant_id,environment) = ($1,$2,$3,$4,$5)
            AND provider = 'razorpay'`, [local.account_id,local.id,paymentId,...this.scope]);
        if (record) {
          const gross = paise(order.gross_paise);
          const fullyRefunded = payment.status === "refunded";
          const refunded = !fullyRefunded && payment.amount_refunded === undefined ? 0 : payment.amount_refunded;
          if (typeof refunded !== "number" || !Number.isSafeInteger(refunded) ||
              refunded < 0 || refunded > gross || fullyRefunded !== (refunded === gross)) return "rejected";
          const { rows: [history] } = await db.query<{ accounted: string; pending: string }>(`
            SELECT coalesce(sum(gross_paise) FILTER (WHERE state = 'succeeded'),0) +
               (SELECT coalesce(sum(reversal_gross_paise),0) FROM disputes
                WHERE (account_id,payment_id) = ($1,$2) AND reason = 'external_source_refund') AS accounted,
              coalesce(sum(gross_paise) FILTER (WHERE state IN ('requested','pending')),0) AS pending
            FROM refunds WHERE (account_id,payment_id) = ($1,$2)`, [local.account_id,record.id]);
          const accounted = paise(history!.accounted);
          if (refunded === accounted) return "funded";
          if (refunded === accounted + paise(history!.pending)) return "waiting";
          return "rejected";
        }
        await this.freeze(db,local.account_id,local.id,"duplicate_capture");
        return "rejected";
      }
      if (order.state !== "created") return "rejected";
      if (payment.status === "refunded" || (payment.amount_refunded !== undefined && payment.amount_refunded !== 0)) {
        await this.freeze(db,local.account_id,local.id,"capture_already_refunded");
        return "rejected";
      }
      const { rows: [record] } = await db.query<{ id: string }>(`INSERT INTO payments
        (account_id,order_id,provider,merchant_id,environment,provider_payment_id,amount_paise,currency,provider_status,captured_at)
        VALUES ($1,$2,'razorpay',$3,$4,$5,11800,'INR','captured',clock_timestamp()) ON CONFLICT DO NOTHING RETURNING id`,
      [local.account_id,local.id,...this.scope,paymentId]);
      if (!record) {
        await this.freeze(db,local.account_id,local.id,"duplicate_capture");
        return "rejected";
      }
      const { rows: [posted] } = await db.query<{ move: string }>("SELECT payment_post($1,'fund',$2) AS move", [local.account_id,record.id]);
      await this.bill(db,local,posted!.move,"purchase",10000,1800);
      await db.query("UPDATE orders SET state = 'funded' WHERE id = $1", [local.id]);
      return "funded";
    });
  }

  private async bill(db: PoolClient, order: Order, move: string | null, kind: "purchase" | "source_refund",
    net: number, tax: number, original?: string, priorTax = 0, reversal?: string) {
    const central = order.tax_snapshot.local ? Math.floor(priorTax / 2) - Math.floor((priorTax - tax) / 2) : 0;
    await db.query(`INSERT INTO billing_docs
      (account_id,document_type,fiscal_sequence,source_move_id,original_document_id,taxable_paise,cgst_paise,sgst_paise,igst_paise,source_dispute_id)
      VALUES ($1,$2,'AS-' || nextval('payment_billing_sequence')::text,$3,$4,$5,$6,$7,$8,$9)`,
    [order.account_id,kind,move,original ?? null,net,central,
      order.tax_snapshot.local ? tax - central : 0,order.tax_snapshot.local ? 0 : tax,reversal ?? null]);
  }

  private async billRefund(db: PoolClient, account: string, payment: string, move: string | null,
    net: number, tax: number, reversal?: string) {
    const { rows: [purchase] } = await db.query<Order & { document_id: string; prior_tax: string }>(`
      SELECT o.*,d.id AS document_id,(SELECT coalesce(-sum(r.cgst_paise + r.sgst_paise + r.igst_paise),0)
        FROM billing_docs r WHERE (r.account_id,r.original_document_id) = (d.account_id,d.id)
          AND r.document_type = 'source_refund') AS prior_tax
      FROM orders o JOIN payments p ON (p.account_id,p.order_id) = (o.account_id,o.id)
      JOIN credit_moves m ON (m.account_id,m.payment_id,m.event_type) = (p.account_id,p.id,'fund')
      JOIN billing_docs d ON (d.account_id,d.source_move_id) = (m.account_id,m.move_id)
      WHERE (p.account_id,p.id) = ($1,$2)`, [account,payment]);
    if (!purchase) throw new Error("Missing original billing entry");
    await this.bill(db,purchase,move,"source_refund",-net,-tax,purchase.document_id,paise(purchase.prior_tax),reversal);
  }

  private async freeze(db: PoolClient, account: string, target: string, reason: string) {
    const update = await db.query("UPDATE accounts SET status = 'frozen' WHERE id = $1 AND status = 'active'", [account]);
    if (!update.rowCount) return;
    await db.query(`INSERT INTO audit_events (account_id,actor,action,target_id,reason,trace_id)
      VALUES ($1,'payment-worker','freeze',$2,$3,$4)`, [account,target,reason,randomUUID()]);
    await releaseFrozenAccountRuns(db,account,"payment-worker");
  }

  private async openCase(reason: string, reference: string, account: string | null, alert: () => void) {
    const insert = (db: Pool | PoolClient) => db.query(`INSERT INTO payment_reconciliation_cases
      (merchant_id,environment,reason,source_reference,account_id)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...this.scope,reason,reference,account]);
    if (!account) {
      if ((await insert(this.pool)).rowCount) alert();
      return;
    }
    const opened = await transaction(this.pool,account,async db => {
      await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE",[account]);
      if (reason === "paid_unfunded" && !(await db.query(`SELECT 1 FROM orders
        WHERE (account_id,id) = ($1,$2) AND state = 'created'
          AND paid_observed_at <= clock_timestamp() - interval '10 minutes'`,[account,reference])).rowCount) return false;
      if (!(await insert(db)).rowCount) return false;
      await this.freeze(db,account,reason === "paid_unfunded" ? reference : account,reason);
      return true;
    });
    if (opened) alert();
  }

  private async findMappedOrder(providerOrder: ProviderEntity) {
    const binds = [...this.scope,providerOrder.id];
    const { rows: [mapped] } = await this.pool.query<Order>(
      `SELECT * FROM orders WHERE ${scoped} AND provider_order_id = $3`,binds);
    if (mapped || typeof providerOrder.receipt !== "string") return mapped;
    const { rows: [candidate] } = await this.pool.query<Order>(
      `SELECT * FROM orders WHERE ${scoped} AND merchant_order_id = $3`,[...this.scope,providerOrder.receipt]);
    if (!candidate || !this.matchesOrder(candidate,providerOrder)) return undefined;
    return (await this.pool.query<Order>(`UPDATE orders SET provider_order_id = $3,state = 'created',next_check_at = now()
      WHERE ${scoped} AND id = $4 AND state IN ('pending','failed') AND provider_order_id IS NULL
      RETURNING *`,[...binds,candidate.id])).rows[0] ??
      (await this.pool.query<Order>(`SELECT * FROM orders WHERE ${scoped} AND provider_order_id = $3`,binds)).rows[0];
  }

  private async processFundingEvent(event: Event, alert: () => void) {
    const id = event.provider_payment_id;
    const payment = id ? await this.provider.payment(id) : undefined;
    const orderRef = payment?.order_id ?? event.provider_order_id;
    if (payment && payment.id !== id) return { disposition:"rejected",account:null };
    if (!providerId(orderRef,"order_")) {
      if (id && payment && (isCapture(payment) || payment.status === "refunded")) {
        await this.openCase("capture_order_missing",id,null,alert);
        return { disposition:"quarantined",account:null };
      }
      return { disposition:"rejected",account:null };
    }
    const remote = await this.provider.order(orderRef).catch(async error => {
      if (!(error instanceof RazorpayError && [400,404].includes(error.status) && id && payment && isCapture(payment) &&
        Date.now() - event.received_at.valueOf() >= recoveryWindowMs)) throw error;
      await this.openCase("capture_order_unavailable",id,null,alert);
      return null;
    });
    if (!remote) return { disposition:"quarantined",account:null };
    if (remote.id !== orderRef) throw new Error("Razorpay returned the wrong order");
    const order = await this.findMappedOrder(remote);
    const captured = payment ? isCapture(payment) || payment.status === "refunded" : remote.status === "paid";
    if (!order) {
      if (captured && Date.now() - event.received_at.valueOf() < recoveryWindowMs) return { disposition:"waiting",account:null };
      if (captured) await this.openCase("unmatched_capture",id ?? orderRef,null,alert);
      return { disposition:captured ? "quarantined" : "ignored",account:null };
    }
    const disposition = payment && id ? await this.verifyPayment(order,remote,id,payment) : await this.pollOrder(order,remote,alert);
    if (captured && disposition === "rejected") {
      await this.openCase("capture_mismatch",id ?? orderRef,order.account_id,alert);
      return { disposition:"quarantined",account:order.account_id };
    }
    return { disposition,account:order.account_id };
  }

  private async processEvent(event: Event, alert: () => void) {
    let disposition = "ignored";
    let account: string | null = null;
    if (fundingEvents.includes(event.event_type)) {
      ({ disposition,account } = await this.processFundingEvent(event,alert));
    } else if (event.event_type === "payment.dispute.lost" && event.provider_payment_id && event.provider_dispute_id) {
      const dispute = await this.provider.dispute(event.provider_dispute_id);
      if (dispute.id !== event.provider_dispute_id || dispute.payment_id !== event.provider_payment_id) disposition = "rejected";
      else if (dispute.status === "lost") {
        const debit = { ...dispute,amount:dispute.amount_deducted };
        if (!isReversalAmount(dispute) || !isReversalAmount(debit) || Number(debit.amount) > Number(dispute.amount) ||
            (dispute.base_currency !== undefined && dispute.base_currency !== "INR")) {
          account = (await this.localPayment(event.provider_payment_id))?.account_id ?? null;
          await this.openCase("dispute_debit_mismatch",event.provider_dispute_id,account,alert);
          disposition = "quarantined";
        } else {
          account = await this.recordReversal(event.provider_payment_id,event.provider_dispute_id,
            debit,"bank_reversal",alert);
          disposition = account ? "bank_reversal" : "waiting";
          if (!account && Date.now() - event.received_at.valueOf() >= recoveryWindowMs) {
            await this.openCase("unmatched_bank_reversal",event.provider_dispute_id,null,alert);
            disposition = "quarantined";
          }
        }
      } else {
        disposition = dispute.status === "won" ? "ignored" : "waiting";
      }
    } else if (event.event_type === "refund.processed" && event.provider_payment_id && event.provider_refund_id) {
      const source = await this.provider.refundStatus(event.provider_payment_id,event.provider_refund_id);
      if (source.id !== event.provider_refund_id || source.payment_id !== event.provider_payment_id ||
          !isReversalAmount(source)) disposition = "rejected";
      else if (source.status === "processed") {
        account = await this.recordReversal(event.provider_payment_id,event.provider_refund_id,source,"external_source_refund",alert);
        disposition = account ? "source_refund" : "waiting";
        if (!account && Date.now() - event.received_at.valueOf() >= recoveryWindowMs) {
          await this.openCase("unmatched_source_refund",event.provider_refund_id,null,alert);
          disposition = "quarantined";
        }
      } else disposition = "waiting";
    }
    if (disposition !== "waiting") await this.pool.query(
      "UPDATE webhook_events SET processed_at = clock_timestamp(),account_id = $2,disposition = $3 WHERE id = $1 AND processed_at IS NULL",
      [event.id,account,disposition]);
  }

  private async localPayment(payment: string) {
    return (await this.pool.query<LocalPayment>(`SELECT p.id,p.account_id,o.provider_order_id
      FROM payments p JOIN orders o ON (o.account_id,o.id) = (p.account_id,p.order_id)
      WHERE p.provider = 'razorpay' AND (p.merchant_id,p.environment,p.provider_payment_id) = ($1,$2,$3)`,
    [...this.scope,payment])).rows[0];
  }

  private async recordReversal(payment: string, reference: string, source: ProviderEntity,
    reason: "bank_reversal" | "external_source_refund", alert: () => void) {
    const local = await this.localPayment(payment);
    if (!local) return null;
    const { difference } = await transaction(this.pool,local.account_id,async db => {
      await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE",[local.account_id]);
      return this.postReversal(db,local,reference,source,reason);
    });
    if (difference) alert();
    return local.account_id;
  }

  private async postReversal(db: PoolClient, local: LocalPayment, reference: string, source: ProviderEntity,
    reason: "bank_reversal" | "external_source_refund") {
    const { rows: [posted] } = await db.query<{ reversal_gross_paise: string }>(`SELECT reversal_gross_paise FROM disputes WHERE
      (account_id,payment_id,provider_reversal_id) = ($1,$2,$3)`,[local.account_id,local.id,reference]);
    if (posted) {
      if (paise(posted.reversal_gross_paise) === source.amount) return { difference:false, failed:false };
      const difference = await db.query(`INSERT INTO payment_reconciliation_cases
        (merchant_id,environment,account_id,reason,source_reference)
        VALUES ($1,$2,$3,'reversal_amount_changed',$4) ON CONFLICT DO NOTHING`,
      [...this.scope,local.account_id,reference]);
      return { difference:Boolean(difference.rowCount), failed:true };
    }
    if (reason === "external_source_refund") {
      const known = await db.query(`SELECT 1 FROM refunds WHERE (account_id,payment_id,gross_paise) = ($1,$2,$3)
        AND state <> 'failed' AND (provider_refund_id = $5 OR (provider_refund_id IS NULL AND id::text = $4))`,
      [local.account_id,local.id,source.amount,typeof source.receipt === "string" ? source.receipt : null,reference]);
      if (known.rowCount) return { difference:false, failed:false };
    }
    await this.freeze(db,local.account_id,local.id,reason);
    const { rows: [lot] } = await db.query<{ available_paise: string }>(
      "SELECT available_paise FROM credit_lots WHERE (account_id,payment_id) = ($1,$2)",[local.account_id,local.id]);
    if (!lot) throw new Error("Missing original lot for source refund");
    const { rows: [history] } = await db.query<{ gross: string; net: string }>(`
      SELECT coalesce(sum(gross),0) AS gross,coalesce(sum(net),0) AS net FROM (
        SELECT gross_paise AS gross,net_paise AS net FROM refunds
          WHERE (account_id,payment_id) = ($1,$2) AND state = 'succeeded'
        UNION ALL
        SELECT reversal_gross_paise,amount_paise FROM disputes
          WHERE (account_id,payment_id) = ($1,$2) AND provider_reversal_id IS NOT NULL
      ) recorded`, [local.account_id,local.id]);
    // Round the cumulative reversal against the original pack, accounting
    // for entitlement already reversed by both refund paths.
    const gross = paise(history!.gross) + Number(source.amount);
    const grossDelta = Math.min(gross,11800) - Math.min(paise(history!.gross),11800);
    const net = Math.max(0,Math.floor((Math.min(gross,11800) * 100 + 59) / 118) - paise(history!.net));
    const shortfall = Math.max(0,net - paise(lot.available_paise));
    const insertReversal = async (unrecovered: number) => (await db.query<{ id: string }>(`INSERT INTO disputes
      (account_id,payment_id,provider_reversal_id,amount_paise,shortfall_paise,reason,reversal_gross_paise)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [local.account_id,local.id,reference,net,unrecovered,reason,source.amount])).rows[0]!.id;
    await db.query("SAVEPOINT post_source_reversal");
    let caseId = await insertReversal(shortfall);
    let move: string | null = null;
    let failed = false;
    try {
      if (shortfall < net) {
        const posted = await db.query<{ move: string }>("SELECT payment_post($1,'source_reversal',$2) AS move",[local.account_id,caseId]);
        move = posted.rows[0]!.move;
        await db.query("SET CONSTRAINTS ALL IMMEDIATE");
        await db.query("SET CONSTRAINTS ALL DEFERRED");
      }
    } catch (error) {
      if (!postingFailure(error)) throw error;
      await db.query("ROLLBACK TO SAVEPOINT post_source_reversal");
      caseId = await insertReversal(net);
      move = null;
      failed = true;
      await db.query(`INSERT INTO payment_reconciliation_cases
        (merchant_id,environment,account_id,reason,source_reference)
        VALUES ($1,$2,$3,'reversal_posting_failed',$4) ON CONFLICT DO NOTHING`,
      [...this.scope,local.account_id,reference]);
    }
    await db.query("RELEASE SAVEPOINT post_source_reversal");
    if (reason === "external_source_refund") {
      await this.billRefund(db,local.account_id,local.id,move,net,grossDelta - net,caseId);
    }
    return { difference:failed || shortfall > 0 || gross > 11800, failed:failed || gross > 11800 };
  }

  private async pollOrder(order: Order, providerOrder: ProviderEntity | undefined, alert: () => void) {
    const id = order.provider_order_id;
    if (!id) return "waiting";
    let result = "waiting";
    try {
      const authoritative = providerOrder ?? await this.provider.order(id);
      if (authoritative.id !== id || !this.matchesOrder(order,authoritative)) return "rejected";
      if (authoritative.status !== "paid") return "waiting";
      await this.pool.query(`UPDATE orders SET paid_observed_at = clock_timestamp()
        WHERE (account_id,id) = ($1,$2) AND state = 'created' AND paid_observed_at IS NULL`,[order.account_id,order.id]);
      for (const payment of await this.provider.payments(id)) {
        if (providerId(payment.id,"pay_")) {
          const status = await this.verifyPayment(order,authoritative,payment.id,payment);
          if (status === "rejected" && (isCapture(payment) || payment.status === "refunded")) {
            await this.openCase("capture_mismatch",payment.id,order.account_id,alert);
          }
          if (status === "funded") result = status;
        }
      }
      return result;
    } finally {
      if (result === "waiting" && order.state === "created") await this.openCase("paid_unfunded",order.id,order.account_id,alert);
    }
  }

  private async releaseRejectedRefund(refund: Refund, providerRefundId: string | null, alert: () => void) {
    const local = await this.localPayment(refund.provider_payment_id);
    if (!local || local.id !== refund.payment_id || local.account_id !== refund.account_id) {
      throw new Error("Missing payment for refund operation");
    }
    let payment: ProviderEntity;
    let history: ProviderEntity[];
    try {
      [payment,history] = await Promise.all([
        this.provider.payment(refund.provider_payment_id),
        this.provider.refunds(refund.provider_payment_id),
      ]);
    } catch {
      await this.openCase("refund_release_unreconciled",refund.id,refund.account_id,alert);
      return;
    }
    const processed = new Map<string,ProviderEntity>();
    let total = 0;
    let valid = payment.id === refund.provider_payment_id && payment.order_id === local.provider_order_id &&
      payment.amount === 11800 && payment.currency === "INR" && payment.method === "upi" &&
      (isCapture(payment) || payment.status === "refunded");
    for (const raw of history) {
      const item = object(raw);
      if (!providerId(item.id,"rfnd_") || item.payment_id !== refund.provider_payment_id ||
          !isReversalAmount(item) || !["processed","failed"].includes(String(item.status))) {
        valid = false;
        break;
      }
      if (item.status === "failed") continue;
      if (processed.has(item.id)) {
        valid = false;
        break;
      }
      processed.set(item.id,item);
      total += Number(item.amount);
    }
    valid &&= total <= 11800 && payment.amount_refunded === total &&
      (payment.status === "refunded" ? total === 11800 : total < 11800);
    if (valid) {
      const outcome = await transaction(this.pool,refund.account_id,async db => {
        await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE",[refund.account_id]);
        const { rows: operations } = await db.query<Refund>(`SELECT * FROM refunds
          WHERE (account_id,payment_id) = ($1,$2) AND state <> 'failed'`,[refund.account_id,refund.payment_id]);
        const stored = operations.find(item => item.id === refund.id);
        if (!stored || stored.state === "succeeded") return "released";
        if (stored.provider_refund_id && stored.provider_refund_id !== providerRefundId) return "unreconciled";
        if (stored.provider_reported_fully_refunded && total !== 11800) return "unreconciled";
        for (const operation of operations) {
          if (operation.state === "succeeded") {
            const item = processed.get(operation.provider_refund_id ?? "");
            if (item?.receipt !== operation.id || item.amount !== paise(operation.gross_paise)) return "unreconciled";
            processed.delete(operation.provider_refund_id!);
          } else if ([...processed.values()].some(item =>
            item.receipt === operation.id || item.id === operation.provider_refund_id)) return "unreconciled";
        }
        const { rows: reversals } = await db.query<{
          id: string; provider_reversal_id: string; reversal_gross_paise: string; shortfall_paise: string;
        }>(`SELECT id,provider_reversal_id,reversal_gross_paise,shortfall_paise FROM disputes
          WHERE (account_id,payment_id) = ($1,$2) AND reason = 'external_source_refund'
          ORDER BY created_at,id`,[refund.account_id,refund.payment_id]);
        for (const reversal of reversals) {
          const item = processed.get(reversal.provider_reversal_id);
          if (item?.amount !== paise(reversal.reversal_gross_paise)) return "unreconciled";
          processed.delete(reversal.provider_reversal_id);
        }
        await db.query("SAVEPOINT rejected_refund_release");
        await db.query("SELECT payment_post($1,'refund_release',$2)",[refund.account_id,refund.id]);
        for (const reversal of reversals) {
          if (paise(reversal.shortfall_paise) > 0) {
            await db.query("SELECT recover_source_refund_shortfall($1,$2,$3)",[refund.account_id,refund.id,reversal.id]);
          }
        }
        await db.query(`UPDATE refunds SET provider_refund_id = $2,state = 'failed',resolved_at = clock_timestamp()
          WHERE id = $1`,[refund.id,providerRefundId]);
        // The release and any newly discovered debits share the account lock and commit.
        let difference = false;
        for (const [id,item] of processed) {
          const reversal = await this.postReversal(db,local,id,item,"external_source_refund");
          if (reversal.failed) {
            await db.query("ROLLBACK TO SAVEPOINT rejected_refund_release");
            return "unreconciled";
          }
          difference ||= reversal.difference;
        }
        return difference ? "released_with_difference" : "released";
      }).catch(error => {
        if (!postingFailure(error)) throw error;
        return "unreconciled";
      });
      if (outcome !== "unreconciled") {
        if (outcome === "released_with_difference") alert();
        return;
      }
    }
    await this.openCase("refund_release_unreconciled",refund.id,refund.account_id,alert);
  }

  private async processRefund(refund: Refund, alert: () => void) {
    const payment = refund.provider_payment_id;
    let response: ProviderEntity | undefined;
    if (refund.provider_refund_id) {
      response = await this.provider.refundStatus(payment,refund.provider_refund_id);
    } else {
      await this.pool.query("UPDATE refunds SET state = 'pending' WHERE id = $1 AND state = 'requested'",[refund.id]);
      response = await this.provider.findRefund(payment,refund.id);
      if (!response && refund.provider_reported_fully_refunded) return this.releaseRejectedRefund(refund,null,alert);
      if (!response) {
        try {
          response = await this.provider.refund(payment,refund.id,paise(refund.gross_paise));
        } catch (error) {
          if (!(error instanceof RazorpayError && error.refundRejected)) throw error;
          if (error.paymentAlreadyRefunded) {
            // Persist the signal before another request or a worker restart can lose it.
            await this.pool.query(`UPDATE refunds SET provider_reported_fully_refunded = true
              WHERE id = $1 AND state IN ('requested','pending')`,[refund.id]);
            return this.releaseRejectedRefund(refund,null,alert);
          }
          response = await this.provider.findRefund(payment,refund.id);
        }
      }
    }
    if (response && (!providerId(response.id,"rfnd_") || response.payment_id !== payment || response.receipt !== refund.id ||
        response.amount !== paise(refund.gross_paise) || response.currency !== "INR" ||
        (refund.provider_refund_id && response.id !== refund.provider_refund_id))) {
      throw new Error("Razorpay refund does not match the durable operation");
    }
    const providerRefundId = typeof response?.id === "string" ? response.id : null;
    const state = response?.status === "processed" ? "succeeded" : !response || response.status === "failed" ? "failed" : "pending";
    if (state === "failed") return this.releaseRejectedRefund(refund,providerRefundId,alert);
    await transaction(this.pool,refund.account_id,async db => {
      await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [refund.account_id]);
      const { rows: [stored] } = await db.query<Refund>("SELECT * FROM refunds WHERE (account_id,id) = ($1,$2)", [refund.account_id,refund.id]);
      if (!stored || !["requested","pending"].includes(stored.state)) return;
      if (stored.provider_refund_id && stored.provider_refund_id !== providerRefundId) throw new Error("Conflicting refund references");
      if (state === "succeeded") {
        const { rows: [posted] } = await db.query<{ move: string }>("SELECT payment_post($1,'refund_settle',$2) AS move",
          [refund.account_id,refund.id]);
        await this.billRefund(db,refund.account_id,refund.payment_id,posted!.move,paise(refund.net_paise),paise(refund.tax_paise));
      }
      await db.query(`UPDATE refunds SET provider_refund_id = $2,state = $3,
        resolved_at = CASE WHEN $3 = 'pending' THEN NULL ELSE clock_timestamp() END WHERE id = $1`,
      [refund.id,providerRefundId,state]);
    });
  }

  private async claim<T extends QueryResultRow>(table: "orders" | "refunds" | "webhook_events", eligible: string, columns: string): Promise<T[]> {
    const { rows } = await this.pool.query<T>(`UPDATE ${table} w SET next_check_at = clock_timestamp() + interval '5 minutes'
      WHERE id IN (SELECT id FROM ${table} WHERE ${scoped} AND ${eligible} AND next_check_at <= clock_timestamp()
        ORDER BY next_check_at,id LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING ${columns}`, this.scope);
    return rows;
  }

  async tick(onError: () => void, onDifference: () => void = onError) {
    const events = await this.claim<Event>("webhook_events","processed_at IS NULL","w.*");
    const orders = await this.claim<Order>("orders","state IN ('pending','created')","w.*");
    const refunds = await this.claim<Refund>("refunds","state IN ('requested','pending')",
      "w.*,(SELECT provider_payment_id FROM payments WHERE (account_id,id) = (w.account_id,w.payment_id)) AS provider_payment_id");
    await Promise.all([
      ...events.map(event => this.processEvent(event,onDifference).catch(onError)),
      ...orders.map(order => (order.state === "pending" ? this.dispatchOrder(order.id) : this.pollOrder(order,undefined,onDifference)).catch(onError)),
      ...refunds.map(refund => this.processRefund(refund,onDifference).catch(onError)),
    ]);
  }

  async reconcile(settlementGraceHours: number, onDifference: () => void) {
    const unmatched = await this.pool.query(`INSERT INTO payment_reconciliation_cases
      (merchant_id,environment,reason,source_reference)
      SELECT b.merchant_id,b.environment,'orphan_bank_receipt',b.bank_reference
      FROM bank_settlement_receipts b
      WHERE b.provider = 'razorpay' AND (b.merchant_id,b.environment) = ($1,$2)
        AND b.value_date < ((statement_timestamp() - make_interval(hours => $3)) AT TIME ZONE 'Asia/Kolkata')::date
        AND NOT EXISTS (SELECT 1 FROM settlement_lines s WHERE
          (s.provider,s.merchant_id,s.environment,s.bank_reference) = (b.provider,b.merchant_id,b.environment,b.bank_reference))
      ON CONFLICT DO NOTHING`,[...this.scope,settlementGraceHours]);
    if (unmatched.rowCount) onDifference();
    const { rows } = await this.pool.query<{ id: string }>(`SELECT a.id FROM accounts a WHERE NOT EXISTS (
      SELECT 1 FROM reconciliation_checks c WHERE c.account_id = a.id AND (c.merchant_id,c.environment) = ($1,$2)
        AND c.ist_date = (statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date
    ) ORDER BY a.id LIMIT 100`,this.scope);
    for (const { id } of rows) {
      const difference = await transaction(this.pool,id,async db => {
        await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE",[id]);
        const { rows: [check] } = await db.query<{ difference: boolean }>(`INSERT INTO reconciliation_checks
          (account_id,merchant_id,environment,ist_date,reasons)
          SELECT $1,$2,$3,(statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date,
            ARRAY(SELECT local_reconciliation($1,$2,$3,statement_timestamp() - make_interval(hours => $4)))
          ON CONFLICT DO NOTHING RETURNING cardinality(reasons) > 0 AS difference`,[id,...this.scope,settlementGraceHours]);
        if (!check?.difference) return false;
        await this.freeze(db,id,id,"reconciliation_difference");
        return true;
      });
      if (difference) onDifference();
    }
  }
}
