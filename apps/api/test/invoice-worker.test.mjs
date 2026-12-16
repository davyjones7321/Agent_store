import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createInvoiceVerifier, createInvoiceWorkerDispatch, createKataInvoiceDispatch } from "../dist/invoice-worker.js";
import { invoice } from "./fixtures/invoice.mjs";

const input = { bytes: Buffer.from("fabricated"), media: "application/pdf", maxPages: 1 };
const invoke = (code, { timeout = 5000, signal = new AbortController().signal } = {}) =>
  createInvoiceWorkerDispatch(process.execPath, ["-e", code], timeout)(input, signal);

test("worker child invocation bounds execution time, output and inherited environment", async t => {
  const sentinel = "INVOICE_TEST_FAKE_SECRET";
  const previous = process.env[sentinel];
  process.env[sentinel] = "fabricated";
  t.after(() => {
    if (previous === undefined) delete process.env[sentinel];
    else process.env[sentinel] = previous;
  });
  const [slow, large, clean, malformed, extra] = await Promise.all([
    invoke("setInterval(() => {}, 1000)", { timeout: 250 }),
    invoke("process.stdout.write('x'.repeat(300000))"),
    invoke(`if (process.env.INVOICE_TEST_FAKE_SECRET || process.env.PGPASSWORD) process.exit(2);
      process.stdin.resume();
      process.stdin.on('end', () => console.log('{"outcome":"unsupported","reason_codes":["fixture_only"]}'));`),
    invoke("process.stdout.write(Buffer.from([0xff]))"),
    invoke(`console.log('{"outcome":"accepted","result":{}}')`),
  ]);
  assert.deepEqual(slow, { outcome: "timed_out", reason_codes: ["worker_timeout"] });
  assert.deepEqual(large, { outcome: "failed", reason_codes: ["worker_output_limit"] });
  assert.deepEqual(clean, { outcome: "unsupported", reason_codes: ["fixture_only"] });
  assert.deepEqual(malformed, { outcome: "failed", reason_codes: ["invalid_worker_response"] });
  assert.deepEqual(extra, { outcome: "needs_review", reason_codes: ["result_not_verified"] });
});

