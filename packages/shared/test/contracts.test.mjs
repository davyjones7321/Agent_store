import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  canonicalRequestDigest, canonicalRequestJson, createContractAjv, FAILURE_OUTCOMES, GST_INVOICE_TOOL_ID,
  gstInvoiceInputSchemaV1, gstInvoiceResultSchemaV1, istBudgetDate, MCP_TOOL_NAMES, mcpToolsV1,
  restSchemasV1, validateGstInvoiceInputV1, validateGstInvoiceResultV1, validateRunReceiptV1,
} from "../dist/index.js";

const uploadId = "5ee99b22-ddbf-43aa-ba29-75e5768abb6d";
const runId = "b027105c-6e08-4de1-a7b9-a3225d30a078";
const idempotencyKey = "1744b247-68ae-4973-b01c-884f00e465cd";
const stamp = "2026-12-14T18:31:00Z";
const upload = { upload_id: uploadId, max_pages: 5 };
const body = { version: 1, max_price_paise: 1250, payload: upload };
const command = { tool_id: GST_INVOICE_TOOL_ID, ...body };
const activeReceipt = {
  run_id: runId, tool_id: GST_INVOICE_TOOL_ID, version: 1, state: "queued",
  hold_paise: 1250, reserved_paise: 1250, charged_paise: 0, released_paise: 0, poll_after_ms: 2000,
};
const receiptIdentity = { run_id: runId, tool_id: GST_INVOICE_TOOL_ID, version: 1, hold_paise: 1250 };
const zero = { rate_pct: null, amount_paise: 0 };
const invoice = {
  supplier: { legal_name: "Fabricated Supplier", gstin: "27AAAAA0000A1Z0", state_code: "27" },
  buyer: { legal_name: "Fabricated Buyer", gstin: "27BBBBB0000B1Z0", state_code: "27" },
  invoice_number: "00047",
  invoice_date: "2024-02-29",
  place_of_supply: "27",
  currency: "INR",
  pages: 3,
  items: [{
    description: "Fabricated line", hsn_sac: "0012", qty: "1.2500", taxable_paise: 10000,
    cgst: { rate_pct: "9", amount_paise: 900 },
    sgst: { rate_pct: "9", amount_paise: 900, local_tax_kind: "SGST" },
    igst: zero, cess: zero,
  }],
  totals: {
    taxable_paise: 10000, cgst_paise: 900, sgst_paise: 900, igst_paise: 0, cess_paise: 0,
    other_charges_paise: 0, discount_paise: 0, round_off_paise: -1, grand_total_paise: 11799,
  },
  evidence: [
    { field_path: "/invoice_number", page: 1, span_id: "fabricated-1" },
    { field_path: "/totals/grand_total_paise", page: 3, bbox: [0.2, 0.2, 1, 1] },
  ],
  checks: [{ code: "grand_total", field_path: "/totals/grand_total_paise", status: "pass", delta_paise: 0 }],
  pipeline_version: "fixture-1",
  schema_version: 1,
};

const ajv = createContractAjv();
const validators = Object.fromEntries(Object.entries(restSchemasV1).map(([name, schema]) => [name, ajv.compile(schema)]));

test("compiles every published REST, tool and MCP schema with strict Ajv", () => {
  assert.equal(ajv.compile(gstInvoiceInputSchemaV1)(upload), true);
  assert.equal(ajv.compile(gstInvoiceResultSchemaV1)(invoice), true);
  assert.deepEqual(Object.keys(mcpToolsV1), MCP_TOOL_NAMES);
  for (const tool of Object.values(mcpToolsV1)) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.outputSchema.type, "object");
    assert.equal(typeof ajv.compile(tool.inputSchema), "function");
    assert.equal(typeof ajv.compile(tool.outputSchema), "function");
  }
});

