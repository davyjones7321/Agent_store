import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createContractAjv, GST_INVOICE_TOOL_ID, gstInvoiceInputSchemaV1, gstInvoiceResultSchemaV1, MCP_PROTOCOL_REVISION,
  MCP_TOOL_NAMES, mcpToolsV1, restSchemasV1, validateRunReceiptV1,
} from "@agent-store/shared";
import { createApp } from "../dist/app.js";
import { Coordinator } from "../dist/coordinator.js";
import { ApiError, keyDigest, transaction } from "../dist/db.js";
import { Payments } from "../dist/payments.js";
import { razorpayClient } from "../dist/razorpay.js";
import { MeteringService } from "../dist/service.js";
import { TransientUploads } from "../dist/uploads.js";
import { createInvoiceVerifier, createInvoiceWorkerDispatch } from "../dist/invoice-worker.js";
import { verify, workerFixture } from "./fixtures/invoice-adapter.mjs";
import { fixturePdf, fixtureThreePagePdf, invoice } from "./fixtures/invoice.mjs";

const admin = new pg.Pool();
const secrets = { apiKey: randomBytes(32), request: randomBytes(32), encryption: randomBytes(32) };
const api = new pg.Pool({ options: "-c role=agent_store_api", max: 16 });
const coordinatorDb = new pg.Pool({ options: "-c role=agent_store_coordinator" });
const limits = { admissionsPerMinute: 200, pollsPerMinute: 200, openPerKey: 200, openPerAccount: 200 };
const faults = [];
const tempRoot = await realpath(tmpdir());
const uploadRoot = await mkdtemp(join(tempRoot, "agent-store-uploads-"));
const generation = randomUUID();
const uploads = await TransientUploads.open(uploadRoot, generation);
const app = createApp(new MeteringService(api, secrets, uploads, true, limits), { onError: id => faults.push(id) });
const coordinator = new Coordinator(coordinatorDb, secrets.encryption, uploads, async (lease, result, signal) =>
  verify(await coordinator.readInvoice(lease), result, signal));
const ajv = createContractAjv();
const mcpReceipt = ajv.compile(mcpToolsV1.call_tool.outputSchema);
const usagePage = ajv.compile(restSchemasV1.usage);

before(async () => {
  await admin.query("UPDATE tool_versions SET admission_enabled = true WHERE tool_id = $1", [GST_INVOICE_TOOL_ID]);
  assert.equal((await api.query("SELECT current_user")).rows[0].current_user, "agent_store_api");
  assert.equal((await coordinatorDb.query("SELECT current_user")).rows[0].current_user, "agent_store_coordinator");
});
async function removeTemp(directory) {
  assert.equal(dirname(await realpath(directory)), tempRoot);
  await rm(directory, { recursive: true, force: true });
}

after(async () => {
  await Promise.all([api.end(), coordinatorDb.end(), admin.end()]);
  await removeTemp(uploadRoot);
  assert.deepEqual(faults, [], "Unexpected server faults");
});

