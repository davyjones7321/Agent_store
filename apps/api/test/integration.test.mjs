import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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
import { keyDigest, transaction } from "../dist/db.js";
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

async function tenant(available = 10000, policy, cap = 5000) {
  const db = await admin.connect();
  const account = randomUUID();
  try {
    await db.query("BEGIN");
    await db.query("INSERT INTO accounts (id,legal_name,billing_state,daily_cap_paise) VALUES ($1,'Fabricated tenant','27',$2)", [account, cap]);
    await db.query("INSERT INTO members VALUES ($1,'fixture-owner','owner')", [account]);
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
    if (available < 10000) {
      const net = 10000 - available;
      const tax = Math.round(net * 1800 / 10000);
      const { rows: [refund] } = await db.query(`
        INSERT INTO refunds (account_id,lot_id,payment_id,operation_id,provider,merchant_id,environment,net_paise,
          tax_paise,gross_paise,reason,state)
        SELECT account_id,id,payment_id,gen_random_uuid(),'razorpay','fixture','test',$3,$4,$5,'fabricated','pending'
        FROM credit_lots WHERE (account_id,payment_id) = ($1,$2) RETURNING id`, [account, payment.id, net, tax, net + tax]);
      await db.query("SELECT post_credit_move($1,'refund_reserve',$2,$3)", [account, refund.id, net]);
      await db.query("UPDATE refunds SET state = 'succeeded',provider_refund_id = id::text,resolved_at = clock_timestamp() WHERE id = $1", [refund.id]);
      await db.query("SELECT post_credit_move($1,'refund_settle',$2,$3)", [account, refund.id, net]);
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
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