test("REST and MCP enforce the same invoice submission boundaries", () => {
  const rest = validators.submitInvoice;
  const mcp = ajv.compile(mcpToolsV1.call_tool.inputSchema);
  for (const [input, valid] of [
    [body, true],
    [{ ...body, max_price_paise: Number.MAX_SAFE_INTEGER }, true],
    [{ ...body, max_price_paise: Number.MAX_SAFE_INTEGER + 1 }, false],
    [{ ...body, max_price_paise: -1 }, false],
    [{ ...body, max_price_paise: 5.5 }, false],
    [{ ...body, version: 2 }, false],
    [{ ...body, extra: "reject" }, false],
    [{ ...body, payload: { ...upload, max_pages: 1 } }, true],
    [{ ...body, payload: { ...upload, max_pages: 0 } }, false],
    [{ ...body, payload: { ...upload, max_pages: 6 } }, false],
    [{ ...body, payload: { ...upload, max_pages: "5" } }, false],
    [{ ...body, payload: { ...upload, upload_id: "wrong" } }, false],
    [{ ...body, payload: { ...upload, bytes: "wrong" } }, false],
    [{ ...body, payload: { url: "https://example.com/" } }, false],
    [{ ...body, payload: { upload_id: uploadId } }, false],
  ]) {
    assert.equal(rest(input), valid, JSON.stringify(input));
    assert.equal(mcp({ ...input, op: "submit", tool_id: GST_INVOICE_TOOL_ID, idempotency_key: idempotencyKey }), valid);
  }
  assert.equal(validateGstInvoiceInputV1(upload), true);
  assert.equal(validators.idempotencyKey(idempotencyKey), true);
  assert.equal(mcp({ ...command, op: "submit", idempotency_key: "bad" }), false);
  assert.equal(mcp({ ...command, op: "submit" }), false);
  assert.equal(mcp({ op: "status", run_id: runId }), true);
  assert.equal(mcp({ op: "status", run_id: runId, max_price_paise: 0 }), false);
  assert.equal(mcp({ op: "execute", run_id: runId }), false);
  assert.equal(validators.submitWebRead({ ...body, payload: { url: "https://example.com/" } }), true);
  assert.equal(validators.submitWebRead({ ...body, payload: { url: "http://example.com/" } }), false);
});

test("free MCP discovery and balance accept only declared arguments", () => {
  const search = ajv.compile(mcpToolsV1.search_tools.inputSchema);
  const balance = ajv.compile(mcpToolsV1.get_balance.inputSchema);
  assert.equal(search({}), true);
  assert.equal(search({ query: "GST", limit: 5 }), true);
  for (const limit of [0, 6, 1.5, "1"]) assert.equal(search({ limit }), false);
  assert.equal(search({ q: "GST" }), false);
  assert.equal(balance({}), true);
  assert.equal(balance({ account_id: runId }), false);
  assert.equal(balance([]), false);
});

test("REST and MCP require bare hyphenated UUIDs for submit and status", () => {
  const mcp = ajv.compile(mcpToolsV1.call_tool.inputSchema);
  const submit = { ...command, op: "submit", idempotency_key: idempotencyKey };
  for (const [spell, valid] of [
    [id => id, true],
    [id => id.toUpperCase(), true],
    [id => `urn:uuid:${id}`, false],
    [id => id.replaceAll("-", ""), false],
    [id => `${id}\n`, false],
  ]) {
    const payload = { ...upload, upload_id: spell(uploadId) };
    assert.equal(validators.idempotencyKey(spell(idempotencyKey)), valid);
    assert.equal(mcp({ ...submit, idempotency_key: spell(idempotencyKey) }), valid);
    assert.equal(validators.submitInvoice({ ...body, payload }), valid);
    assert.equal(mcp({ ...submit, payload }), valid);
    assert.equal(validators.resourceId(spell(runId)), valid);
    assert.equal(mcp({ op: "status", run_id: spell(runId) }), valid);
  }
});