test("parent cancellation aborts the child and a later call gets a fresh process", async () => {
  const controller = new AbortController();
  const pending = invoke("setInterval(() => {}, 1000)", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const next = await invoke(`console.log('{"outcome":"unsupported","reason_codes":["next_fixture"]}')`);
  assert.deepEqual(next, { outcome: "unsupported", reason_codes: ["next_fixture"] });
});

function verifiableInvoice() {
  const result = invoice();
  result.supplier.gstin = "27AAAAA0000A1Z2";
  result.buyer.gstin = "27BBBBB0000B1ZT";
  result.items[0].sgst.local_tax_kind = "SGST";
  result.evidence = ["/invoice_number", "/invoice_date", "/place_of_supply", "/supplier/legal_name",
    "/supplier/gstin", "/supplier/state_code", "/buyer/legal_name", "/buyer/gstin", "/buyer/state_code",
    "/totals/taxable_paise", "/totals/cgst_paise", "/totals/sgst_paise", "/totals/grand_total_paise",
    "/items/0/description", "/items/0/taxable_paise", "/items/0/cgst/amount_paise", "/items/0/sgst/amount_paise",
    "/items/0/sgst/local_tax_kind",
  ].map(field_path => ({ field_path, page: 1, bbox: [0.1, 0.1, 0.2, 0.2] }));
  result.checks = [
    ["gstin_state", "/supplier/gstin"], ["gstin_state", "/buyer/gstin"],
    ["supply_tax_kind", "/place_of_supply"], ["taxable_sum", "/totals/taxable_paise"],
    ["grand_total_math", "/totals/grand_total_paise"],
    ...["cgst", "sgst", "igst", "cess"].map(tax => ["tax_bucket_sum", `/totals/${tax}_paise`]),
  ].map(([code, field_path]) => ({ code, field_path, status: "pass" }));
  return result;
}

test("verification rejects changed source values and missing critical locations", async () => {
  const expected = verifiableInvoice();
  const verify = createInvoiceVerifier(async () => ({ outcome: "accepted", result: expected }));
  const candidate = structuredClone(expected);
  assert.equal(await verify(input, candidate), true);
  candidate.supplier.legal_name = "Other Fabricated Supplier";
  assert.equal(await verify(input, candidate), false);
  candidate.supplier.legal_name = expected.supplier.legal_name;
  candidate.evidence = candidate.evidence.filter(entry => entry.field_path !== "/items/0/taxable_paise");
  assert.equal(await verify(input, candidate), false);
});

test("verification rejects invalid GSTINs and state mismatches even when replay agrees", async () => {
  for (const role of ["supplier", "buyer"]) {
    const result = verifiableInvoice();
    const verify = createInvoiceVerifier(async () => ({ outcome: "accepted", result: structuredClone(result) }));
    const gstin = result[role].gstin;
    result[role].gstin = gstin.slice(0, -1) + "0";
    assert.equal(await verify(input, result), false, `${role} checksum`);
    result[role].gstin = gstin;
    result[role].state_code = "29";
    assert.equal(await verify(input, result), false, `${role} state prefix`);
  }
});

test("verification requires source locations for nonzero cess even when replay agrees", async () => {
  const result = verifiableInvoice();
  result.items[0].cess = { rate_pct: null, amount_paise: 100 };
  result.totals.cess_paise = 100;
  result.totals.grand_total_paise += 100;
  const verify = createInvoiceVerifier(async () => ({ outcome: "accepted", result: structuredClone(result) }));
  assert.equal(await verify(input, result), false);

  const [line, total] = ["/items/0/cess/amount_paise", "/totals/cess_paise"]
    .map(field_path => ({ field_path, page: 1, bbox: [0.1, 0.1, 0.2, 0.2] }));
  result.evidence.push(line);
  assert.equal(await verify(input, result), false, "missing total cess location");
  result.evidence.pop();
  result.evidence.push(total);
  assert.equal(await verify(input, result), false, "missing line cess location");
  result.evidence.push(line);
  assert.equal(await verify(input, result), true);
});

test("verification requires the printed SGST or UTGST kind and its location even when replay agrees", async () => {
  const result = verifiableInvoice();
  const localTax = result.items[0].sgst;
  localTax.amount_paise = result.totals.sgst_paise = 900;
  result.totals.grand_total_paise += 900;
  const verify = createInvoiceVerifier(async () => ({ outcome: "accepted", result: structuredClone(result) }));

  assert.equal(await verify(input, result), true);
  localTax.local_tax_kind = null;
  assert.equal(await verify(input, result), false, "missing SGST kind");

  result.supplier = { ...result.supplier, gstin: "04AAAAA0000A1ZA", state_code: "04" };
  result.place_of_supply = "04";
  localTax.local_tax_kind = "SGST";
  assert.equal(await verify(input, result), false, "wrong kind for a union territory");
  localTax.local_tax_kind = "UTGST";
  assert.equal(await verify(input, result), true);
  result.evidence = result.evidence.filter(({ field_path }) => field_path !== "/items/0/sgst/local_tax_kind");
  assert.equal(await verify(input, result), false, "missing UTGST location");
});

test("verification enforces the tax buckets for both intra-state and inter-state supply", async () => {
  const result = verifiableInvoice();
  const verify = createInvoiceVerifier(async () => ({ outcome: "accepted", result: structuredClone(result) }));
  result.totals.igst_paise = 1;
  result.totals.grand_total_paise += 1;
  assert.equal(await verify(input, result), false, "tax bucket eligibility has no rounding tolerance");

  result.place_of_supply = "29";
  result.evidence = result.evidence.map(location => ({ ...location, field_path: location.field_path.replace("cgst", "igst") }));
  result.items[0].igst = { rate_pct: null, amount_paise: 1 };
  assert.equal(await verify(input, result), true, "place of supply determines the tax buckets");
  result.items[0].sgst.local_tax_kind = null;
  result.evidence = result.evidence.filter(({ field_path }) => !field_path.startsWith("/items/0/sgst/"));
  assert.equal(await verify(input, result), true, "no local tax kind when neither tax applies");

  result.items[0].cgst = { rate_pct: null, amount_paise: 1 };
  result.totals.cgst_paise = 1;
  result.totals.grand_total_paise += 1;
  assert.equal(await verify(input, result), false, "inter-state supply rejects local tax");
});

test("verification recomputes fractional-paisa tax and requires passing checks", async () => {
  const expected = verifiableInvoice();
  expected.checks.push({ code: "line_tax_math", field_path: "/items/0/cgst/amount_paise", status: "pass" });
  expected.evidence.push({ field_path: "/items/0/cgst/rate_pct", page: 1, bbox: [0.1, 0.1, 0.2, 0.2] });
  expected.items[0].cgst = { rate_pct: "9.01", amount_paise: 900 };
  expected.totals.cgst_paise = 900;
  expected.totals.grand_total_paise = 10900;
  const verify = createInvoiceVerifier(async () => ({ outcome: "accepted", result: structuredClone(expected) }));
  assert.equal(await verify(input, expected), true);
  expected.totals.grand_total_paise += 1;
  assert.equal(await verify(input, expected), true);
  expected.totals.grand_total_paise += 1;
  assert.equal(await verify(input, expected), false);
  expected.totals.grand_total_paise -= 2;
  expected.items[0].cgst.rate_pct = "9.0101";
  assert.equal(await verify(input, expected), false);
  expected.items[0].cgst.rate_pct = "9.01";
  expected.checks.find(check => check.code === "line_tax_math").status = "unknown";
  assert.equal(await verify(input, expected), false);
  expected.checks = expected.checks.filter(check => check.code !== "line_tax_math");
  assert.equal(await verify(input, expected), false);
});

test("Kata launcher waits for forced guest removal before the next tenant runs", async t => {
  const root = await mkdtemp(join(tmpdir(), "invoice-kata-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = fileURLToPath(new URL("./fixtures/kata-runtime.mjs", import.meta.url));
  const dispatch = createKataInvoiceDispatch(process.execPath, `test/invoice@sha256:${"a".repeat(64)}`,
    1800, [runtime, root]);
  const signal = new AbortController().signal;
  const first = await dispatch({ ...input, bytes: Buffer.from("first tenant") }, signal);
  const { scratch, pid } = JSON.parse(await readFile(join(root, "probe"), "utf8"));
  assert.deepEqual(first, { outcome: "timed_out", reason_codes: ["worker_timeout"] });
  await assert.rejects(stat(scratch), { code: "ENOENT" });
  if (process.platform === "win32") assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  else {
    // A killed orphan may remain a zombie until the host init process reaps it.
    const state = await readFile(`/proc/${pid}/stat`, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    assert.ok(!state || /\) Z /.test(state));
  }
  const next = await dispatch({ ...input, bytes: Buffer.from("second tenant") }, signal);
  assert.deepEqual(next, { outcome: "unsupported", reason_codes: ["fresh_guest"] });
  assert.deepEqual(await readdir(root), ["probe"]);
});

test("Kata launcher quarantines capacity when guest removal fails", async t => {
  const root = await mkdtemp(join(tmpdir(), "invoice-kata-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "fail-removal"), "");
  const runtime = fileURLToPath(new URL("./fixtures/kata-runtime.mjs", import.meta.url));
  const dispatch = createKataInvoiceDispatch(process.execPath, `test/invoice@sha256:${"a".repeat(64)}`,
    5000, [runtime, root]);
  const candidate = { ...input, bytes: Buffer.from("second tenant") };
  const signal = new AbortController().signal;
  await assert.rejects(dispatch(candidate, signal), /sandbox removal failed/);
  const remaining = await readdir(root);
  assert.equal(remaining.length, 2);
  await assert.rejects(dispatch(candidate, signal), /cleanup could not be confirmed/);
  assert.deepEqual(await readdir(root), remaining);
});

const probeImage = process.env.INVOICE_KATA_PROBE_IMAGE;
test("live Kata timeout destroys a running probe guest and its scratch", {
  skip: !probeImage && "INVOICE_KATA_PROBE_IMAGE is unset",
}, async t => {
  const docker = process.env.INVOICE_KATA_DOCKER;
  assert.ok(docker);
  const runtime = async (...args) => (await promisify(execFile)(docker, args, { timeout: 2000 })).stdout.trim();
  const guests = (...args) => runtime("ps", ...args, "-q", "--filter", `ancestor=${probeImage}`);
  const dispatch = createKataInvoiceDispatch(docker, probeImage, 12_000);
  assert.equal(await guests("-a"), "");
  const signal = new AbortController().signal;
  const pending = dispatch({ ...input, bytes: Buffer.from("first tenant") }, signal);
  let id = "";
  let descendantStarted = false;
  const readyBy = Date.now() + 9000;
  try {
    while (Date.now() < readyBy && !descendantStarted) {
      id = await guests();
      if (id) {
        descendantStarted = await runtime("exec", id, "python", "-c", [
          "from pathlib import Path", "import os", "os.kill(int(Path('/tmp/first-tenant').read_text()), 0)",
        ].join("; ")).then(() => true, () => false);
      }
      if (!descendantStarted) await delay(100);
    }
    assert.ok(descendantStarted);
    t.diagnostic("The descendant was running before timeout.");
  } finally {
    assert.deepEqual(await pending, { outcome: "timed_out", reason_codes: ["worker_timeout"] });
  }
  assert.equal(await guests("-a"), "");
  await assert.rejects(runtime("inspect", id));
  t.diagnostic("The timed-out guest was removed.");
  const next = await dispatch({ ...input, bytes: Buffer.from("second tenant") }, signal);
  assert.deepEqual(next, { outcome: "unsupported", reason_codes: ["fresh_guest"] });
  assert.equal(await guests("-a"), "");
  t.diagnostic("The next tenant received clean scratch and its guest was removed.");
});