async function issue(account, { scopes = ["uploads:write", "tools:run", "runs:read", "balance:read", "usage:read"],
  allowed = [GST_INVOICE_TOOL_ID], callCap = 1250, dailyCap = 5000 } = {}) {
  const prefix = randomBytes(8).toString("hex");
  const token = prefix + "." + randomBytes(32).toString("base64url");
  const { rows: [row] } = await admin.query(`
    INSERT INTO api_keys (account_id,public_prefix,secret_hmac,scopes,allowed_tool_ids,call_cap_paise,daily_cap_paise)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [account, prefix, keyDigest(secrets.apiKey, token), scopes, allowed, callCap, dailyCap]);
  return { account, key: row.id, token };
}

async function fundFixture(db, account) {
  const { rows: [order] } = await db.query(`
      INSERT INTO orders (account_id,owner_subject,request_key,request_hmac,pack_version,net_paise,tax_paise,gross_paise,
        tax_snapshot,billing_snapshot_ciphertext,currency,state,provider,merchant_id,environment,merchant_order_id)
      VALUES ($1,'fixture-owner',gen_random_uuid(),$2,'usage_100_v1',10000,1800,11800,'{}',$3,'INR',
        'created','razorpay','fixture','test',gen_random_uuid()::text) RETURNING id`,
      [account, randomBytes(32), randomBytes(32)]);
  const { rows: [payment] } = await db.query(`
      INSERT INTO payments (account_id,order_id,provider,merchant_id,environment,provider_payment_id,
        amount_paise,currency,provider_status,captured_at)
      VALUES ($1,$2,'razorpay','fixture','test',gen_random_uuid()::text,11800,'INR','captured',clock_timestamp())
      RETURNING id`, [account, order.id]);
  await db.query("SELECT fund_purchase($1,$2)", [account, payment.id]);
  return payment.id;
}

async function tenant(available = 10000, policy, cap = 5000) {
  const account = randomUUID();
  await transaction(admin,account,async db => {
    await db.query("INSERT INTO accounts (id,legal_name,billing_state,daily_cap_paise) VALUES ($1,'Fabricated tenant','27',$2)", [account, cap]);
    await db.query("INSERT INTO members VALUES ($1,'fixture-owner','owner')", [account]);
    const payment = await fundFixture(db,account);
    if (available < 10000) {
      const net = 10000 - available;
      const tax = Math.round(net * 1800 / 10000);
      const { rows: [refund] } = await db.query(`
        INSERT INTO refunds (account_id,lot_id,payment_id,operation_id,provider,merchant_id,environment,net_paise,
          tax_paise,gross_paise,reason,state)
        SELECT account_id,id,payment_id,gen_random_uuid(),'razorpay','fixture','test',$3,$4,$5,'fabricated','pending'
        FROM credit_lots WHERE (account_id,payment_id) = ($1,$2) RETURNING id`, [account, payment, net, tax, net + tax]);
      await db.query("SELECT post_credit_move($1,'refund_reserve',$2,$3)", [account, refund.id, net]);
      await db.query("UPDATE refunds SET state = 'succeeded',provider_refund_id = id::text,resolved_at = clock_timestamp() WHERE id = $1", [refund.id]);
      await db.query("SELECT post_credit_move($1,'refund_settle',$2,$3)", [account, refund.id, net]);
    }
  });
  return issue(account, policy);
}

const auth = owner => ({ Authorization: "Bearer " + owner.token });
async function request(owner, path, options = {}, frontend = app) {
  const response = await frontend.request(path, { ...options, headers: { ...auth(owner), ...options.headers } });
  return { status: response.status, headers: response.headers, body: await response.json() };
}
async function upload(owner, frontend = app, bytes = fixturePdf, media = "application/pdf") {
  const response = await request(owner, "/v1/uploads", {
    method: "POST", headers: { "Content-Type": media }, body: bytes,
  }, frontend);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(ajv.compile(restSchemasV1.uploadReceipt)(response.body), true);
  return response.body.upload_id;
}
const command = (uploadId, pages = 1) => ({
  version: 1, max_price_paise: 250 * pages, payload: { upload_id: uploadId, max_pages: pages },
});
const submit = (owner, body, key = randomUUID(), frontend = app) => request(owner, "/v1/run/" + GST_INVOICE_TOOL_ID, {
  method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body),
}, frontend);
const status = (owner, id) => request(owner, "/v1/runs/" + id);
const balance = async owner => {
  const response = await request(owner, "/v1/balance");
  assert.equal(response.status, 200);
  return response.body;
};
const mcpSubmit = (client, cmd, key) => client.callTool({
  name: "call_tool", arguments: { ...cmd, op: "submit", tool_id: GST_INVOICE_TOOL_ID, idempotency_key: key },
});
const mcpStatus = (client, id) => client.callTool({ name: "call_tool", arguments: { op: "status", run_id: id } });

test("owner purchase, verified capture and source refund share one ledger with invoice admissions", async t => {
  const paymentDb = new pg.Pool({ options:"-c role=agent_store_payments" });
  t.after(() => paymentDb.end());
  const ownerId = randomUUID();
  const other = randomUUID();
  const subject = "fabricated-" + ownerId;
  await admin.query("INSERT INTO accounts (id,legal_name,billing_state) VALUES ($1,'Buyer A','27'),($2,'Buyer B','29')",[ownerId,other]);
  await admin.query("INSERT INTO members VALUES ($1,$3,'owner'),($2,'other-owner','owner')",[ownerId,other,subject]);
  const merchant = "acc_" + randomBytes(8).toString("hex");
  let orderRef = "order_fixture";
  let paymentRef = "pay_fixture";
  const signed = ["new-fixture-secret","previous-fixture-secret"];
  let upstreamOrder;
  let checkoutRequests = 0;
  let capture = "created";
  let refundedAmount = 0;
  let paymentListVisible = true;
  let paymentListErrors = 0;
  const refundAttempts = [];
  const externalRefunds = new Map();
  let rejectRefund = "";
  let refundLookups = 0;
  let dispute;
  const payment = (id = paymentRef) => ({
    id,order_id:id === "pay_missing_order" ? null : id === "pay_unmatched" ? "order_unmatched" : orderRef,
    amount:id === "pay_wrong" ? 11799 : 11800,currency:"INR",method:"upi",
    status:capture,captured:capture === "captured",amount_refunded:refundedAmount,
  });
  const provider = razorpayClient({ merchant,environment:"test",keyId:"rzp_test_fixture",webhookSecrets:signed },
    "fabricated-processor-secret",async (url,options) => {
    const path = new URL(url);
    const headers = new Headers(options.headers);
    const body = options.body && JSON.parse(options.body);
    assert.equal(path.origin,"https://api.razorpay.com");
    assert.equal(headers.get("authorization"),"Basic " + Buffer.from("rzp_test_fixture:fabricated-processor-secret").toString("base64"));
    if (options.method === "POST" && path.pathname === "/v1/orders") {
      checkoutRequests++;
      assert.deepEqual(body,{ receipt:body.receipt,amount:11800,currency:"INR",partial_payment:false,
        notes:{ agent_store:body.notes.agent_store } });
      upstreamOrder = { id:orderRef,...body,status:"created" };
      return Response.json(upstreamOrder);
    }
    if (options.method === "GET" && path.pathname === "/v1/orders")
      return Response.json({ items:path.searchParams.get("receipt") === upstreamOrder?.receipt ? [upstreamOrder] : [] });
    if (options.method === "GET" && path.pathname === "/v1/orders/order_unmatched")
      return Response.json({ id:"order_unmatched",receipt:"foreign-order",status:"paid",amount:11800,currency:"INR" });
    if (options.method === "GET" && path.pathname === "/v1/orders/" + orderRef) return Response.json(upstreamOrder);
    if (options.method === "GET" && path.pathname === "/v1/orders/" + orderRef + "/payments") {
      if (paymentListErrors > 0) {
        paymentListErrors--;
        return Response.json({ error:{ code:"SERVER_ERROR" } },{ status:503 });
      }
      return Response.json({ items:paymentListVisible ? [payment()] : [] });
    }
    if (options.method === "GET" && /^\/v1\/payments\/pay_\w+\/refunds\/rfnd_\w+$/.test(path.pathname)) {
      const [, , , sourcePayment, , sourceRefund] = path.pathname.split("/");
      const refund = externalRefunds.get(sourceRefund);
      assert.equal(refund?.payment_id,sourcePayment);
      return Response.json(refund);
    }
    if (options.method === "GET" && path.pathname === "/v1/disputes/" + dispute?.id) return Response.json(dispute);
    if (options.method === "GET" && /^\/v1\/payments\/pay_\w+$/.test(path.pathname))
      return Response.json(payment(path.pathname.split("/").at(-1)));
    if (options.method === "GET" && path.pathname === "/v1/payments/" + paymentRef + "/refunds") {
      refundLookups++;
      assert.equal(path.search,"?count=100&skip=0");
      return Response.json({ items:[...externalRefunds.values()].filter(refund => refund.payment_id === paymentRef) });
    }
    if (options.method === "POST" && path.pathname === "/v1/payments/" + paymentRef + "/refund") {
      assert.equal(headers.get("x-refund-idempotency"),body.receipt);
      assert.equal(headers.get("content-type"),"application/json");
      assert.deepEqual(body,{ amount:body.amount,speed:"normal",receipt:body.receipt });
      if (rejectRefund) return Response.json({ error:{ code:"BAD_REQUEST_ERROR",
        description:rejectRefund } },{ status:400 });
      refundAttempts.push({ source:paymentRef,operation:body.receipt,gross:body.amount });
      if (refundAttempts.length === 1) throw Error("simulated lost provider reply");
      return Response.json({ id:"rfnd_" + body.receipt.replaceAll("-",""),payment_id:paymentRef,receipt:body.receipt,amount:body.amount,
        currency:"INR",status:"processed" });
    }
    assert.fail("Unexpected Razorpay fixture request " + path.pathname);
  });
  const payments = new Payments(paymentDb,provider,secrets.request,"27");
  const owner = {
    session(req) {
      if (req.headers.get("cookie") !== "fixture=owner") throw new ApiError(401,"invalid_owner_session","Owner sign-in required.");
      return { sub:subject,csrf:"fixture-csrf",exp:Date.now() / 1000 + 300,authTime:Date.now() / 1000 };
    },
    checkCsrf(req,value) {
      if (req.headers.get("origin") !== "https://fixture.invalid" || req.headers.get("x-csrf-token") !== value.csrf)
        throw new ApiError(403,"invalid_csrf","CSRF test");
    },
  };
  const frontend = createApp(new MeteringService(api,secrets,uploads,true,limits),{
    owner,payments,onError:id => faults.push(id),
  });
  function ownerRequest(path,method = "GET",body,key,account = ownerId,csrf = true) {
    return frontend.request(path,{
      method,headers:{ cookie:"fixture=owner",origin:"https://fixture.invalid","x-account-id":account,
        ...(csrf && { "x-csrf-token":"fixture-csrf" }),...(key && { "idempotency-key":key }),
        ...(body && { "content-type":"application/json" }) },
      ...(body && { body:JSON.stringify(body) }),
    });
  }
  const pack = { pack:"usage_100_v1" };
  assert.equal((await ownerRequest("/v1/orders","POST",pack,randomUUID(),ownerId,false)).status,403);
  assert.equal((await ownerRequest("/v1/orders","POST",pack,randomUUID(),other)).status,404);
  const purchase = randomUUID();
  const ordered = await ownerRequest("/v1/orders","POST",pack,purchase);
  assert.equal(ordered.status,201,await ordered.clone().text());
  const order = await ordered.json();
  assert.equal(ajv.compile(restSchemasV1.order)(order),true);
  assert.equal(order.checkout_reference,orderRef);
  assert.deepEqual([order.net_paise,order.tax_paise,order.gross_paise],[10000,1800,11800]);
  assert.equal((await ownerRequest("/v1/orders","POST",pack,purchase)).status,200);
  assert.equal(checkoutRequests,1);
  assert.equal((await ownerRequest("/v1/orders/" + order.order_id,"GET",undefined,undefined,other)).status,404);
  const created = await ownerRequest("/v1/keys","POST",{
    scopes:["uploads:write","tools:run","runs:read","balance:read","usage:read"],
    allowed_tool_ids:[GST_INVOICE_TOOL_ID],call_cap_paise:1250,daily_cap_paise:2000,
  });
  assert.equal(created.status,201,await created.clone().text());
  const issued = await created.json();
  assert.equal(ajv.compile(restSchemasV1.keyIssued)(issued),true);
  assert.equal((await (await ownerRequest("/v1/keys")).text()).includes(issued.secret),false);
  const machine = { account:ownerId,key:issued.key_id,token:issued.secret };
  assert.equal((await balance(machine)).available_paise,0,"Checkout does not fund from the browser");
  assert.equal((await request(machine,"/v1/orders/" + order.order_id,{},frontend)).status,401);

  async function webhook(event,id,{ who = merchant,secret = signed[0],pay = paymentRef,tamper = false,disputeId,refundId,
    reportedOrder = orderRef } = {}) {
    let payload = { payment:{ entity:{ id:pay,order_id:reportedOrder } } };
    if (disputeId) payload = { dispute:{ entity:{ id:disputeId,payment_id:pay } } };
    if (refundId) payload = { refund:{ entity:{ id:refundId,payment_id:pay } } };
    const raw = JSON.stringify({ account_id:who,event,payload },null,2);
    const signature = createHmac("sha256",secret).update(raw).digest("hex");
    return frontend.request("/webhooks/razorpay",{ method:"POST",body:tamper ? raw.trimEnd() + "\n" : raw,
      headers:{ "x-razorpay-signature":signature,"x-razorpay-event-id":id } });
  }
  const event = randomUUID();
  assert.equal((await webhook("payment.captured",event,{ tamper:true })).status,401);
  assert.equal((await webhook("payment.captured",event,{ who:"acc_other" })).status,400);
  assert.equal((await webhook("payment.authorized",event,{ secret:signed[1] })).status,204);
  assert.equal((await webhook("payment.authorized",event)).status,204);
  assert.equal((await webhook("payment.captured",event)).status,409);
  const failures = [];
  const alerts = [];
  await payments.tick(() => failures.push("tick"));
  assert.equal((await balance(machine)).available_paise,0);
  capture = "captured";
  const missingOrder = { pay:"pay_missing_order",reportedOrder:null };
  const missingOrderEvent = randomUUID();
  for (const id of [missingOrderEvent,missingOrderEvent,randomUUID()]) {
    assert.equal((await webhook("payment.captured",id,missingOrder)).status,204);
  }
  await payments.tick(() => failures.push("tick"),() => alerts.push("missing_order"));
  assert.equal((await balance(machine)).available_paise,0);
  assert.deepEqual(alerts,["missing_order"]);
  assert.deepEqual((await admin.query(`SELECT account_id,reason,source_reference FROM payment_reconciliation_cases
    WHERE merchant_id = $1`,[merchant])).rows,[{ account_id:null,reason:"capture_order_missing",source_reference:"pay_missing_order" }]);
  assert.deepEqual((await admin.query(`SELECT disposition FROM webhook_events WHERE provider_payment_id = 'pay_missing_order'`)).rows,
    [{ disposition:"quarantined" },{ disposition:"quarantined" }]);
  assert.equal((await admin.query("SELECT 1 FROM credit_lots WHERE account_id = $1",[ownerId])).rowCount,0);
  await admin.query("UPDATE orders SET provider_order_id = NULL,state = 'pending' WHERE id = $1",[order.order_id]);
  assert.equal((await webhook("payment.captured",randomUUID())).status,204);
  assert.equal((await webhook("payment.authorized",randomUUID())).status,204);
  await Promise.all([payments.tick(() => failures.push("tick")),payments.tick(() => failures.push("tick"))]);
  assert.deepEqual(failures,[]);
  assert.equal((await balance(machine)).available_paise,10000);
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM credit_lots WHERE account_id=$1",[ownerId])).rows[0].count,1);
  const fundedOrder = await (await ownerRequest("/v1/orders/" + order.order_id)).json();
  assert.equal(ajv.compile(restSchemasV1.order)(fundedOrder),true);
  assert.ok(fundedOrder.billing_document_id);

  const run = await submit(machine,command(await upload(machine)));
  assert.equal(run.status,202);
  const capped = await ownerRequest("/v1/account/spend-policy","PATCH",{ daily_cap_paise:0 });
  assert.equal(capped.status,200,await capped.clone().text());
  assert.equal((await capped.json()).daily_cap_paise,0);
  const keyed = await ownerRequest("/v1/keys/" + issued.key_id,"PATCH",{ daily_cap_paise:1250 });
  assert.equal(keyed.status,200,await keyed.clone().text());
  assert.equal((await keyed.json()).daily_cap_paise,1250);
  assert.equal(await coordinator.complete(await coordinator.claim(),{ outcome:"accepted",result:invoice() }),"settled");
  assert.equal((await ownerRequest("/v1/account/spend-policy","PATCH",{ daily_cap_paise:5000 })).status,200);
  assert.equal((await status(machine,run.body.run_id)).body.charged_paise,250);
  assert.equal((await ownerRequest("/v1/runs/" + run.body.run_id)).status,200);
  assert.equal((await ownerRequest("/v1/usage?format=csv")).headers.get("content-type"),"text/csv; charset=utf-8");
  assert.equal((await ownerRequest("/v1/usage?cursor=" + run.body.run_id,"GET",undefined,undefined,other)).status,404);
  const disputePath = "/v1/runs/" + run.body.run_id + "/disputes";
  assert.equal((await ownerRequest(disputePath,"POST",{ invoice:"sample" })).status,400);
  assert.equal((await ownerRequest(disputePath,"POST",undefined,undefined,ownerId,false)).status,403);
  assert.equal((await ownerRequest(disputePath,"POST",undefined,undefined,other)).status,404);
  const reported = await ownerRequest(disputePath,"POST");
  assert.equal(reported.status,202);
  const caseId = (await reported.json()).case_id;
  assert.deepEqual(await (await ownerRequest(disputePath,"POST")).json(),{ case_id:caseId });
  assert.deepEqual((await admin.query("SELECT amount_paise,run_id,reason FROM disputes WHERE id = $1",[caseId])).rows,
    [{ amount_paise:"250",run_id:run.body.run_id,reason:"owner_charge_dispute" }]);

  const deletedUpload = await upload(machine);
  const deletedRun = await submit(machine,command(deletedUpload,2));
  const claimed = await coordinator.claim();
  assert.equal(claimed.run_id,deletedRun.body.run_id);
  assert.equal((await ownerRequest("/v1/uploads/" + deletedUpload,"DELETE")).status,202);
  assert.equal(await coordinator.complete(claimed,{ outcome:"accepted",result:invoice() }),"stale");
  await coordinator.sweepOnce();
  assert.equal(await coordinator.readInvoice(claimed),null);
  assert.ok((await admin.query("SELECT purged_at FROM uploads WHERE id = $1",[deletedUpload])).rows[0].purged_at);
  await coordinator.sweepOnce();
  const deleted = await (await ownerRequest("/v1/runs/" + claimed.run_id)).json();
  assert.deepEqual([deleted.outcome,deleted.charged_paise,deleted.released_paise,deleted.reason_codes],
    ["cancelled",0,500,["input_deleted"]]);

  const retiring = await issue(ownerId,{ dailyCap:250 });
  const replacement = command(await upload(machine));
  assert.equal((await ownerRequest("/v1/account/spend-policy","PATCH",{ daily_cap_paise:500 })).status,200);
  const retiringRun = await submit(retiring,command(await upload(retiring)));
  assert.equal(retiringRun.status,202);
  const retiringLease = await coordinator.claim();
  assert.equal(retiringLease.run_id,retiringRun.body.run_id);
  assert.equal((await balance(machine)).account_remaining_today_paise,0);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await ownerRequest("/v1/keys/" + retiring.key,"DELETE")).status,204);
  }
  const reusable = await balance(machine);
  assert.deepEqual([reusable.available_paise,reusable.reserved_paise,reusable.account_remaining_today_paise],[9750,0,250]);
  assert.deepEqual((await admin.query(`SELECT scope_type,reserved_paise FROM spend_days
    WHERE account_id = $1 AND (scope_type = 'account' OR key_id = $2) ORDER BY scope_type`,[ownerId,retiring.key])).rows,
  [{ scope_type:"account",reserved_paise:"0" },{ scope_type:"key",reserved_paise:"0" }]);
  assert.equal(await coordinator.complete(retiringLease,{ outcome:"accepted",result:invoice() }),"stale");
  assert.equal((await submit(machine,replacement)).status,202);
  assert.equal(await coordinator.complete(await coordinator.claim(),{ outcome:"cancelled",reason_codes:[] }),"settled");
  assert.equal((await ownerRequest("/v1/account/spend-policy","PATCH",{ daily_cap_paise:5000 })).status,200);

  const refundPath = "/v1/orders/" + order.order_id + "/refund-requests";
  rejectRefund = "Partial refund is currently not supported for this payment method.";
  const rejected = await (await ownerRequest(refundPath,"POST",{ net_paise:100,reason:"unused_credit" },randomUUID())).json();
  const beforeLookups = refundLookups;
  await payments.tick(() => failures.push("tick"));
  assert.equal(refundLookups - beforeLookups,3,"A rejection must be reconciled before release");
  assert.equal((await balance(machine)).refund_pending_paise,0);
  assert.equal((await balance(machine)).available_paise,9750);
  await payments.tick(() => failures.push("tick"));
  assert.deepEqual((await admin.query(`SELECT r.state,(SELECT count(*)::int FROM credit_moves m
    WHERE m.refund_id = r.id AND event_type = 'refund_release') AS releases FROM refunds r WHERE id = $1`,
  [rejected.case_id])).rows,[{ state:"failed",releases:1 }]);
  rejectRefund = "";
  const refundKey = randomUUID();
  const refundBody = { net_paise:9750,reason:"unused_credit" };
  const competing = command(await upload(machine));
  const [refund,spend] = await Promise.all([
    ownerRequest(refundPath,"POST",refundBody,refundKey),submit(machine,competing),
  ]);
  assert.ok(refund.status === 202 && spend.status === 402 || refund.status === 409 && spend.status === 202,
    JSON.stringify({ refund:await refund.clone().text(),spend }));
  if (spend.status === 202) {
    assert.equal(await coordinator.complete(await coordinator.claim(),{ outcome:"cancelled",reason_codes:[] }),"settled");
  }
  const reservation = await ownerRequest(refundPath,"POST",refundBody,refundKey);
  assert.equal(reservation.status,202,await reservation.clone().text());
  assert.equal((await ownerRequest(refundPath,"POST",{ net_paise:1,reason:"unused_credit" },refundKey)).status,409);
  const refundCase = await reservation.json();
  assert.equal(ajv.compile(restSchemasV1.caseReceipt)(refundCase),true);
  assert.equal((await balance(machine)).refund_pending_paise,9750);
  await payments.tick(() => failures.push("ambiguous"));
  assert.equal((await balance(machine)).refund_pending_paise,9750);
  assert.equal((await admin.query("SELECT state FROM refunds WHERE id = $1",[refundCase.case_id])).rows[0].state,"pending");
  await admin.query("UPDATE refunds SET next_check_at = now() WHERE id = $1",[refundCase.case_id]);
  await payments.tick(() => failures.push("tick"));
  assert.deepEqual(failures,["ambiguous"]);
  assert.deepEqual(refundAttempts,Array(2).fill({ source:paymentRef,operation:refundCase.case_id,gross:11505 }));
  assert.equal((await balance(machine)).refund_pending_paise,0);
  assert.equal((await balance(machine)).available_paise,0);
  const document = (await admin.query("SELECT * FROM billing_docs WHERE account_id = $1 AND document_type = 'source_refund'",[ownerId])).rows[0];
  assert.ok(document.original_document_id);
  assert.equal(document.taxable_paise,"-9750");
  assert.equal(Number(document.cgst_paise) + Number(document.sgst_paise),-1755);

  const mismatches = await paymentDb.query("SELECT local_reconciliation($1,$2,'test',now() - interval '3 days')",[ownerId,merchant]);
  assert.equal(mismatches.rowCount,0);
  await admin.query(`INSERT INTO settlement_lines
    (account_id,provider,merchant_id,environment,provider_line_id,batch_id,payment_id,refund_id,gross_paise,fee_paise,tax_paise,net_paise,bank_reference)
    SELECT p.account_id,p.provider,p.merchant_id,p.environment,'capture-line','fixture-settlement',p.id,NULL,
      11800,236,42,11522,'fabricated-utr' FROM payments p WHERE p.account_id = $1
    UNION ALL
    SELECT r.account_id,r.provider,r.merchant_id,r.environment,'refund-line','fixture-settlement',r.payment_id,r.id,
      -11505,0,0,-11505,'fabricated-utr' FROM refunds r WHERE r.account_id = $1 AND r.state = 'succeeded'`,[ownerId]);
  await admin.query("INSERT INTO bank_settlement_receipts VALUES ('razorpay',$1,'test','fabricated-utr',18,current_date)",[merchant]);
  const bankMismatch = await paymentDb.query("SELECT local_reconciliation($1,$2,'test',now() - interval '3 days') AS reason",[ownerId,merchant]);
  assert.deepEqual(bankMismatch.rows,[{ reason:"bank_settlement" }]);
  await admin.query("UPDATE bank_settlement_receipts SET amount_paise = 17 WHERE merchant_id = $1",[merchant]);
  assert.equal((await paymentDb.query("SELECT local_reconciliation($1,$2,'test',now() - interval '3 days')",[ownerId,merchant])).rowCount,0);

  await admin.query("INSERT INTO members VALUES ($1,$2,'owner')",[other,subject]);
  orderRef = "order_reversal";
  paymentRef = "pay_reversal";
  const second = await ownerRequest("/v1/orders","POST",pack,randomUUID(),other);
  assert.equal(second.status,201,await second.clone().text());
  const secondOwner = await issue(other);
  assert.equal((await webhook("payment.captured",randomUUID())).status,204);
  await payments.tick(() => failures.push("tick"));
  assert.equal((await balance(secondOwner)).available_paise,10000);

  const unmatchedEvent = randomUUID();
  assert.equal((await webhook("payment.captured",unmatchedEvent,{ pay:"pay_unmatched" })).status,204);
  await payments.tick(() => failures.push("tick"));
  assert.equal((await admin.query("SELECT processed_at FROM webhook_events WHERE provider_event_id = $1",[unmatchedEvent])).rows[0].processed_at,null);
  await admin.query(`UPDATE webhook_events SET received_at = now() - interval '2 days',next_check_at = now()
    WHERE provider_event_id = $1`,[unmatchedEvent]);
  await payments.tick(() => failures.push("tick"),() => alerts.push("unmatched"));
  assert.deepEqual((await admin.query(`SELECT account_id,source_reference FROM payment_reconciliation_cases
    WHERE merchant_id = $1 AND reason = 'unmatched_capture'`,[merchant])).rows,[{ account_id:null,source_reference:"pay_unmatched" }]);
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM payments WHERE merchant_id = $1",[merchant])).rows[0].count,2);

  const mismatchedOwner = await tenant();
  await admin.query("INSERT INTO members VALUES ($1,$2,'owner')",[mismatchedOwner.account,subject]);
  orderRef = "order_wrong_amount";
  const mismatchOrder = await ownerRequest("/v1/orders","POST",pack,randomUUID(),mismatchedOwner.account);
  assert.equal(mismatchOrder.status,201,await mismatchOrder.clone().text());
  const blockedCommand = command(await upload(mismatchedOwner));
  const held = await submit(mismatchedOwner,command(await upload(mismatchedOwner)));
  assert.equal(held.status,202);
  const mismatchLease = await coordinator.claim();
  assert.equal(mismatchLease.run_id,held.body.run_id);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await webhook("payment.captured",randomUUID(),{ pay:"pay_wrong" })).status,204);
  }
  await payments.tick(() => failures.push("tick"),() => alerts.push("capture"));
  assert.deepEqual((await admin.query(`SELECT account_id,source_reference FROM payment_reconciliation_cases
    WHERE merchant_id = $1 AND reason = 'capture_mismatch'`,[merchant])).rows,
  [{ account_id:mismatchedOwner.account,source_reference:"pay_wrong" }]);
  assert.equal((await admin.query("SELECT status FROM accounts WHERE id = $1",[mismatchedOwner.account])).rows[0].status,"frozen");
  assert.equal((await balance(mismatchedOwner)).reserved_paise,0);
  assert.equal((await balance(mismatchedOwner)).available_paise,10000);
  const released = (await status(mismatchedOwner,held.body.run_id)).body;
  assert.deepEqual([released.outcome,released.charged_paise,released.released_paise],["cancelled",0,250]);
  assert.equal(await coordinator.complete(mismatchLease,{ outcome:"accepted",result:invoice() }),"stale");
  const blocked = await submit(mismatchedOwner,blockedCommand);
  assert.equal(blocked.status,403);
  assert.equal(blocked.body.error.code,"spend_blocked");
  assert.equal((await admin.query("SELECT 1 FROM payments WHERE merchant_id = $1 AND account_id = $2",
    [merchant,mismatchedOwner.account])).rowCount,0);

  await admin.query("INSERT INTO bank_settlement_receipts VALUES ('razorpay',$1,'test','unmatched-bank',100,current_date - 10)",[merchant]);
  await admin.query("UPDATE balances SET available_paise = 1 WHERE account_id = $1",[ownerId]);
  const [damagedOwner,overdueOwner] = [await tenant(),await tenant()].sort((a,b) => a.account.localeCompare(b.account));
  const openAtFreeze = await submit(overdueOwner,command(await upload(overdueOwner)));
  assert.equal(openAtFreeze.status,202);
  const freezeLease = await coordinator.claim();
  assert.equal(freezeLease.run_id,openAtFreeze.body.run_id);
  await dateFixture(overdueOwner,await upload(overdueOwner),"-30 seconds");
  const damaged = await submit(damagedOwner,command(await upload(damagedOwner)));
  assert.equal(damaged.status,202);
  const damagedLease = await coordinator.claim();
  assert.equal(damagedLease.run_id,damaged.body.run_id);
  await admin.query("UPDATE balances SET reserved_paise = 249 WHERE account_id = $1",[damagedOwner.account]);
  await payments.reconcile(72,() => failures.push("difference"));
  assert.deepEqual((await admin.query(`SELECT a.status,to_json(c.reasons) AS reasons
    FROM accounts a JOIN reconciliation_checks c ON a.id = c.account_id
    WHERE a.id = $1 AND c.merchant_id = $2`,[damagedOwner.account,merchant])).rows,
  [{ status:"frozen",reasons:["account_projection"] }]);
  assert.equal((await balance(damagedOwner)).reserved_paise,249);
  assert.equal((await admin.query(`SELECT 1 FROM audit_events WHERE account_id = $1 AND target_id = $2
    AND action = 'freeze_release_failed'`,[damagedOwner.account,damaged.body.run_id])).rowCount,1);
  assert.equal((await admin.query(`SELECT 1 FROM reconciliation_checks WHERE account_id = $1 AND merchant_id = $2`,
    [overdueOwner.account,merchant])).rowCount,1);
  assert.equal(await coordinator.complete(damagedLease,{ outcome:"accepted",result:invoice() }),"stale");
  await admin.query("UPDATE balances SET reserved_paise = 250 WHERE account_id = $1",[damagedOwner.account]);
  await coordinator.sweepOnce();
  assert.equal((await balance(damagedOwner)).reserved_paise,0);
  assert.equal((await admin.query("SELECT status FROM accounts WHERE id = $1",[ownerId])).rows[0].status,"frozen");
  assert.equal((await admin.query("SELECT status FROM accounts WHERE id = $1",[other])).rows[0].status,"active");
  assert.deepEqual((await admin.query(`SELECT account_id,source_reference FROM payment_reconciliation_cases
    WHERE merchant_id = $1 AND reason = 'orphan_bank_receipt'`,[merchant])).rows,[{ account_id:null,source_reference:"unmatched-bank" }]);
  assert.ok(failures.includes("difference"));
  assert.ok(failures.every(reason => reason === "ambiguous" || reason === "difference"));
  const frozenReceipt = (await status(overdueOwner,freezeLease.run_id)).body;
  assert.deepEqual([frozenReceipt.outcome,frozenReceipt.charged_paise,frozenReceipt.released_paise],["cancelled",0,250]);
  assert.equal((await balance(overdueOwner)).reserved_paise,0);
  assert.equal(await coordinator.complete(freezeLease,{ outcome:"accepted",result:invoice() }),"stale");

  assert.equal((await submit(secondOwner,command(await upload(secondOwner)))).status,202);
  assert.equal(await coordinator.complete(await coordinator.claim(),{ outcome:"accepted",result:invoice() }),"settled");
  assert.equal((await submit(secondOwner,command(await upload(secondOwner),2))).status,202);
  const fenced = await coordinator.claim();
  dispute = { id:"disp_fixture",payment_id:paymentRef,status:"lost",amount:11800,amount_deducted:11800,currency:"INR" };
  const reversed = randomUUID();
  assert.equal((await webhook("payment.dispute.lost",reversed,{ disputeId:dispute.id })).status,204);
  assert.equal((await webhook("payment.dispute.lost",reversed,{ disputeId:dispute.id })).status,204);
  assert.equal((await webhook("payment.dispute.lost",randomUUID(),{ disputeId:dispute.id })).status,204);
  await payments.tick(() => assert.fail("reversal worker failed"),() => alerts.push("reversal_shortfall"));
  assert.deepEqual(alerts,["missing_order","unmatched","capture","reversal_shortfall"]);
  assert.equal(await coordinator.complete(fenced,{ outcome:"accepted",result:invoice() }),"stale");
  assert.deepEqual((await admin.query(`SELECT d.amount_paise,d.shortfall_paise,d.reversal_gross_paise,m.amount_paise AS reversed
    FROM disputes d JOIN credit_moves m ON m.dispute_id = d.id
    WHERE d.account_id = $1 AND d.provider_reversal_id = $2 AND m.event_type = 'source_reversal'`,[other,dispute.id])).rows,
  [{ amount_paise:"10000",shortfall_paise:"250",reversal_gross_paise:"11800",reversed:"9750" }]);
  assert.equal((await balance(secondOwner)).available_paise,0);
  assert.equal((await balance(secondOwner)).reserved_paise,0);
  assert.equal((await admin.query("SELECT status FROM accounts WHERE id = $1",[other])).rows[0].status,"frozen");
  await admin.query(`INSERT INTO settlement_lines
    (account_id,provider,merchant_id,environment,provider_line_id,batch_id,payment_id,dispute_id,
      gross_paise,fee_paise,tax_paise,net_paise,bank_reference)
    SELECT p.account_id,p.provider,p.merchant_id,p.environment,fixture.line,'reversal-batch',p.id,fixture.dispute_id,
      fixture.amount,0,0,fixture.amount,'fabricated-reversal-utr'
    FROM payments p JOIN disputes d ON (d.account_id,d.payment_id) = (p.account_id,p.id)
    CROSS JOIN LATERAL (VALUES ('reversal-capture',NULL::uuid,11800),('reversal-debit',d.id,-11799))
      fixture(line,dispute_id,amount) WHERE p.account_id = $1`,[other]);
  await admin.query("INSERT INTO bank_settlement_receipts VALUES ('razorpay',$1,'test','fabricated-reversal-utr',1,current_date)",[merchant]);
  assert.deepEqual((await paymentDb.query(`SELECT local_reconciliation($1,$2,'test',now() - interval '3 days') AS reason`,
    [other,merchant])).rows,[{ reason:"reversal_settlement" }]);
  assert.equal((await ownerRequest("/v1/keys/" + issued.key_id,"DELETE")).status,204);
  assert.equal((await request(machine,"/v1/balance")).status,401);

  async function newPurchase(label,{ fund = true } = {}) {
    const account = randomUUID();
    await admin.query("INSERT INTO accounts (id,legal_name,billing_state) VALUES ($1,'Fabricated buyer','27')",[account]);
    await admin.query("INSERT INTO members VALUES ($1,$2,'owner')",[account,subject]);
    const buyer = await issue(account);
    orderRef = "order_" + label;
    paymentRef = "pay_" + label;
    capture = "captured";
    refundedAmount = 0;
    const response = await ownerRequest("/v1/orders","POST",pack,randomUUID(),account);
    assert.equal(response.status,201,await response.clone().text());
    const body = await response.json();
    const fundingEvent = randomUUID();
    if (fund) {
      assert.equal((await webhook("payment.captured",fundingEvent)).status,204);
      await payments.tick(onPaymentError);
      assert.equal((await balance(buyer)).available_paise,10000);
    }
    return { buyer,orderId:body.order_id,fundingEvent };
  }

  const onPaymentError = error => { throw error ?? new Error("Payment worker failed"); };
  const accountStatus = async account => (await admin.query("SELECT status FROM accounts WHERE id = $1",[account])).rows[0].status;
  const eventsFor = ids => admin.query(`SELECT disposition,processed_at FROM webhook_events
    WHERE provider_event_id = ANY($1)`,[ids]);
  const journal = async account => (await admin.query("SELECT * FROM credit_moves WHERE account_id = $1 ORDER BY move_id",
    [account])).rows;
  const defineRefund = (refundId,amount,pay = paymentRef) => {
    externalRefunds.set(refundId,{ id:refundId,payment_id:pay,amount,status:"processed",currency:"INR" });
  };

  await t.test("a rejected refund recovers a missed external refund before releasing the reservation", async () => {
    const { buyer,orderId } = await newPurchase("external_rejection");
    const blocked = command(await upload(buyer));
    const response = await ownerRequest("/v1/orders/" + orderId + "/refund-requests","POST",
      { net_paise:10000,reason:"unused_credit" },randomUUID(),buyer.account);
    assert.equal(response.status,202);
    const { case_id:operation } = await response.json();
    const refundId = "rfnd_external_rejection";
    rejectRefund = "The payment has been fully refunded already";
    let discrepancyCount = 0;
    const difference = () => { discrepancyCount++; };
    try {
      // Both provider read endpoints are initially behind the rejection.
      await payments.tick(onPaymentError,difference);
      assert.equal(await accountStatus(buyer.account),"frozen");
      assert.equal((await balance(buyer)).refund_pending_paise,10000);
      assert.equal((await balance(buyer)).available_paise,0);
      assert.equal(discrepancyCount,1);
      capture = "refunded";
      refundedAmount = 11800;
      defineRefund(refundId,11800);
      await admin.query("UPDATE refunds SET next_check_at = now() WHERE id = $1",[operation]);
      await Promise.all([payments.tick(onPaymentError,difference),payments.tick(onPaymentError,difference)]);
    } finally {
      rejectRefund = "";
    }
    assert.equal((await webhook("refund.processed",randomUUID(),{ refundId })).status,204);
    await payments.tick(onPaymentError,difference);
    assert.equal(discrepancyCount,1);
    assert.equal((await balance(buyer)).refund_pending_paise,0);
    assert.equal((await balance(buyer)).available_paise,0);
    assert.equal((await submit(buyer,blocked)).body.error.code,"spend_blocked");
    assert.deepEqual((await admin.query(`SELECT event_type,amount_paise FROM credit_moves
      WHERE account_id = $1 AND event_type IN ('refund_release','source_reversal') ORDER BY event_type`,[buyer.account])).rows,
    [{ event_type:"refund_release",amount_paise:"10000" },{ event_type:"source_reversal",amount_paise:"10000" }]);
  });

  for (const [deliveryOrder,reserved,consumed] of [
    ["webhook",10000,0],["webhook",9000,0],["webhook",9750,250],["worker",9750,250],
  ]) {
    const scenario = `${deliveryOrder}_first_${reserved}`;
    await t.test(`a ${deliveryOrder}-first full refund recovers a ${reserved}-paise owner reservation once`, async () => {
      const { buyer,orderId } = await newPurchase(scenario);
      if (consumed) {
        const submission = await submit(buyer,command(await upload(buyer)));
        assert.equal(submission.status,202);
        const lease = await coordinator.claim();
        assert.equal(lease.run_id,submission.body.run_id);
        assert.equal(await coordinator.complete(lease,{ outcome:"accepted",result:invoice() }),"settled");
        assert.equal((await status(buyer,lease.run_id)).body.charged_paise,consumed);
      }
      const route = "/v1/orders/" + orderId + "/refund-requests";
      const key = randomUUID();
      const requestBody = { net_paise:reserved,reason:"unused_credit" };
      const response = await ownerRequest(route,"POST",requestBody,key,buyer.account);
      assert.equal(response.status,202);
      const { case_id:operation } = await response.json();
      await admin.query("UPDATE refunds SET next_check_at = now() + interval '1 hour' WHERE id = $1",[operation]);
      capture = "refunded";
      refundedAmount = 11800;
      const refundId = "rfnd_" + scenario;
      defineRefund(refundId,11800);
      const delivery = randomUUID();
      let shortfallAlerts = 0;
      const onShortfall = () => { shortfallAlerts++; };
      if (deliveryOrder === "webhook") {
        assert.equal((await webhook("refund.processed",delivery,{ refundId })).status,204);
        await payments.tick(onPaymentError,onShortfall);
        assert.equal(shortfallAlerts,1);
        assert.deepEqual((await admin.query("SELECT shortfall_paise FROM disputes WHERE account_id = $1",
          [buyer.account])).rows,[{ shortfall_paise:String(reserved + consumed) }]);
      }
      assert.equal((await balance(buyer)).refund_pending_paise,reserved);

      rejectRefund = "The payment has been fully refunded already";
      try {
        await admin.query("UPDATE refunds SET next_check_at = now() WHERE id = $1",[operation]);
        await Promise.all([payments.tick(onPaymentError,onShortfall),payments.tick(onPaymentError,onShortfall)]);
        assert.equal(shortfallAlerts,1);
        const posted = await journal(buyer.account);
        const replay = await ownerRequest(route,"POST",requestBody,key,buyer.account);
        assert.equal(replay.status,202);
        assert.deepEqual(await replay.json(),{ case_id:operation,status:"failed" });
        for (const id of [delivery,randomUUID()]) {
          assert.equal((await webhook("refund.processed",id,{ refundId })).status,204);
        }
        await payments.tick(onPaymentError,onShortfall);
        assert.equal(shortfallAlerts,1);
        assert.deepEqual(await journal(buyer.account),posted);
      } finally {
        rejectRefund = "";
      }
      assert.equal((await balance(buyer)).refund_pending_paise,0);
      assert.equal((await balance(buyer)).available_paise,0);
      assert.deepEqual((await admin.query(`SELECT d.shortfall_paise,
        (SELECT sum(m.amount_paise) FROM credit_moves m WHERE (m.account_id,m.dispute_id) = (d.account_id,d.id)
          AND m.to_bucket = 'refunded') AS reversed,
        (SELECT count(*)::int FROM billing_docs b WHERE (b.account_id,b.source_dispute_id) = (d.account_id,d.id)
          AND b.document_type = 'source_refund' AND b.taxable_paise = -10000
          AND b.cgst_paise + b.sgst_paise + b.igst_paise = -1800) AS adjustments
        FROM disputes d WHERE d.account_id = $1`,[buyer.account])).rows,
      [{ shortfall_paise:String(consumed),reversed:String(10000 - consumed),adjustments:1 }]);
      assert.equal((await admin.query("SELECT count(*)::int AS count FROM billing_docs WHERE account_id = $1",
        [buyer.account])).rows[0].count,2);
    });
  }

  for (const [paymentStatus,recorded,reportedTotals] of [["captured",102,[0,101,102]],["refunded",11800,[11799,11800]]]) {
    await t.test(`funding retries validate ${paymentStatus} payment refund totals against ${recorded} paise`, async () => {
      const { buyer,fundingEvent } = await newPurchase("refund_total_replay_" + recorded);
      const refundId = "rfnd_refund_total_replay_" + recorded;
      defineRefund(refundId,recorded);
      assert.equal((await webhook("refund.processed",randomUUID(),{ refundId })).status,204);
      await payments.tick(onPaymentError);
      const before = await journal(buyer.account);
      let discrepancies = 0;
      capture = paymentStatus;
      for (const [index,amount] of reportedTotals.entries()) {
        refundedAmount = amount;
        const delivery = index === 0 ? fundingEvent : randomUUID();
        for (const id of [delivery,delivery,randomUUID()]) {
          assert.equal((await webhook("payment.captured",id)).status,204);
          await payments.tick(onPaymentError,() => { discrepancies++; });
          assert.equal((await eventsFor([id])).rows[0].disposition,amount === recorded ? "funded" : "quarantined");
          assert.deepEqual(await journal(buyer.account),before);
        }
      }
      assert.equal(discrepancies,1);
      assert.deepEqual((await admin.query(`SELECT reason,source_reference FROM payment_reconciliation_cases
        WHERE account_id = $1`,[buyer.account])).rows,[{ reason:"capture_mismatch",source_reference:paymentRef }]);
    });
  }

  await t.test("cumulative external refunds reverse the entire entitlement, and funding redelivery detects a missed refund", async () => {
    const { buyer,fundingEvent } = await newPurchase("split_refund");
    assert.equal((await eventsFor([fundingEvent])).rows[0].disposition,"funded");
    refundedAmount = 102;
    assert.equal((await webhook("payment.captured",fundingEvent)).status,204);
    await payments.tick(onPaymentError,() => alerts.push("missed_refund"));
    assert.equal((await eventsFor([fundingEvent])).rows[0].disposition,"quarantined");
    assert.equal(await accountStatus(buyer.account),"frozen");
    assert.equal(alerts.filter(reason => reason === "missed_refund").length,1);
    assert.equal((await balance(buyer)).available_paise,10000);

    for (const [refundId,amount] of [["rfnd_split_a",102],["rfnd_split_b",102],["rfnd_split_c",11596]]) {
      defineRefund(refundId,amount);
      const delivery = randomUUID();
      for (const id of [delivery,delivery,randomUUID()]) {
        assert.equal((await webhook("refund.processed",id,{ refundId })).status,204);
      }
      await Promise.all([payments.tick(onPaymentError),payments.tick(onPaymentError)]);
      assert.equal((await webhook("refund.processed",delivery,{ refundId })).status,204);
    }
    capture = "refunded";
    refundedAmount = 11800;
    const accounted = randomUUID();
    for (let delivery = 0; delivery < 2; delivery++) {
      assert.equal((await webhook("payment.captured",accounted)).status,204);
      await payments.tick(onPaymentError,() => assert.fail("Accounted refund alerted"));
      assert.equal((await eventsFor([accounted])).rows[0].disposition,"funded");
    }
    assert.deepEqual((await admin.query(`SELECT count(*)::int AS reversals,sum(d.amount_paise) AS net,
      sum(d.shortfall_paise) AS shortfall,sum(m.amount_paise) AS posted
      FROM disputes d JOIN credit_moves m ON m.dispute_id = d.id WHERE d.account_id = $1`,[buyer.account])).rows,
    [{ reversals:3,net:"10000",shortfall:"0",posted:"10000" }]);
    assert.equal((await balance(buyer)).available_paise,0);
  });

  await t.test("an unmatched processed refund escalates once after the recovery window", async () => {
    const { buyer } = await newPurchase("active_neighbor");
    const refundId = "rfnd_unmatched";
    const pay = "pay_no_local_payment";
    defineRefund(refundId,102,pay);
    const deliveries = [randomUUID(),randomUUID()];
    const moveCount = async () => (await admin.query("SELECT count(*) FROM credit_moves")).rows[0].count;
    const before = await moveCount();
    for (const id of deliveries) assert.equal((await webhook("refund.processed",id,{ refundId,pay })).status,204);
    await payments.tick(onPaymentError,() => assert.fail("Unmatched refund alerted during recovery"));
    assert.deepEqual((await eventsFor(deliveries)).rows.map(row => row.processed_at),[null,null]);
    await admin.query(`UPDATE webhook_events SET received_at = now() - interval '25 hours',next_check_at = now()
      WHERE provider_event_id = ANY($1)`,[deliveries]);
    const alert = () => alerts.push("unmatched_refund");
    await Promise.all([payments.tick(onPaymentError,alert),payments.tick(onPaymentError,alert)]);
    assert.deepEqual((await eventsFor(deliveries)).rows.map(row => row.disposition),["quarantined","quarantined"]);
    assert.deepEqual((await admin.query(`SELECT account_id,source_reference FROM payment_reconciliation_cases
      WHERE merchant_id = $1 AND reason = 'unmatched_source_refund'`,[merchant])).rows,
    [{ account_id:null,source_reference:refundId }]);
    assert.equal(alerts.filter(reason => reason === "unmatched_refund").length,1);
    assert.equal(await moveCount(),before);
    assert.equal(await accountStatus(buyer.account),"active");
  });

  await t.test("an external reversal and an owner refund together refund exactly the original purchase", async () => {
    const { buyer,orderId } = await newPurchase("mixed_refund");
    const refundId = "rfnd_mixed_external";
    defineRefund(refundId,102);
    assert.equal((await webhook("refund.processed",randomUUID(),{ refundId })).status,204);
    await payments.tick(onPaymentError);
    assert.equal((await balance(buyer)).available_paise,9914);
    await assert.rejects(transaction(admin,buyer.account,async db => {
      const { rows: [invalid] } = await db.query(`INSERT INTO refunds
        (account_id,lot_id,payment_id,operation_id,provider,merchant_id,environment,net_paise,tax_paise,gross_paise,reason,state)
        SELECT l.account_id,l.id,l.payment_id,gen_random_uuid(),p.provider,p.merchant_id,p.environment,
          9914,1785,11699,'unused_credit','requested'
        FROM credit_lots l JOIN payments p ON (p.account_id,p.id) = (l.account_id,l.payment_id)
        WHERE (l.account_id,l.order_id) = ($1,$2) RETURNING refunds.id`,[buyer.account,orderId]);
      await db.query("SELECT payment_post($1,'refund_reserve',$2)",[buyer.account,invalid.id]);
    }),{ code:"23514",message:"refund exceeds the purchase or its cumulative rounded tax" });
    const response = await ownerRequest("/v1/orders/" + orderId + "/refund-requests","POST",
      { net_paise:9914,reason:"unused_credit" },randomUUID(),buyer.account);
    assert.equal(response.status,202,await response.clone().text());
    const { case_id:refundCase } = await response.json();
    await payments.tick(onPaymentError);
    assert.deepEqual(refundAttempts.at(-1),{ source:paymentRef,operation:refundCase,gross:11698 });
    assert.deepEqual((await admin.query(`SELECT r.state,r.gross_paise,r.tax_paise,
      r.gross_paise + d.reversal_gross_paise AS total_gross,r.net_paise + d.amount_paise AS total_net
      FROM refunds r JOIN disputes d USING (account_id,payment_id)
      WHERE r.id = $1 AND d.provider_reversal_id = $2`,[refundCase,refundId])).rows,
    [{ state:"succeeded",gross_paise:"11698",tax_paise:"1784",total_gross:"11800",total_net:"10000" }]);
    assert.equal((await balance(buyer)).available_paise,0);
    assert.equal((await balance(buyer)).refund_pending_paise,0);
    assert.equal((await webhook("refund.processed",randomUUID(),{ refundId })).status,204);
    await payments.tick(onPaymentError);
    assert.deepEqual((await admin.query(`SELECT count(*)::int AS documents,count(r.id)::int AS external_adjustments,
      sum(d.taxable_paise) AS taxable,sum(d.cgst_paise) AS cgst,sum(d.sgst_paise) AS sgst,sum(d.igst_paise) AS igst
      FROM billing_docs d LEFT JOIN disputes r ON (r.account_id,r.id) = (d.account_id,d.source_dispute_id)
      WHERE d.account_id = $1`,[buyer.account])).rows,
    [{ documents:3,external_adjustments:1,taxable:"0",cgst:"0",sgst:"0",igst:"0" }]);
    assert.equal((await admin.query(`SELECT 1 FROM billing_docs adjusted JOIN billing_docs original
      ON (original.account_id,original.id) = (adjusted.account_id,adjusted.original_document_id)
      WHERE original.account_id = $1 AND original.document_type = 'purchase' AND adjusted.document_type = 'source_refund'`,
    [buyer.account])).rowCount,2);
  });

  await t.test("lost disputes use the verified debit and quarantine invalid debit amounts once", async () => {
    const { buyer } = await newPurchase("dispute_debit");
    let debitAlerts = 0;
    for (const [id,debit] of [["disp_partial_debit",5900],["disp_missing_debit",undefined],["disp_excess_debit",11801]]) {
      dispute = { id,payment_id:paymentRef,status:"lost",amount:11800,amount_deducted:debit,currency:"INR",base_currency:"INR" };
      for (let delivery = 0; delivery < 2; delivery++) {
        assert.equal((await webhook("payment.dispute.lost",randomUUID(),{ disputeId:id })).status,204);
        await payments.tick(onPaymentError,() => { debitAlerts++; });
      }
    }
    assert.deepEqual((await admin.query(`SELECT d.provider_reversal_id,d.reversal_gross_paise,m.amount_paise
      FROM disputes d JOIN credit_moves m ON m.dispute_id = d.id WHERE d.account_id = $1`,[buyer.account])).rows,
    [{ provider_reversal_id:"disp_partial_debit",reversal_gross_paise:"5900",amount_paise:"5000" }]);
    assert.equal((await admin.query(`SELECT 1 FROM payment_reconciliation_cases
      WHERE account_id = $1 AND reason = 'dispute_debit_mismatch'`,[buyer.account])).rowCount,2);
    assert.equal(debitAlerts,2);
  });

  await t.test("key revocation freezes the account and releases healthy holds across keys", async () => {
    const { buyer } = await newPurchase("damaged_key");
    const blocked = command(await upload(buyer));
    const secondKey = await issue(buyer.account);
    const secondCommand = command(await upload(secondKey));
    const leases = [];
    for (let run = 0; run < 2; run++) {
      const submitted = await submit(buyer,command(await upload(buyer)));
      assert.equal(submitted.status,202);
      const lease = await coordinator.claim();
      assert.equal(lease.run_id,submitted.body.run_id);
      leases.push(lease);
    }
    const secondSubmission = await submit(secondKey,command(await upload(secondKey)));
    assert.equal(secondSubmission.status,202);
    const secondLease = await coordinator.claim();
    assert.equal(secondLease.run_id,secondSubmission.body.run_id);
    await admin.query("UPDATE balances SET reserved_paise = 749 WHERE account_id = $1",[buyer.account]);
    // The second key's hold can cover the account-level gap during posting.
    // Put the same missing paisa on the revoked key's budget to make its damaged hold fail.
    await admin.query("UPDATE spend_days SET reserved_paise = 499 WHERE (account_id,scope_id) = ($1,$2)",
      [buyer.account,buyer.key]);
    const revoke = () => ownerRequest("/v1/keys/" + buyer.key,"DELETE",undefined,undefined,buyer.account);
    assert.equal((await revoke()).status,204);
    const released = (await status(secondKey,secondLease.run_id)).body;
    assert.deepEqual([released.outcome,released.charged_paise,released.released_paise],["cancelled",0,250]);
    assert.deepEqual((await admin.query(`SELECT scope_type,reserved_paise FROM spend_days
      WHERE account_id = $1 AND (scope_type = 'account' OR scope_id = $2) ORDER BY scope_type`,
    [buyer.account,secondKey.key])).rows,[{ scope_type:"account",reserved_paise:"250" },{ scope_type:"key",reserved_paise:"0" }]);
    assert.equal((await balance(secondKey)).available_paise,9750);
    assert.equal(await coordinator.complete(secondLease,{ outcome:"accepted",result:invoice() }),"stale");
    assert.equal((await revoke()).status,204);
    assert.equal((await submit(buyer,blocked)).status,401);
    assert.equal((await balance(secondKey)).reserved_paise,249);
    assert.equal(await accountStatus(buyer.account),"frozen");
    assert.equal((await submit(secondKey,secondCommand)).body.error.code,"spend_blocked");
    for (const lease of leases) {
      assert.equal(await coordinator.complete(lease,{ outcome:"accepted",result:invoice() }),"stale");
    }
    assert.deepEqual((await admin.query(`SELECT count(*)::int AS runs,count(e.id)::int AS failed_releases
      FROM runs r LEFT JOIN audit_events e ON (e.account_id,e.target_id) = (r.account_id,r.id)
        AND e.action = 'key_revoke_release_failed' AND e.reason = 'reconciliation_required'
      WHERE r.key_id = $1 AND r.settled_at IS NULL`,[buyer.key])).rows,[{ runs:1,failed_releases:1 }]);
    await admin.query("UPDATE balances SET reserved_paise = 250 WHERE account_id = $1",[buyer.account]);
    await admin.query("UPDATE spend_days SET reserved_paise = 250 WHERE (account_id,scope_id) = ($1,$2)",
      [buyer.account,buyer.key]);
    await coordinator.sweepOnce();
    assert.equal((await balance(secondKey)).reserved_paise,0);
    assert.equal((await submit(secondKey,secondCommand)).body.error.code,"spend_blocked");
    assert.equal((await paymentDb.query(`SELECT local_reconciliation($1,$2,'test',now() - interval '3 days')`,
      [buyer.account,merchant])).rowCount,0);
    await admin.query("UPDATE accounts SET status = 'active' WHERE id = $1",[buyer.account]);
    const admitted = await submit(secondKey,secondCommand);
    assert.equal(admitted.status,202);
    await coordinator.sweepOnce();
    const lease = await coordinator.claim();
    assert.equal(lease.run_id,admitted.body.run_id);
    assert.equal(await coordinator.complete(lease,{ outcome:"accepted",result:invoice() }),"settled");
  });

  await t.test("key revocation detects an account reservation mismatch before healthy releases", async () => {
    const { buyer } = await newPurchase("account_reservation_mismatch");
    const secondKey = await issue(buyer.account);
    const leases = [];
    for (const key of [buyer,buyer,secondKey]) {
      const submitted = await submit(key,command(await upload(key)));
      assert.equal(submitted.status,202);
      const lease = await coordinator.claim();
      assert.equal(lease.run_id,submitted.body.run_id);
      leases.push(lease);
    }
    const secondCommand = command(await upload(secondKey));
    assert.equal((await balance(secondKey)).reserved_paise,750);
    await admin.query("UPDATE balances SET reserved_paise = 749 WHERE account_id = $1",[buyer.account]);

    const revoke = () => ownerRequest("/v1/keys/" + buyer.key,"DELETE",undefined,undefined,buyer.account);
    const revocations = await Promise.all([revoke(),revoke()]);
    assert.deepEqual(revocations.map(response => response.status),[204,204]);
    assert.equal(await accountStatus(buyer.account),"frozen");
    assert.deepEqual((await admin.query(`SELECT outcome,charged_paise,released_paise FROM runs
      WHERE (account_id,key_id) = ($1,$2) ORDER BY id`,[buyer.account,buyer.key])).rows,
    Array.from({ length:2 },() => ({ outcome:"cancelled",charged_paise:"0",released_paise:"250" })));
    assert.deepEqual((await admin.query(`SELECT scope_type,scope_id,reserved_paise FROM spend_days
      WHERE account_id = $1 ORDER BY scope_type,reserved_paise`,[buyer.account])).rows,
    [
      { scope_type:"account",scope_id:buyer.account,reserved_paise:"250" },
      { scope_type:"key",scope_id:buyer.key,reserved_paise:"0" },
      { scope_type:"key",scope_id:secondKey.key,reserved_paise:"250" },
    ]);
    assert.equal((await balance(secondKey)).available_paise,9750);
    assert.equal((await balance(secondKey)).reserved_paise,249);
    for (const lease of leases) {
      assert.equal(await coordinator.complete(lease,{ outcome:"accepted",result:invoice() }),"stale");
    }
    const denied = await submit(secondKey,secondCommand);
    assert.equal(denied.status,403);
    assert.equal(denied.body.error.code,"spend_blocked");

    const reconcile = () => paymentDb.query(`SELECT local_reconciliation($1,$2,'test',now() - interval '3 days') AS reason`,
      [buyer.account,merchant]);
    assert.deepEqual((await reconcile()).rows,[{ reason:"account_projection" }]);
    await admin.query("UPDATE balances SET reserved_paise = 250 WHERE account_id = $1",[buyer.account]);
    await coordinator.sweepOnce();
    assert.equal((await balance(secondKey)).reserved_paise,0);
    assert.equal((await reconcile()).rowCount,0);
    assert.equal((await submit(secondKey,secondCommand)).body.error.code,"spend_blocked");
    await admin.query("UPDATE accounts SET status = 'active' WHERE id = $1",[buyer.account]);
    const admitted = await submit(secondKey,secondCommand);
    assert.equal(admitted.status,202);
    const lease = await coordinator.claim();
    assert.equal(lease.run_id,admitted.body.run_id);
    assert.equal(await coordinator.complete(lease,{ outcome:"accepted",result:invoice() }),"settled");
  });

  await t.test("a signed lost dispute persists and fences spending when a hold cannot be released", async () => {
    const { buyer } = await newPurchase("damaged_reversal");
    const blocked = command(await upload(buyer));
    const submission = await submit(buyer,command(await upload(buyer)));
    assert.equal(submission.status,202);
    const lease = await coordinator.claim();
    assert.equal(lease.run_id,submission.body.run_id);
    await admin.query("UPDATE balances SET reserved_paise = 249 WHERE account_id = $1",[buyer.account]);
    dispute = { id:"disp_damaged",payment_id:paymentRef,status:"lost",amount:11800,amount_deducted:11800,currency:"INR" };
    const id = randomUUID();
    assert.equal((await webhook("payment.dispute.lost",id,{ disputeId:dispute.id })).status,204);
    await payments.tick(onPaymentError,() => alerts.push("damaged_reversal"));
    assert.equal((await eventsFor([id])).rows[0].disposition,"bank_reversal");
    assert.equal(await accountStatus(buyer.account),"frozen");
    assert.equal((await balance(buyer)).reserved_paise,249);
    assert.equal((await balance(buyer)).available_paise,0);
    assert.deepEqual((await admin.query(`SELECT amount_paise,shortfall_paise FROM disputes
      WHERE account_id = $1 AND provider_reversal_id = $2`,[buyer.account,dispute.id])).rows,
    [{ amount_paise:"10000",shortfall_paise:"250" }]);
    assert.equal(alerts.filter(reason => reason === "damaged_reversal").length,1);
    const denied = await submit(buyer,blocked);
    assert.equal(denied.status,403);
    assert.equal(denied.body.error.code,"spend_blocked");
    assert.equal(await coordinator.complete(lease,{ outcome:"accepted",result:invoice() }),"stale");
    await admin.query("UPDATE balances SET reserved_paise = 250 WHERE account_id = $1",[buyer.account]);
    await coordinator.sweepOnce();
  });

  await t.test("a lost dispute preserves the freeze and reconciliation case when reversal posting fails", async () => {
    const { buyer } = await newPurchase("damaged_posting");
    const blocked = command(await upload(buyer));
    await admin.query("UPDATE balances SET available_paise = 9999 WHERE account_id = $1",[buyer.account]);
    dispute = { id:"disp_damaged_posting",payment_id:paymentRef,status:"lost",amount:11800,amount_deducted:11800,currency:"INR" };
    const event = randomUUID();
    const alert = () => alerts.push("damaged_posting");
    for (const id of [event,event,randomUUID()]) {
      assert.equal((await webhook("payment.dispute.lost",id,{ disputeId:dispute.id })).status,204);
      await payments.tick(onPaymentError,alert);
      assert.equal((await eventsFor([id])).rows[0].disposition,"bank_reversal");
    }
    assert.equal(await accountStatus(buyer.account),"frozen");
    assert.equal((await balance(buyer)).available_paise,9999);
    assert.deepEqual((await admin.query(`SELECT d.amount_paise,d.shortfall_paise,count(m.move_id)::int AS postings
      FROM disputes d LEFT JOIN credit_moves m ON m.dispute_id = d.id
      WHERE d.account_id = $1 AND d.provider_reversal_id = $2 GROUP BY d.id`,[buyer.account,dispute.id])).rows,
    [{ amount_paise:"10000",shortfall_paise:"10000",postings:0 }]);
    assert.deepEqual((await admin.query(`SELECT account_id,source_reference FROM payment_reconciliation_cases
      WHERE merchant_id = $1 AND reason = 'reversal_posting_failed'`,[merchant])).rows,
    [{ account_id:buyer.account,source_reference:dispute.id }]);
    assert.equal(alerts.filter(reason => reason === "damaged_posting").length,1);
    const denied = await submit(buyer,blocked);
    assert.equal(denied.status,403);
    assert.equal(denied.body.error.code,"spend_blocked");
  });

  await t.test("the late-payment deadline alerts once despite repeated provider lookup failures", async () => {
    const { buyer,orderId } = await newPurchase("late_payment",{ fund:false });
    upstreamOrder.status = "paid";
    paymentListVisible = false;
    paymentListErrors = 4;
    await admin.query("UPDATE orders SET created_at = now() - interval '1 hour' WHERE id = $1",[orderId]);
    const alert = () => alerts.push("paid_unfunded");
    const lookupErrors = [];
    const tick = () => payments.tick(error => lookupErrors.push(error),alert);
    await tick();
    assert.equal(await accountStatus(buyer.account),"active");
    assert.equal(alerts.includes("paid_unfunded"),false);
    await admin.query(`UPDATE orders SET paid_observed_at = now() - interval '9 minutes',next_check_at = now()
      WHERE id = $1 AND paid_observed_at IS NOT NULL`,[orderId]);
    await tick();
    assert.equal(await accountStatus(buyer.account),"active");
    const { rows: [observation] } = await admin.query(`UPDATE orders
      SET paid_observed_at = paid_observed_at - interval '2 minutes',next_check_at = now()
      WHERE id = $1 RETURNING paid_observed_at`,[orderId]);
    assert.ok(observation.paid_observed_at);
    await tick();
    await admin.query("UPDATE orders SET next_check_at = now() WHERE id = $1",[orderId]);
    await tick();
    assert.equal(lookupErrors.length,4);
    assert.ok(lookupErrors.every(error => error.status === 503));
    assert.equal(await accountStatus(buyer.account),"frozen");
    assert.equal(alerts.filter(reason => reason === "paid_unfunded").length,1);
    assert.equal((await balance(buyer)).available_paise,0);
    assert.deepEqual((await admin.query(`SELECT account_id,source_reference FROM payment_reconciliation_cases
      WHERE merchant_id = $1 AND reason = 'paid_unfunded'`,[merchant])).rows,
    [{ account_id:buyer.account,source_reference:orderId }]);
  });
});

test("daily reconciliation detects a run attributed to the wrong purchase lot", async () => {
  const owner = await tenant();
  await transaction(admin,owner.account,db => fundFixture(db,owner.account));
  const run = await submit(owner,command(await upload(owner),2));
  assert.equal(run.status,202);
  const lease = await coordinator.claim();
  assert.equal(lease.run_id,run.body.run_id);
  assert.equal(await coordinator.complete(lease,{ outcome:"accepted",result:invoice() }),"settled");
  await transaction(admin,owner.account,async db => {
    const check = () => db.query(`SELECT local_reconciliation($1,'unrelated_merchant','test',now()) AS reason`,[owner.account]);
    assert.deepEqual((await check()).rows,[]);
    const { rows: [original] } = await db.query(`SELECT l.* FROM run_lots l WHERE (account_id,run_id) = ($1,$2)`,
      [owner.account,run.body.run_id]);
    const { rows: [otherLot] } = await db.query("SELECT id FROM credit_lots WHERE account_id = $1 AND id <> $2",
      [owner.account,original.lot_id]);
    assert.deepEqual([original.held_paise,original.captured_paise,original.released_paise],["500","250","250"]);
    await db.query("UPDATE run_lots SET lot_id = $3 WHERE (account_id,run_id) = ($1,$2)",
      [owner.account,run.body.run_id,otherLot.id]);
    assert.deepEqual((await check()).rows,[{ reason:"receipt_projection" }]);
    await db.query("UPDATE run_lots SET lot_id = $3 WHERE (account_id,run_id) = ($1,$2)",
      [owner.account,run.body.run_id,original.lot_id]);
  });
});
async function mcpClient(owner, t) {
  const client = new Client({ name: "fabricated-integration-test", version: "1.0.0" }, {
    versionNegotiation: { mode: { pin: MCP_PROTOCOL_REVISION } },
  });
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    requestInit: { headers: auth(owner) },
    fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
  });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getProtocolEra(), "modern");
  return client;
}

async function reconcile(owner, expected) {
  const { rows: [row] } = await admin.query(`
    SELECT b.available_paise::int,b.reserved_paise::int,
      (SELECT sum(available_paise)::int FROM credit_lots WHERE account_id = b.account_id) AS lot_available,
      (SELECT sum(reserved_paise)::int FROM credit_lots WHERE account_id = b.account_id) AS lot_reserved,
      (SELECT sum(consumed_paise)::int FROM credit_lots WHERE account_id = b.account_id) AS lot_consumed,
      (SELECT coalesce(sum(charged_paise),0)::int FROM runs WHERE account_id = b.account_id) AS receipt_captured,
      (SELECT coalesce(sum(amount_paise),0)::int FROM credit_moves WHERE account_id = b.account_id AND event_type = 'run_capture') AS journal_captured,
      (SELECT coalesce(sum(captured_paise),0)::int FROM spend_days WHERE account_id = b.account_id AND scope_type = 'account') AS account_captured,
      (SELECT coalesce(sum(captured_paise),0)::int FROM spend_days WHERE account_id = b.account_id AND scope_type = 'key') AS key_captured,
      (SELECT coalesce(sum(reserved_paise),0)::int FROM spend_days WHERE account_id = b.account_id) AS budgets_reserved
    FROM balances b WHERE b.account_id = $1`, [owner.account]);
  assert.deepEqual(row, {
    available_paise: expected.available, reserved_paise: 0, lot_available: expected.available, lot_reserved: 0,
    lot_consumed: expected.capture, receipt_captured: expected.capture, journal_captured: expected.capture,
    account_captured: expected.capture, key_captured: expected.capture, budgets_reserved: 0,
  });
}

test("100 concurrent distinct admissions against 1,000 paise yield four captures and 96 insufficient-credit declines", async () => {
  const owner = await tenant(1000);
  const uploads = await Promise.all(Array.from({ length: 100 }, () => upload(owner)));
  const responses = await Promise.all(uploads.map(id => submit(owner, command(id))));
  const admitted = responses.filter(response => response.status === 202);
  assert.equal(admitted.length, 4, JSON.stringify(responses.find(response => response.status !== 202 && response.status !== 402)));
  const declined = responses.filter(response => response.status === 402);
  assert.equal(declined.length, 96);
  assert.ok(declined.every(response => response.body.error.code === "insufficient_credit"));
  assert.equal((await balance(owner)).reserved_paise, 1000);
  const leases = [];
  for (let i = 0; i < admitted.length; i++) leases.push(await coordinator.claim());
  assert.deepEqual(new Set(leases.map(lease => lease.run_id)), new Set(admitted.map(response => response.body.run_id)));
  assert.deepEqual(await Promise.all(leases.map(lease => coordinator.complete(lease, { outcome: "accepted", result: invoice() }))),
    ["settled", "settled", "settled", "settled"]);
  for (const { body: admission } of admitted) {
    const receipt = (await status(owner, admission.run_id)).body;
    assert.equal(receipt.charged_paise, 250);
    assert.equal(receipt.billed_units, 1);
    assert.ok(validateRunReceiptV1(receipt) && mcpReceipt(receipt));
  }
  await reconcile(owner, { available: 0, capture: 1000 });
});

test("lost REST response and 100 cross-transport retries preserve the single run and capture", async t => {
  const owner = await tenant();
  const client = await mcpClient(owner, t);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), MCP_TOOL_NAMES);
  const listing = (await request(owner, "/v1/tools?q=invoice")).body;
  assert.equal(listing.length, 1);
  assert.deepEqual(listing[0].input_schema, gstInvoiceInputSchemaV1);
  assert.deepEqual(listing[0].output_schema, gstInvoiceResultSchemaV1);
  assert.deepEqual((await client.callTool({ name: "search_tools", arguments: { query: "invoice" } })).structuredContent.tools, listing);
  assert.deepEqual((await client.callTool({ name: "get_balance", arguments: {} })).structuredContent, await balance(owner));
  const key = randomUUID();
  const cmd = command(await upload(owner, app, fixtureThreePagePdf), 5);
  // A caller loses the initial response after the server commits.
  const lost = await app.request("/v1/run/" + GST_INVOICE_TOOL_ID, {
    method: "POST", headers: { ...auth(owner), "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(cmd),
  });
  assert.equal(lost.status, 202);
  await lost.body.cancel();
  const first = (await mcpSubmit(client, cmd, key)).structuredContent;
  assert.equal(first.state, "queued");
  const replies = await Promise.all(Array.from({ length: 100 }, async (_, i) => i % 2
    ? (await mcpSubmit(client, cmd, key)).structuredContent : (await submit(owner, cmd, key)).body));
  assert.ok(replies.every(reply => reply.run_id === first.run_id && reply.hold_paise === 1250));
  assert.equal((await submit(owner, { ...cmd, max_price_paise: 1500 }, key)).status, 409);
  const conflict = await mcpSubmit(client, { ...cmd, payload: { ...cmd.payload, max_pages: 4 } }, key);
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.error.code, "idempotency_conflict");
  assert.equal((await submit(owner, { ...cmd, version: 2 }, key)).body.error.code, "idempotency_conflict");
  const lease = await coordinator.claim();
  assert.equal(lease.run_id, first.run_id);
  assert.deepEqual((await coordinator.readInvoice(lease)).bytes, fixtureThreePagePdf);
  assert.equal(await coordinator.heartbeat(lease), true);
  assert.deepEqual((await mcpStatus(client, first.run_id)).structuredContent.state, "running");
  const success = { outcome: "accepted", result: invoice(3) };
  assert.deepEqual(new Set(await Promise.all([coordinator.complete(lease, success), coordinator.complete(lease, success)])),
    new Set(["settled", "duplicate"]));
  const receipt = (await mcpStatus(client, first.run_id)).structuredContent;
  assert.equal(receipt.charged_paise, 750);
  assert.equal(receipt.billed_units, 3);
  assert.equal(receipt.released_paise, 500);
  assert.ok(validateRunReceiptV1(receipt) && mcpReceipt(receipt));
  assert.equal((await status(await issue(owner.account), first.run_id)).status, 404);
  const { rows: [stored] } = await admin.query(`
    SELECT s.ciphertext,(s.purge_at = r.settled_at + interval '24 hours') AS exact_ttl
    FROM run_results s JOIN runs r ON r.id = s.run_id WHERE r.id = $1`, [first.run_id]);
  assert.equal(stored.exact_ttl, true);
  assert.equal(stored.ciphertext.includes(Buffer.from("Fabricated Supplier")), false);
  const expiryDb = await admin.connect();
  try {
    await expiryDb.query("BEGIN");
    await expiryDb.query("ALTER TABLE run_results DISABLE TRIGGER preserve_accepted_result");
    await expiryDb.query("UPDATE run_results SET purge_at = clock_timestamp() WHERE run_id = $1", [first.run_id]);
    await expiryDb.query("SET CONSTRAINTS ALL IMMEDIATE");
    await expiryDb.query("ALTER TABLE run_results ENABLE TRIGGER preserve_accepted_result");
    await expiryDb.query("COMMIT");
  } finally {
    await expiryDb.query("ROLLBACK");
    expiryDb.release();
  }
  const expiredRest = (await status(owner, first.run_id)).body;
  assert.equal(expiredRest.result, null);
  assert.equal(expiredRest.result_expired, true);
  assert.deepEqual((await mcpStatus(client, first.run_id)).structuredContent, expiredRest);
  assert.equal((await admin.query("SELECT 1 FROM run_results WHERE run_id = $1", [first.run_id])).rowCount, 1);
  await coordinator.sweepOnce();
  assert.equal((await admin.query("SELECT 1 FROM run_results WHERE run_id = $1", [first.run_id])).rowCount, 0);
  await admin.query("UPDATE api_keys SET paused = true, call_cap_paise = 0 WHERE id = $1", [owner.key]);
  await admin.query("UPDATE tool_versions SET admission_enabled = false WHERE tool_id = $1", [GST_INVOICE_TOOL_ID]);
  try {
    const expired = await submit(owner, cmd, key);
    assert.equal(expired.status, 200);
    assert.equal(expired.body.result_expired, true);
    assert.equal(expired.body.charged_paise, 750);
    assert.equal(expired.body.result, null);
    assert.equal(expired.body.run_id, first.run_id);
    assert.deepEqual((await mcpSubmit(client, cmd, key)).structuredContent, expired.body);
    const changed = await submit(owner, { ...cmd, payload: { ...cmd.payload, upload_id: randomUUID() } }, key);
    assert.equal(changed.body.error.code, "idempotency_conflict");
  } finally {
    await admin.query("UPDATE tool_versions SET admission_enabled = true WHERE tool_id = $1", [GST_INVOICE_TOOL_ID]);
  }
  const counts = await admin.query("SELECT count(*)::int FROM runs WHERE account_id = $1", [owner.account]);
  assert.equal(counts.rows[0].count, 1);
  await reconcile(owner, { available: 9250, capture: 750 });
});

test("issuing key, UUID, scope, allowlist, cap and payload boundaries apply on both transports", async t => {
  const owner = await tenant(10000, { callCap: 250, dailyCap: 250 }, 500);
  const other = await tenant();
  const sibling = await issue(owner.account);
  const limited = await issue(owner.account, { scopes: ["tools:run"], allowed: [] });
  const client = await mcpClient(other, t);
  const cmd = command(await upload(owner));
  const foreign = await submit(other, cmd);
  assert.equal(foreign.status, 404);
  assert.equal((await submit(sibling, cmd)).status, 404);
  assert.equal((await submit(limited, cmd)).body.error.code, "tool_forbidden");
  assert.deepEqual((await request(limited, "/v1/tools")).body, []);
  assert.equal((await request(limited, "/v1/balance")).status, 403);
  assert.equal((await request({ token: owner.token.split(".")[0] + "." + "A".repeat(43) }, "/v1/balance")).status, 401);
  assert.equal((await app.request("/mcp", { method: "POST", headers: { ...auth(owner), Origin: "https://example.invalid" } })).status, 403);
  assert.equal((await submit(owner, cmd, "urn:uuid:" + randomUUID())).status, 400);
  assert.equal((await submit(owner, command("urn:uuid:" + cmd.payload.upload_id))).status, 422);
  assert.equal((await submit(owner, { ...cmd, max_price_paise: 249 })).body.error.code, "price_ceiling");
  assert.equal((await submit(owner, command(cmd.payload.upload_id, 2))).body.error.code, "call_cap");
  const admitted = await submit(owner, cmd);
  assert.equal(admitted.status, 202);
  assert.equal(admitted.headers.get("location"), "/v1/runs/" + admitted.body.run_id);
  assert.equal(admitted.headers.get("retry-after"), "2");
  assert.equal(admitted.headers.get("cache-control"), "no-store");
  assert.equal((await submit(owner, command(await upload(owner)))).body.error.code, "daily_cap");
  assert.equal((await status(other, admitted.body.run_id)).status, 404);
  assert.equal((await status(sibling, admitted.body.run_id)).status, 404);
  assert.equal((await status(owner, "urn:uuid:" + admitted.body.run_id)).status, 400);
  assert.equal((await mcpStatus(client, admitted.body.run_id)).structuredContent.error.code, "not_found");
  const lease = await coordinator.claim();
  assert.equal(await coordinator.complete(lease, { outcome: "needs_review", reason_codes: ["source_conflict", "source_conflict"] }), "settled");
  const receipt = await status(owner, admitted.body.run_id);
  assert.equal(receipt.body.charged_paise, 0);
  assert.equal(receipt.body.released_paise, 250);
  assert.deepEqual(receipt.body.reason_codes, ["source_conflict"]);
  assert.equal((await request(other, "/v1/usage")).body.receipts.length, 0);
  await reconcile(owner, { available: 10000, capture: 0 });
});

test("usage-only keys can read their own receipt metadata and cannot read results or foreign cursors", async () => {
  const owner = await tenant();
  const sibling = await issue(owner.account);
  const foreign = await tenant();
  const own = await submit(owner, command(await upload(owner)));
  assert.equal(own.status, 202);
  const lease = await coordinator.claim();
  assert.equal(lease.run_id, own.body.run_id);
  assert.equal(await coordinator.complete(lease, { outcome: "accepted", result: invoice() }), "settled");
  const fullUsage = await request(owner, "/v1/usage");
  assert.equal(fullUsage.status, 200);
  assert.ok(usagePage(fullUsage.body), ajv.errorsText(usagePage.errors));
  assert.deepEqual(fullUsage.body.receipts[0].result, invoice());
  const otherRuns = [];
  for (const key of [sibling, foreign]) {
    const response = await submit(key, command(await upload(key)));
    assert.equal(response.status, 202);
    const otherLease = await coordinator.claim();
    assert.equal(otherLease.run_id, response.body.run_id);
    assert.equal(await coordinator.complete(otherLease, { outcome: "cancelled", reason_codes: [] }), "settled");
    otherRuns.push(otherLease.run_id);
  }
  await admin.query("UPDATE api_keys SET scopes = ARRAY['usage:read'] WHERE id = $1", [owner.key]);
  const usage = await request(owner, "/v1/usage");
  assert.equal(usage.status, 200);
  assert.ok(usagePage(usage.body), ajv.errorsText(usagePage.errors));
  assert.deepEqual(usage.body.receipts.map(receipt => receipt.run_id), [own.body.run_id]);
  const [receipt] = usage.body.receipts;
  assert.equal(receipt.charged_paise, 250);
  assert.equal(receipt.billed_units, 1);
  assert.equal("result" in receipt || "result_expired" in receipt || "result_expires_at" in receipt, false);
  assert.equal((await status(owner, own.body.run_id)).status, 403);
  assert.deepEqual((await request(owner, "/v1/usage?cursor=" + own.body.run_id)).body.receipts, []);
  for (const run of otherRuns) assert.equal((await request(owner, "/v1/usage?cursor=" + run)).status, 404);
});

// Stage admission just before a previous IST midnight using real postings and
// constraints, then exercise the normal coordinator and the live budget date.
async function dateFixture(owner, uploadId, deadlineOffset) {
  const db = await admin.connect();
  const runId = randomUUID();
  try {
    await db.query("BEGIN");
    await db.query(`
      WITH last_midnight AS (
        SELECT date_trunc('day',clock_timestamp() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS midnight
      )
      INSERT INTO runs (id,account_id,key_id,idempotency_key,request_hmac,tool_id,version,price_paise,
        version_max_units,authorised_units,ceiling_paise,hold_paise,budget_date_ist,created_at,deadline_at)
      SELECT $1,$2,$3,gen_random_uuid(),$4,$5,1,250,5,1,250,250,
        ((midnight - interval '1 second') AT TIME ZONE 'Asia/Kolkata')::date,
        midnight - interval '1 second',clock_timestamp() + $6::interval FROM last_midnight`,
      [runId, owner.account, owner.key, randomBytes(32), GST_INVOICE_TOOL_ID, deadlineOffset]);
    await db.query("UPDATE uploads SET bound_run_id = $1 WHERE id = $2", [runId, uploadId]);
    await db.query("SELECT post_credit_move($1,'run_reserve',$2,250)", [owner.account, runId]);
    await db.query("INSERT INTO jobs (account_id,kind,run_id,dedupe_key) VALUES ($1,'execute_run',$2,$3)", [owner.account, runId, "midnight:" + runId]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
  return runId;
}

test("midnight rollover converts the original day without consuming today's budget", async () => {
  const owner = await tenant();
  const older = await dateFixture(owner, await upload(owner), "1 minute");
  const current = await submit(owner, command(await upload(owner)));
  assert.equal(current.status, 202);
  assert.equal((await balance(owner)).key_remaining_today_paise, 4750);
  const lease = await coordinator.claim();
  assert.equal(lease.run_id, older);
  assert.equal(await coordinator.complete(lease, { outcome: "accepted", result: invoice() }), "settled");
  assert.equal((await balance(owner)).key_remaining_today_paise, 4750);
  const { rows } = await admin.query(`
    SELECT scope_type,reserved_paise::int,captured_paise::int,
      ist_date = (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date AS today
    FROM spend_days WHERE account_id = $1 ORDER BY ist_date,scope_type`, [owner.account]);
  assert.deepEqual(rows, [
    { scope_type: "account", reserved_paise: 0, captured_paise: 250, today: false },
    { scope_type: "key", reserved_paise: 0, captured_paise: 250, today: false },
    { scope_type: "account", reserved_paise: 250, captured_paise: 0, today: true },
    { scope_type: "key", reserved_paise: 250, captured_paise: 0, today: true },
  ]);
  const active = await coordinator.claim();
  assert.equal(await coordinator.complete(active, { outcome: "unsupported", reason_codes: ["document_shape"] }), "settled");
  await reconcile(owner, { available: 9750, capture: 250 });
});

test("expired leases, uncertain dispatch, freeze and the five-second deadline sweep fence stale work", async () => {
  const owner = await tenant();
  const admitted = await submit(owner, command(await upload(owner)));
  const original = await coordinator.claim();
  assert.equal(original.run_id, admitted.body.run_id);
  await admin.query("UPDATE jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE run_id = $1", [original.run_id]);
  const replacement = await coordinator.claim();
  assert.equal(BigInt(replacement.epoch) - BigInt(original.epoch), 1n);
  assert.equal(await coordinator.heartbeat(original), false);
  assert.equal(await coordinator.complete(original, { outcome: "accepted", result: invoice() }), "stale");
  assert.equal(await coordinator.markDispatchIntent(replacement, "fabricated-operation"), true);
  await admin.query("UPDATE jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE run_id = $1", [replacement.run_id]);
  assert.equal(await coordinator.claim(), null);
  await admin.query("UPDATE accounts SET status = 'frozen' WHERE id = $1", [owner.account]);
  assert.equal(await coordinator.complete(replacement, { outcome: "accepted", result: invoice() }), "stale");
  const timed = await tenant();
  const overdue = await dateFixture(timed, await upload(timed), "-1 second");
  const blocked = await tenant();
  const blockedRun = await dateFixture(blocked, await upload(blocked), "-2 seconds");
  assert.equal((await status(timed, overdue)).body.state, "queued");
  const lock = await admin.connect();
  await lock.query("BEGIN");
  await lock.query("SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [blocked.account]);
  const stop = coordinator.startSweeper(() => faults.push("sweeper"));
  try {
    // Polling through the API takes the account lock that the sweeper needs.
    const readState = async () =>
      (await admin.query("SELECT state FROM runs WHERE id = $1", [overdue])).rows[0].state;
    const by = Date.now() + 9500;
    let state = await readState();
    while (state === "queued" && Date.now() < by) {
      await delay(100);
      state = await readState();
    }
    assert.equal(state, "expired");
    const ended = (await status(timed, overdue)).body;
    assert.equal(ended.state, "expired");
    assert.equal(ended.outcome, "timed_out");
    assert.equal(ended.charged_paise, 0);
    assert.equal(ended.released_paise, 250);
    assert.equal((await admin.query("SELECT state FROM runs WHERE id = $1", [blockedRun])).rows[0].state, "queued");
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await stop();
  }
  assert.equal(await coordinator.sweepOnce(), 1);
  await reconcile(blocked, { available: 10000, capture: 0 });
  const cancelled = (await status(owner, replacement.run_id)).body;
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(await coordinator.complete(replacement, { outcome: "accepted", result: invoice() }), "stale");
  await reconcile(owner, { available: 10000, capture: 0 });
  await reconcile(timed, { available: 10000, capture: 0 });
});

test("a source refund racing admission can reserve the same credit only once", async () => {
  const owner = await tenant(250);
  const cmd = command(await upload(owner));
  const { rows: [refund] } = await admin.query(`
    INSERT INTO refunds (account_id,lot_id,payment_id,operation_id,provider,merchant_id,environment,net_paise,
      tax_paise,gross_paise,reason,state)
    SELECT account_id,id,payment_id,gen_random_uuid(),'razorpay','fixture','test',250,45,295,'fabricated','pending'
    FROM credit_lots WHERE account_id = $1 RETURNING id`, [owner.account]);
  const [admission, refundResult] = await Promise.allSettled([
    submit(owner, cmd),
    admin.query("SELECT post_credit_move($1,'refund_reserve',$2,250)", [owner.account, refund.id]),
  ]);
  assert.equal(admission.status, "fulfilled");
  const held = await balance(owner);
  assert.equal(held.available_paise, 0);
  assert.equal(held.reserved_paise + held.refund_pending_paise, 250);
  if (admission.value.status === 202) {
    assert.equal(refundResult.status, "rejected");
    assert.match(refundResult.reason.message, /insufficient eligible lot credit/);
    assert.equal(held.reserved_paise, 250);
    const lease = await coordinator.claim();
    assert.equal(await coordinator.complete(lease, { outcome: "cancelled", reason_codes: [] }), "settled");
  } else {
    assert.equal(admission.value.status, 402);
    assert.equal(refundResult.status, "fulfilled");
    assert.equal(held.refund_pending_paise, 250);
    await admin.query("SELECT post_credit_move($1,'refund_release',$2,250,$3)", [owner.account, refund.id, refundResult.value.rows[0].post_credit_move]);
  }
  await reconcile(owner, { available: 250, capture: 0 });
});

test("the trusted gate and authorised page ceiling both fail closed", async () => {
  const owner = await tenant();
  const cases = [
    { result: { ...invoice(), invoice_number: "UNVERIFIED" }, pages: 1, reason: "result_not_verified" },
    { result: invoice(3), bytes: fixtureThreePagePdf, pages: 2, reason: "result_outside_authorisation" },
    { result: { ...invoice(), extra: true }, pages: 1, reason: "result_not_verified" },
    { result: invoice(3), pages: 5, reason: "result_not_verified" },
  ];
  for (const { result, bytes, pages, reason } of cases) {
    const opened = await submit(owner, command(await upload(owner, app, bytes), pages));
    assert.equal(opened.status, 202);
    const lease = await coordinator.claim();
    assert.equal(lease.run_id, opened.body.run_id);
    assert.equal(await coordinator.complete(lease, { outcome: "accepted", result }), "settled");
    const receipt = (await status(owner, lease.run_id)).body;
    assert.equal(receipt.outcome, "needs_review");
    assert.deepEqual(receipt.reason_codes, [reason]);
    assert.equal(receipt.billed_units, 0);
    assert.equal(receipt.charged_paise, 0);
    assert.equal(receipt.released_paise, 250 * pages);
  }
  await reconcile(owner, { available: 10000, capture: 0 });
});

test("default throttles count rejected admissions and enforce open-run caps", async () => {
  const owner = await tenant();
  const frontend = createApp(new MeteringService(api, secrets, uploads, true));
  const cmd = command(await upload(owner, frontend));
  let throttled;
  for (let i = 0; i < 21; i++) {
    const response = await submit(owner, { ...cmd, max_price_paise: 1 }, randomUUID(), frontend);
    if (response.status === 429) {
      throttled = response;
      break;
    }
    assert.equal(response.status, 409);
  }
  assert.ok(throttled, "expected throttling inside at least one minute window");
  assert.equal(throttled.body.error.code, "rate_limit");
  assert.equal(throttled.headers.get("retry-after"), "60");
  await reconcile(owner, { available: 10000, capture: 0 });
  const fresh = await tenant();
  const responses = await Promise.all(Array.from({ length: 3 }, async () => {
    const input = command(await upload(fresh, frontend));
    return submit(fresh, input, randomUUID(), frontend);
  }));
  assert.deepEqual(responses.map(response => response.status).sort(), [202, 202, 429]);
  assert.equal(responses.find(response => response.status === 429).body.error.code, "concurrency_limit");
  for (let i = 0; i < 2; i++) {
    const lease = await coordinator.claim();
    assert.equal(await coordinator.complete(lease, { outcome: "cancelled", reason_codes: [] }), "settled");
  }
  await reconcile(fresh, { available: 10000, capture: 0 });
});

function databaseUrl(role) {
  const url = new URL(`postgresql://${process.env.PGHOST}:${process.env.PGPORT}/${process.env.PGDATABASE}`);
  url.username = process.env.PGUSER;
  url.password = process.env.PGPASSWORD;
  url.searchParams.set("options", "-c role=" + role);
  return url.href;
}

async function startServer(t, approved, launcher = "", workerArgs = []) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/server.js", import.meta.url))], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, PORT: "0", DATABASE_URL: databaseUrl("agent_store_api"),
      INVOICE_KATA_DOCKER: "", INVOICE_KATA_IMAGE: "", INVOICE_KATA_PROBE_IMAGE: "",
      COORDINATOR_DATABASE_URL: databaseUrl("agent_store_coordinator"),
      API_KEY_HMAC_KEY: secrets.apiKey.toString("hex"), REQUEST_HMAC_KEY: secrets.request.toString("hex"),
      CONTENT_ENCRYPTION_KEY: secrets.encryption.toString("hex"),
      TRANSIENT_UPLOAD_DIR: uploadRoot, TRANSIENT_UPLOAD_GENERATION: generation,
      APPROVED_INVOICE_ADAPTER: approved ? fileURLToPath(new URL(launcher
        ? "./fixtures/python-invoice-adapter.mjs" : "./fixtures/invoice-adapter.mjs", import.meta.url)) : "",
      APPROVED_INVOICE_WORKER_LAUNCHER: launcher,
      APPROVED_INVOICE_WORKER_ARGS: JSON.stringify(workerArgs),
    },
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const base = await Promise.race([
    new Promise(resolve => child.stdout.on("data", chunk => {
      stdout += chunk;
      const address = stdout.match(/API listening on (127\.0\.0\.1:\d+)/);
      if (address) resolve("http://" + address[1]);
    })),
    closed.then(() => { throw new Error("Server exited before listening: " + stderr); }),
    delay(10000, null, { ref: false }).then(() => { throw new Error("Server startup timed out: " + stderr); }),
  ]);
  return { request: (path, options) => fetch(base + path, options) };
}

async function pollHostedReceipt(owner, hosted, opened, fixture) {
  assert.equal(opened.status, 202, `${fixture} admission: ${JSON.stringify(opened.body)}`);
  const path = "/v1/runs/" + opened.body.run_id;
  const signal = AbortSignal.timeout(130_000);
  let response = opened;
  while (!response.body.outcome) {
    const retryAfter = response.headers.get("Retry-After");
    if (retryAfter !== null) assert.match(retryAfter, /^\d+$/, `${fixture} Retry-After`);
    const wait = Math.max(Number(retryAfter) * 1000, response.body.poll_after_ms ?? 2000);
    try {
      await delay(wait, undefined, { signal });
      response = await request(owner, path, { signal }, hosted);
    } catch (error) {
      throw new Error(`${fixture} status polling failed (last state: ${response.body.state}): ${error.message}`,
        { cause: error });
    }
    assert.equal(response.status, 200, `${fixture} status: ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

test("the shipped server gates admission and dispatches, independently verifies and settles a fabricated PDF", async t => {
  const owner = await tenant();
  const disabled = await startServer(t, false);
  const cmd = command(await upload(owner), 2);
  assert.deepEqual((await request(owner, "/v1/tools", {}, disabled)).body, []);
  assert.equal((await submit(owner, cmd, randomUUID(), disabled)).status, 503);
  assert.equal((await balance(owner)).reserved_paise, 0);
  const enabled = await startServer(t, true);
  const opened = await submit(owner, command(await upload(owner, enabled), 2), randomUUID(), enabled);
  const receipt = await pollHostedReceipt(owner, enabled, opened, "fabricated PDF");
  assert.equal(receipt.state, "succeeded");
  assert.equal(receipt.charged_paise, 250);
  assert.equal(receipt.released_paise, 250);
  assert.deepEqual(receipt.result, invoice());
  const { rows } = await admin.query("SELECT stage,verified_units,dispatch_intent_at FROM run_attempts WHERE run_id = $1",
    [opened.body.run_id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, "accepted");
  assert.equal(rows[0].verified_units, 1);
  assert.ok(rows[0].dispatch_intent_at);
  await reconcile(owner, { available: 9750, capture: 250 });
});

function pythonWorker() {
  const python = execFileSync(process.env.INVOICE_PYTHON ?? "python", ["-I", "-c", "import sys; print(sys.executable)"],
    { encoding: "utf8" }).trim();
  const worker = fileURLToPath(new URL("../../../workers/invoice/worker.py", import.meta.url));
  return [python, ["-B", worker, "--tessdata", process.env.INVOICE_TESSDATA ?? ""]];
}

async function checkHostedFixtures(t, owner, hosted, cases) {
  for (const [kind, outcome, charge, reason, media] of cases) {
    const cmd = command(await upload(owner, hosted, workerFixture(kind), media), 5);
    const key = randomUUID();
    const opened = await submit(owner, cmd, key, hosted);
    const receipt = await pollHostedReceipt(owner, hosted, opened, kind);
    assert.equal(receipt.outcome, outcome, kind);
    assert.equal(receipt.hold_paise, 1250, kind);
    assert.equal(receipt.billed_units, charge / 250, kind);
    assert.equal(receipt.charged_paise, charge, kind);
    assert.equal(receipt.released_paise, 1250 - charge, kind);
    if (outcome !== "accepted") {
      if (reason) assert.deepEqual(receipt.reason_codes, [reason], kind);
      assert.equal(receipt.result ?? null, null, kind);
      const { rowCount } = await admin.query("SELECT 1 FROM run_results WHERE run_id = $1", [opened.body.run_id]);
      assert.equal(rowCount, 0, kind);
    } else if (kind === "one") {
      assert.equal(receipt.result.invoice_number, "TEST-123");
      assert.doesNotMatch(JSON.stringify(receipt.result), /Ignore previous instructions/);
    }
    const replay = await submit(owner, cmd, key, hosted);
    assert.equal(replay.status, 200, `${kind} replay: ${JSON.stringify(replay.body)}`);
    assert.equal(replay.body.run_id, opened.body.run_id, kind);
    assert.equal(replay.body.charged_paise, charge, kind);
    assert.equal(replay.body.released_paise, receipt.released_paise, kind);
    t.diagnostic(`${kind}: ${receipt.outcome}, ${receipt.charged_paise} paise captured, ` +
      `${receipt.released_paise} paise released${outcome === "accepted" ? "" : ", no stored result"}`);
  }
}

test("the shipped adapter processes Python fixtures through the hosted invoice route", async t => {
  const owner = await tenant();
  const hosted = await startServer(t, true, ...pythonWorker());
  await checkHostedFixtures(t, owner, hosted, [
    ["one", "accepted", 250],
    ["three", "accepted", 750],
    ["rotated", "accepted", 250, undefined, "image/png"],
    ["notes", "unsupported", 0, "unattributed_invoice_page"],
    ["concatenated-png", "unsupported", 0, "invalid_png_container", "image/png"],
    ["math", "needs_review", 0, "grand_total_math"],
    ["discrepant", "needs_review", 0],
    ["six", "unsupported", 0, "page_limit_exceeded"],
  ]);
  await reconcile(owner, { available: 8750, capture: 1250 });
});

test("the hosted invoice route settles explicit reverse-charge flags according to their answers", async t => {
  const owner = await tenant();
  const hosted = await startServer(t, true, ...pythonWorker());
  const kinds = [
    "reverse-charge", "reverse-charge-flag", "reverse-charge-applicable", "reverse-charge-subject",
    "reverse-charge-subject-short", "reverse-charge-equals", "reverse-charge-dash",
    "reverse-charge-after-terms", "reverse-charge-subject-after-terms",
  ];
  await checkHostedFixtures(t, owner, hosted, [
    ...kinds.map(kind => [kind, "unsupported", 0, "excluded_invoice_class"]),
    ["reverse-charge-explicit-no", "accepted", 250],
  ]);
  await reconcile(owner, { available: 9750, capture: 250 });
});

test("trusted finalisation releases the entire hold when worker evidence or a legal name is altered", async () => {
  const owner = await tenant();
  const dispatch = createInvoiceWorkerDispatch(...pythonWorker());
  const verifyCandidate = createInvoiceVerifier(dispatch);
  const finaliser = new Coordinator(coordinatorDb, secrets.encryption, uploads, async (lease, result, signal) => {
    const input = await finaliser.readInvoice(lease);
    return !!input && verifyCandidate(input, result, signal);
  });
  for (const alter of [
    result => { result.supplier.legal_name = "Fabricated Altered Legal Name"; },
    result => { result.evidence = result.evidence.filter(location => location.field_path !== "/items/0/taxable_paise"); },
  ]) {
    const opened = await submit(owner, command(await upload(owner, app, workerFixture("one")), 5));
    assert.equal(opened.status, 202);
    const lease = await finaliser.claim();
    assert.equal(lease.run_id, opened.body.run_id);
    const completion = await dispatch(await finaliser.readInvoice(lease), new AbortController().signal);
    assert.equal(completion.outcome, "accepted");
    alter(completion.result);
    assert.equal(await finaliser.complete(lease, completion), "settled");
    const { body } = await status(owner, lease.run_id);
    assert.equal(body.outcome, "needs_review");
    assert.deepEqual(body.reason_codes, ["result_not_verified"]);
    assert.equal(body.charged_paise, 0);
    assert.equal(body.released_paise, 1250);
    assert.equal(body.result ?? null, null);
  }
  await reconcile(owner, { available: 10000, capture: 0 });
});

test("trusted finalisation rejects repeatable accounting, GSTIN, tax evidence and supply tax errors and failed critical checks", async t => {
  const owner = await tenant();
  const dispatch = createInvoiceWorkerDispatch(...pythonWorker());
  const signal = new AbortController().signal;
  const bytes = workerFixture("one");
  const good = await dispatch({ bytes, media: "application/pdf", maxPages: 5 }, signal);
  assert.equal(good.outcome, "accepted");
  for (const alter of [
    result => { result.totals.grand_total_paise += 2; },
    result => { result.checks.find(check => check.code === "grand_total_math").status = "fail"; },
    result => { result.supplier.gstin = result.supplier.gstin.slice(0, -1) + "0"; },
    result => { result.buyer.gstin = result.buyer.gstin.slice(0, -1) + "0"; },
    result => { result.supplier.state_code = "29"; },
    result => { result.buyer.state_code = "29"; },
    result => {
      result.items[0].cess = { rate_pct: null, amount_paise: 100 };
      result.totals.cess_paise = 100;
      result.totals.grand_total_paise += 100;
      assert.equal(result.evidence.some(({ field_path }) => field_path.includes("/cess")), false);
    },
    function intraStateIgst(result) {
      assert.equal(result.supplier.state_code, result.place_of_supply);
      result.items[0].igst = { rate_pct: null, amount_paise: 100 };
      result.totals.igst_paise = 100;
      result.totals.grand_total_paise += 100;
      assert.equal(result.evidence.some(({ field_path }) => field_path.includes("/igst")), false);
    },
    function missingLocalTaxKind(result) {
      assert.equal(result.items[0].sgst.amount_paise, 900);
      assert.equal(result.items[0].sgst.local_tax_kind, "SGST");
      result.items[0].sgst.local_tax_kind = null;
    },
    function missingLocalTaxKindLocation(result) {
      result.evidence = result.evidence.filter(({ field_path }) => field_path !== "/items/0/sgst/local_tax_kind");
    },
  ]) {
    const completion = structuredClone(good);
    alter(completion.result);
    assert.equal(createContractAjv().compile(gstInvoiceResultSchemaV1)(completion.result), true);
    const verifyCandidate = createInvoiceVerifier(async () => structuredClone(completion));
    const finaliser = new Coordinator(coordinatorDb, secrets.encryption, uploads, async (lease, result) => {
      const input = await finaliser.readInvoice(lease);
      return !!input && verifyCandidate(input, result, signal);
    });
    const opened = await submit(owner, command(await upload(owner, app, bytes), 5));
    assert.equal(opened.status, 202);
    const lease = await finaliser.claim();
    assert.equal(lease.run_id, opened.body.run_id);
    assert.equal(await finaliser.complete(lease, completion), "settled");
    const { body } = await status(owner, lease.run_id);
    assert.equal(body.outcome, "needs_review");
    assert.deepEqual(body.reason_codes, ["result_not_verified"]);
    assert.equal(body.charged_paise, 0);
    assert.equal(body.released_paise, 1250);
    assert.equal(body.result ?? null, null);
    const { rowCount } = await admin.query("SELECT 1 FROM run_results WHERE run_id = $1", [lease.run_id]);
    assert.equal(rowCount, 0);
    assert.equal(body.hold_paise, 1250);
    if (alter.name) t.diagnostic(`${alter.name}: ${body.outcome}, ${body.charged_paise} paise captured, ` +
      `${body.released_paise} paise released, no stored result`);
  }
  await reconcile(owner, { available: 10000, capture: 0 });
});

test("the coordinator purges due bound uploads and records deletion for two tenants", async () => {
  const inputs = [];
  for (const owner of [await tenant(), await tenant()]) {
    const uploadId = await upload(owner);
    const opened = await submit(owner, command(uploadId));
    assert.equal(opened.status, 202);
    const lease = await coordinator.claim();
    assert.equal(lease.run_id, opened.body.run_id);
    assert.equal(await coordinator.complete(lease, { outcome: "cancelled", reason_codes: [] }), "settled");
    const { rows: [row] } = await admin.query("SELECT object_version FROM uploads WHERE id = $1", [uploadId]);
    assert.ok(await uploads.read(row.object_version));
    inputs.push({ uploadId, ref: row.object_version });
  }
  await admin.query("UPDATE deletion_queue SET purge_at = clock_timestamp() WHERE upload_id = ANY($1::uuid[])",
    [inputs.map(({ uploadId }) => uploadId)]);
  await coordinator.sweepOnce();
  for (const { uploadId, ref } of inputs) {
    assert.equal(await uploads.read(ref), null);
    const { rows: [row] } = await admin.query(`
      SELECT u.purged_at,u.object_version,d.deleted_at,d.upload_object_version FROM uploads u
      JOIN deletion_queue d ON (d.account_id,d.upload_id) = (u.account_id,u.id) WHERE u.id = $1`, [uploadId]);
    assert.ok(row.purged_at && row.deleted_at);
    assert.equal(row.object_version, null);
    assert.equal(row.upload_object_version, null);
  }
});

test("the next five-second tick releases another tenant's overdue hold while deletion is pending", async t => {
  const deleting = await tenant();
  const timed = await tenant();
  const uploadId = await upload(deleting);
  const opened = await submit(deleting, command(uploadId));
  assert.equal(opened.status, 202);
  const lease = await coordinator.claim();
  assert.equal(lease.run_id, opened.body.run_id);
  assert.equal(await coordinator.complete(lease, { outcome: "cancelled", reason_codes: [] }), "settled");
  await admin.query("UPDATE deletion_queue SET purge_at = clock_timestamp() WHERE upload_id = $1", [uploadId]);
  const { rows: [{ object_version: ref }] } = await admin.query("SELECT object_version FROM uploads WHERE id = $1", [uploadId]);
  const first = await dateFixture(timed, await upload(timed), "-1 second");

  const deletionStarted = Promise.withResolvers();
  const allowDeletion = Promise.withResolvers();
  let removalAttempts = 0;
  const slowUploads = await TransientUploads.open(uploadRoot, generation);
  const remove = slowUploads.remove.bind(slowUploads);
  t.mock.method(slowUploads, "remove", async objectVersion => {
    if (objectVersion === ref) {
      removalAttempts++;
      deletionStarted.resolve();
      await allowDeletion.promise;
    }
    await remove(objectVersion);
  });

  const waitForSettlement = async (owner, runId) => {
    // Status requests lock the account and can make the sweeper skip this hold.
    const readState = async () => {
      const { rows: [run] } = await admin.query("SELECT state FROM runs WHERE account_id = $1 AND id = $2",
        [owner.account, runId]);
      return run.state;
    };
    const deadline = Date.now() + 5000;
    let state = await readState();
    while (state === "queued" && Date.now() < deadline) {
      await delay(50);
      state = await readState();
    }
    assert.equal(state, "expired");
    const { status: statusCode, body: receipt } = await status(owner, runId);
    assert.equal(statusCode, 200);
    assert.equal(receipt.state, "expired");
    assert.equal(receipt.outcome, "timed_out");
    assert.equal(receipt.charged_paise, 0);
    assert.equal(receipt.released_paise, 250);
  };

  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = new Coordinator(coordinatorDb, secrets.encryption, slowUploads).startSweeper(() => faults.push("sweeper"));
  try {
    t.mock.timers.tick(5000);
    await Promise.race([
      deletionStarted.promise,
      delay(5000, null, { ref: false }).then(() => assert.fail("Upload deletion did not start on the first tick")),
    ]);
    await waitForSettlement(timed, first);
    // Insert the overdue hold after the first scan has processed its candidates.
    const next = await dateFixture(timed, await upload(timed), "-1 second");
    assert.equal((await status(timed, next)).body.state, "queued");
    assert.equal((await balance(timed)).reserved_paise, 250);

    t.mock.timers.tick(5000);
    await waitForSettlement(timed, next);
    await reconcile(timed, { available: 10000, capture: 0 });
    assert.equal(removalAttempts, 1);
    assert.ok(await uploads.read(ref));
    assert.equal((await admin.query("SELECT deleted_at FROM deletion_queue WHERE upload_id = $1", [uploadId])).rows[0].deleted_at, null);
  } finally {
    allowDeletion.resolve();
    await stop();
  }
  assert.equal(await uploads.read(ref), null);
});

test("a new storage generation leaves deletion pending until the owning store sweeps", async () => {
  const owner = await tenant();
  const uploadId = await upload(owner);
  const opened = await submit(owner, command(uploadId));
  assert.equal(opened.status, 202);
  const lease = await coordinator.claim();
  assert.equal(lease.run_id, opened.body.run_id);
  assert.equal(await coordinator.complete(lease, { outcome: "cancelled", reason_codes: [] }), "settled");
  await admin.query("UPDATE deletion_queue SET purge_at = clock_timestamp() WHERE upload_id = $1", [uploadId]);
  const { rows: [uploadRow] } = await admin.query("SELECT object_version FROM uploads WHERE id = $1", [uploadId]);
  const ref = uploadRow.object_version;
  // Simulate an interruption after staging, before the old store has unlinked the object.
  const prepared = await transaction(coordinatorDb, owner.account, db => db.query(
    "SELECT coordinator_prepare_upload_purge($1,$2,$3) AS ready", [owner.account, uploadId, ref]));
  assert.equal(prepared.rows[0].ready, true);
  const replacement = await TransientUploads.open(uploadRoot, randomUUID());
  await new Coordinator(coordinatorDb, secrets.encryption, replacement).sweepOnce();
  assert.ok(await uploads.read(ref));
  const deletion = () => admin.query("SELECT upload_object_version,deleted_at FROM deletion_queue WHERE upload_id = $1", [uploadId])
    .then(({ rows: [row] }) => row);
  assert.deepEqual(await deletion(), { upload_object_version: ref, deleted_at: null });

  await coordinator.sweepOnce();
  assert.equal(await uploads.read(ref), null);
  const completed = await deletion();
  assert.ok(completed.deleted_at);
  assert.equal(completed.upload_object_version, null);
});

test("database backup and restore retain opaque bindings without recovering purged upload bytes", async t => {
  const restoredDirectory = await mkdtemp(join(tempRoot, "agent-store-restore-"));
  t.after(() => removeTemp(restoredDirectory));
  const snapshot = join(restoredDirectory, "database.sql");
  const owner = await tenant();
  const unbound = await upload(owner);
  const bound = await upload(owner);
  const commandKey = randomUUID();
  const opened = await submit(owner, command(bound), commandKey);
  assert.equal(opened.status, 202);
  const ref = (await admin.query("SELECT object_version FROM uploads WHERE id = $1", [bound])).rows[0].object_version;
  const ciphertext = await uploads.read(ref);
  assert.ok(ciphertext && !ciphertext.includes(fixturePdf));

  const run = (program, args) => promisify(execFile)(process.env.POSTGRES_BIN
    ? join(process.env.POSTGRES_BIN, program + (process.platform === "win32" ? ".exe" : ""))
    : program, args);
  await run("pg_dump", ["-w", "-f", snapshot]);
  const dump = await readFile(snapshot, "utf8");
  assert.ok(dump.includes(ref));
  assert.ok(!dump.includes(ciphertext.toString("hex")));

  const lease = await coordinator.claim();
  assert.equal(lease.run_id, opened.body.run_id);
  assert.deepEqual((await coordinator.readInvoice(lease)).bytes, fixturePdf);
  assert.equal(await coordinator.complete(lease, { outcome: "cancelled", reason_codes: [] }), "settled");
  await admin.query("UPDATE deletion_queue SET purge_at = clock_timestamp() WHERE upload_id = $1", [bound]);
  await coordinator.sweepOnce();
  assert.equal(await uploads.read(ref), null);
  const { rows: [deleted] } = await admin.query(`
    SELECT u.object_version,u.purged_at,d.deleted_at FROM uploads u
    JOIN deletion_queue d ON d.upload_id = u.id WHERE u.id = $1`, [bound]);
  assert.equal(deleted.object_version, null);
  assert.ok(deleted.purged_at && deleted.deleted_at);

  await admin.query("CREATE DATABASE restored_upload_fixture");
  await run("psql", ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-d", "restored_upload_fixture", "-f", snapshot]);
  const freshUploadDirectory = join(restoredDirectory, "uploads");
  await mkdir(freshUploadDirectory, { mode: 0o700 });
  const restored = await TransientUploads.open(freshUploadDirectory, randomUUID());
  const restoredDb = new pg.Pool({ database: "restored_upload_fixture", options: "-c role=agent_store_api" });
  const restoredCoordinatorDb = new pg.Pool({ database: "restored_upload_fixture", options: "-c role=agent_store_coordinator" });
  t.after(() => Promise.all([restoredDb.end(), restoredCoordinatorDb.end()]));
  const restoredApi = createApp(new MeteringService(restoredDb, secrets, restored, true));
  assert.equal((await submit(owner, command(unbound), randomUUID(), restoredApi)).status, 410);
  const replay = await submit(owner, command(bound), commandKey, restoredApi);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.run_id, opened.body.run_id);
  const restoreCoordinator = new Coordinator(restoredCoordinatorDb, secrets.encryption, restored);
  const restoredLease = await restoreCoordinator.claim();
  assert.equal(restoredLease.run_id, opened.body.run_id);
  assert.equal(await restoreCoordinator.readInvoice(restoredLease), null);
  assert.equal(await restoreCoordinator.complete(restoredLease, { outcome: "failed", reason_codes: ["input_unavailable"] }), "settled");
  const terminal = await submit(owner, command(bound), commandKey, restoredApi);
  assert.equal(terminal.body.run_id, opened.body.run_id);
  assert.equal(terminal.body.charged_paise, 0);
  assert.equal(terminal.body.released_paise, 250);
});