test("REST and MCP accept the same HTTPS DNS host and port syntax", () => {
  const mcp = ajv.compile(mcpToolsV1.call_tool.inputSchema);
  for (const [url, allowed] of [
    ["https://example.com/read?q=fixture", true],
    ["https://docs.example.com:443/read", true],
    ["https://xn--bcher-kva.example./", true],
    ["https://example.com/path@value?q=@fixture", true],
    ["http://example.com/", false],
    ["https://user:pass@example.com/", false],
    ["https://@example.com/", false],
    ["https://127.0.0.1/", false],
    ["https://[::1]/", false],
    ["https://0x7f.0x0.0x0.0x1/", false],
    ["https://2130706433/", false],
    ["https://%31%32%37.0.0.1/", false],
    ["https://example.com:8443/", false],
    ["https://example.com:/", false],
    [`https://example.com/${"a".repeat(2048)}`, false],
  ]) {
    const input = { version: 1, max_price_paise: 100, payload: { url } };
    assert.equal(validators.submitWebRead(input), allowed, url);
    assert.equal(mcp({ ...input, op: "submit", tool_id: "in.web.clean_read", idempotency_key: idempotencyKey }), allowed, url);
  }
});

test("receipt union preserves held amounts through success, expiry and redaction", () => {
  const accepted = {
    ...receiptIdentity, state: "succeeded", outcome: "accepted", billed_units: 3,
    reserved_paise: 0, charged_paise: 750, released_paise: 500,
    result: invoice, result_expires_at: stamp,
  };
  const failed = {
    ...receiptIdentity, state: "failed", outcome: "needs_review", billed_units: 0,
    reserved_paise: 0, charged_paise: 0, released_paise: 1250, reason_codes: ["source_conflict"],
  };
  const mcpOutput = ajv.compile(mcpToolsV1.call_tool.outputSchema);
  for (const receipt of [
    activeReceipt,
    { ...activeReceipt, state: "running" },
    accepted,
    { ...accepted, result: null, result_expired: true },
    ...FAILURE_OUTCOMES.map(outcome => ({ ...failed, outcome, reason_codes: ["provider_error"] })),
    { ...failed, reason_codes: ["source_conflict", "provider_error"] },
    { ...failed, state: "expired", outcome: "timed_out" },
  ]) {
    assert.equal(mcpOutput(receipt), true);
    assert.equal(validators.receipt(receipt), true);
    assert.equal(validateRunReceiptV1(receipt), true);
    assert.equal(validators.usage({ receipts: [receipt], next_cursor: null }), true);
  }
  const { result, result_expires_at, ...metadata } = accepted;
  assert.equal(validators.usage({ receipts: [metadata], next_cursor: null }), true);
  assert.equal(validators.usage({ receipts: [{ ...metadata, result }], next_cursor: null }), false);
  assert.equal(validators.usage({ receipts: [{ ...metadata, result_expires_at }], next_cursor: null }), false);
  assert.equal(validators.receipt(metadata), false);
  assert.equal(mcpOutput(metadata), false);
  for (const receipt of [
    { ...activeReceipt, reserved_paise: 1000 },
    { ...activeReceipt, charged_paise: 1 },
    { ...accepted, charged_paise: 625, released_paise: 625 },
    { ...accepted, released_paise: 250 },
    { ...accepted, result: { ...invoice, pages: 2 } },
    { ...accepted, result: null },
    { ...accepted, result_expired: true },
    { ...failed, charged_paise: 250 },
    { ...failed, result: invoice },
    { ...failed, state: "expired", outcome: "needs_review" },
  ]) assert.equal(validateRunReceiptV1(receipt), false);
  for (const receipt of [
    { ...failed, outcome: "provider_error" },
    { ...failed, reason_codes: ["source_conflict", "provider_error", "source_conflict"] },
  ]) {
    assert.equal(mcpOutput(receipt), false);
    assert.equal(validators.receipt(receipt), false);
  }
});

test("invoice requires nested source fields and preserves signed money and decimal strings", () => {
  assert.equal(validateGstInvoiceResultV1(invoice), true);
  const { qty, ...missingQty } = invoice.items[0];
  const row = (changes) => ({ ...invoice, items: [{ ...invoice.items[0], ...changes }] });
  const evidence = (entry) => ({ ...invoice, evidence: [entry] });
  assert.equal(validateGstInvoiceResultV1(row({ qty: null, hsn_sac: null })), true);
  const [span, box] = invoice.evidence;
  for (const result of [
    { ...invoice, supplier: { ...invoice.supplier, legal_name: null } },
    { ...invoice, supplier: { ...invoice.supplier, gstin: "27A" } },
    { ...invoice, invoice_date: "2026-02-29" },
    { ...invoice, invoice_number: 47 },
    { ...invoice, totals: { ...invoice.totals, grand_total_paise: 1_000_000_000_001 } },
    { ...invoice, totals: { ...invoice.totals, round_off_paise: -0.1 } },
    { ...invoice, items: [missingQty] },
    { ...invoice, items: Array(101).fill(invoice.items[0]) },
    row({ qty: Number(qty) }), row({ qty: "1.23456" }), row({ hsn_sac: 12 }), row({ extra: true }),
    row({ sgst: { ...zero, local_tax_kind: "VAT" } }),
    row({ cess: { ...zero, amount_paise: null } }),
    evidence({ ...span, page: 4 }),
    evidence({ ...span, bbox: box.bbox }),
    evidence({ ...box, bbox: [0, 0, 2, 1] }),
    { ...invoice, evidence: [] },
    { ...invoice, checks: [{ ...invoice.checks[0], status: "missing" }] },
    { ...invoice, items: Array(90).fill({ ...invoice.items[0], description: "₹".repeat(1024) }) },
  ]) assert.equal(validateGstInvoiceResultV1(result), false);
});

test("REST support contracts enforce money, upload, pack, cursor and key shapes", () => {
  const balance = {
    currency: "INR", available_paise: 10000, reserved_paise: 1250, refund_pending_paise: 0,
    account_remaining_today_paise: 3750, key_remaining_today_paise: 750,
  };
  assert.equal(validators.balance(balance), true);
  assert.equal(validators.balance({ ...balance, reserved_paise: -1 }), false);
  assert.equal(validators.balance({ ...balance, currency: "USD" }), false);
  assert.equal(validators.uploadReceipt({ upload_id: uploadId, bytes: 5242880, expires_at: stamp }), true);
  assert.equal(validators.uploadReceipt({ upload_id: uploadId, bytes: 5242881, expires_at: stamp }), false);
  assert.equal(validators.uploadMetadata({ content_type: "image/jpeg" }), true);
  assert.equal(validators.uploadMetadata({ content_type: "text/html" }), false);
  assert.equal(validators.usage({ receipts: [activeReceipt], next_cursor: null }), true);
  assert.equal(validators.usage({ receipts: [activeReceipt], next_cursor: 88 }), false);
  assert.equal(validators.createOrder({ pack: "usage_100_v1" }), true);
  assert.equal(validators.createOrder({ pack: "usage_100_v1", net_paise: 10000 }), false);
  assert.equal(validators.updateKey({ paused: true }), true);
  assert.equal(validators.updateKey({}), false);
  assert.equal(validators.updateKey({ scopes: ["payments:write"] }), false);
  assert.equal(validators.contentDeletion({ kind: "run", id: runId }), true);
  assert.equal(validators.error({
    error: { code: "insufficient_credit", message: "Top up via owner checkout.", retryable: false },
    request_id: "fixture-request",
  }), true);
});

test("REST owner refund and spend policy contracts enforce the pilot limits", () => {
  assert.equal(validators.refundRequest({ net_paise: 1, reason: "closure" }), true);
  assert.equal(validators.refundRequest({ net_paise: 1 }), false);
  assert.equal(validators.refundRequest({ net_paise: 0, reason: "closure" }), false);
  assert.equal(validators.refundRequest({ amount_paise: 1, reason: "closure" }), false);
  assert.equal(validators.caseReceipt({ case_id: runId, status: "requested" }), true);
  assert.equal(validators.caseReceipt({ case_id: runId }), false);
  assert.equal(validators.caseReceipt({ case_id: runId, status: "unknown" }), false);
  for (const validate of [validators.updateSpendPolicy, validators.spendPolicy]) {
    for (const [cap, allowed] of [[0, true], [10000, true], [10001, false], [-1, false], [0.5, false]]) {
      assert.equal(validate({ daily_cap_paise: cap }), allowed);
    }
    assert.equal(validate({}), false);
  }
  assert.equal(validators.usage({ receipts: Array(50).fill(activeReceipt), next_cursor: null }), true);
  assert.equal(validators.usage({ receipts: Array(51).fill(activeReceipt), next_cursor: null }), false);
});

test("canonical request digest is keyed, recursive and independent of transport or property order", () => {
  const secret = Buffer.alloc(32, 7);
  const rest = { ...command, route: "/v1/run/in.gst_invoice.extract", idempotency_key: idempotencyKey };
  const mcp = { op: "submit", idempotency_key: idempotencyKey, ...command, payload: { max_pages: 5, upload_id: uploadId } };
  const expected = `{"ceiling":1250,"payload":{"max_pages":5,"upload_id":"${uploadId}"},"tool_id":"in.gst_invoice.extract","version":1}`;
  assert.equal(canonicalRequestJson(rest), expected);
  const digest = canonicalRequestDigest(secret, rest);
  assert.deepEqual(digest, createHmac("sha256", secret).update(expected).digest());
  assert.deepEqual(digest, canonicalRequestDigest(secret, mcp));
  assert.notDeepEqual(digest, canonicalRequestDigest(Buffer.alloc(32, 8), mcp));
  for (const change of [
    { tool_id: "in.web.clean_read" }, { version: 2 }, { max_price_paise: 1000 },
    { payload: { ...upload, max_pages: 4 } },
  ]) assert.notDeepEqual(digest, canonicalRequestDigest(secret, { ...mcp, ...change }));
  const nested = (payload) => canonicalRequestJson({ ...command, payload });
  assert.equal(nested([{ b: 2, a: 1 }, "😀"]), nested([{ a: 1, b: 2 }, "😀"]));
  assert.notEqual(nested([1, 2]), nested([2, 1]));
  assert.notEqual(nested({ id: "0001" }), nested({ id: "1" }));
  assert.match(nested({ 2: 2, 10: 10 }), /"10":10,"2":2/);
});

test("canonicalisation rejects values outside the validated JSON representation", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  for (const payload of [
    cyclic, undefined, NaN, Infinity, 10n, new Date(), [undefined], Array(1),
    { invalid: undefined }, { integer: Number.MAX_SAFE_INTEGER + 1 }, "\ud800",
    { get hidden() { throw new Error("getter must not run"); } },
  ]) assert.throws(() => canonicalRequestJson({ ...command, payload }), TypeError);
  assert.throws(() => canonicalRequestJson({ ...command, max_price_paise: -1 }), TypeError);
});

test("IST budget date rolls at 18:30 UTC through month, leap-day and year boundaries", () => {
  for (const [iso, expected] of [
    ["2026-12-14T18:29:59.999Z", "2026-12-14"],
    ["2026-12-14T18:30:00.000Z", "2026-12-15"],
    ["2024-02-28T18:30:00.000Z", "2024-02-29"],
    ["2024-02-29T18:30:00.000Z", "2024-03-01"],
    ["2026-12-31T18:30:00.000Z", "2027-01-01"],
  ]) {
    assert.equal(istBudgetDate(new Date(iso)), expected);
    assert.equal(istBudgetDate(Date.parse(iso)), expected);
  }
  assert.throws(() => istBudgetDate(new Date(NaN)), RangeError);
});
