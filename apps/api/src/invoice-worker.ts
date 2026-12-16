import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import {
  FAILURE_OUTCOMES, GST_INVOICE_MAX_PAGES, INVOICE_MEDIA_TYPES, INVOICE_RESULT_MAX_BYTES,
  UPLOAD_MAX_BYTES, validateGstInvoiceResultV1,
} from "@agent-store/shared";
import type { GstInvoiceResultV1 } from "@agent-store/shared";
import type { Completion, DispatchInvoice, InvoiceInput } from "./coordinator.js";

const WORKER_TIMEOUT_MS = 45_000;
const KATA_WORKER_TIMEOUT_MS = 25_000;
const RUNTIME_CLEANUP_MS = 4_000;

type Launcher = {
  start(input: InvoiceInput, signal: AbortSignal): Promise<ChildProcessByStdio<Writable, Readable, null>>;
  destroy(): Promise<void>;
};

function launch(executable: string, args: readonly string[]) {
  return spawn(executable, args, {
    shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    env: process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
  });
}

function failure(outcome: Exclude<Completion["outcome"], "accepted">, code: string): Completion {
  return { outcome, reason_codes: [code] };
}

function parseCompletion(bytes: Buffer, maxPages: number): Completion {
  try {
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof body !== "object" || !body || Object.keys(body).length !== 2) {
      return failure("failed", "invalid_worker_response");
    }
    if (body.outcome === "accepted") {
      const result: unknown = body.result;
      if (validateGstInvoiceResultV1(result) && result.pages <= maxPages &&
          result.evidence.every(location => "bbox" in location && location.page <= result.pages &&
            location.bbox[0] < location.bbox[2] && location.bbox[1] < location.bbox[3])) {
        return { outcome: "accepted", result };
      }
      return failure("needs_review", "result_not_verified");
    }
    if (FAILURE_OUTCOMES.includes(body.outcome) && Array.isArray(body.reason_codes) &&
        body.reason_codes.length > 0 && body.reason_codes.length <= 20 &&
        new Set(body.reason_codes).size === body.reason_codes.length &&
        body.reason_codes.every((code: unknown) => typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code))) {
      return { outcome: body.outcome, reason_codes: body.reason_codes };
    }
  } catch {
    // Worker output is untrusted and is never logged.
  }
  return failure("failed", "invalid_worker_response");
}

/** The approved launcher owns the disposable guest and must destroy it on pipe close or termination. */
export function createInvoiceWorkerDispatch(executable: string, fixedArgs: readonly string[] = [],
    timeoutMs = WORKER_TIMEOUT_MS): DispatchInvoice {
  if (!isAbsolute(executable)) throw new Error("The invoice worker launcher path must be absolute");
  return boundedDispatch(() => {
    let child: ReturnType<typeof launch> | undefined;
    return {
      async start({ media, maxPages }) {
        child = launch(executable, [...fixedArgs, media, String(maxPages)]);
        return child;
      },
      async destroy() {
        child?.kill("SIGKILL");
      },
    };
  }, timeoutMs);
}

function boundedDispatch(create: () => Launcher, timeoutMs: number): DispatchInvoice {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > WORKER_TIMEOUT_MS) {
    throw new Error("Invalid invoice worker timeout");
  }
  return async ({ bytes, media, maxPages }, signal) => {
    signal.throwIfAborted();
    if (bytes.length < 1 || bytes.length > UPLOAD_MAX_BYTES ||
        !INVOICE_MEDIA_TYPES.some(type => type === media) ||
        !Number.isInteger(maxPages) || maxPages < 1 || maxPages > GST_INVOICE_MAX_PAGES) {
      return failure("unsupported", "invalid_worker_input");
    }
    const start = performance.now();
    const launcher = create();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    const timedOut = () => failure("timed_out", "worker_timeout");
    const deadline = setTimeout(() => controller.abort(), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      const child = await launcher.start({ bytes, media, maxPages }, controller.signal);
      return await new Promise<Completion>((resolve, reject) => {
        let stopped: Completion | undefined;
        const chunks: Buffer[] = [];
        let size = 0;
        function stop(completion: Completion) {
          if (stopped) return;
          stopped = completion;
          child.stdin.destroy();
          child.stdout.destroy();
          void launcher.destroy().catch(reject);
        }
        const stopOnAbort = () => stop(timedOut());
        controller.signal.addEventListener("abort", stopOnAbort, { once: true });
        child.stdout.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > INVOICE_RESULT_MAX_BYTES) stop(failure("failed", "worker_output_limit"));
          else chunks.push(chunk);
        });
        child.stdin.on("error", () => {
          // A child may reject early. Its exit status and output are authoritative.
        });
        child.stdout.on("error", () => stop(failure("failed", "worker_io_failed")));
        child.on("error", () => stop(failure("failed", "worker_process_failed")));
        child.once("close", code => {
          controller.signal.removeEventListener("abort", stopOnAbort);
          if (stopped) resolve(stopped);
          else if (performance.now() - start >= timeoutMs) resolve(timedOut());
          else if (code !== 0) resolve(failure("failed", "worker_process_failed"));
          else resolve(parseCompletion(Buffer.concat(chunks, size), maxPages));
        });
        if (controller.signal.aborted) stopOnAbort();
        else child.stdin.end(bytes);
      });
    } catch {
      if (controller.signal.aborted) return timedOut();
      return failure("failed", "worker_process_failed");
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
      await launcher.destroy();
      signal.throwIfAborted();
    }
  };
}

const invoiceTaxes = ["cgst", "sgst", "igst", "cess"] as const;
const gstinAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const utgstStates = new Set(["04", "26", "31", "35", "38"]);

function validInvoiceState(stateCode: string): boolean {
  return /^(?:0[1-9]|[12][0-9]|3[0-8])$/.test(stateCode) && stateCode !== "25" && stateCode !== "28";
}

function validInvoiceParty({ gstin, state_code }: GstInvoiceResultV1["supplier"]): boolean {
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[A-Z0-9]$/.test(gstin) ||
      state_code !== gstin.slice(0, 2) || !validInvoiceState(state_code)) return false;

  let sum = 0;
  for (let index = 0; index < 14; index++) {
    const product = gstinAlphabet.indexOf(gstin.charAt(index)) * (1 + index % 2);
    sum += Math.floor(product / 36) + product % 36;
  }
  return gstin[14] === gstinAlphabet[(36 - sum % 36) % 36];
}

function passesInvoiceChecks({ supplier, buyer, items, totals, checks }: GstInvoiceResultV1, interstate: boolean) {
  if (!validInvoiceParty(supplier) || !validInvoiceParty(buyer)) return false;
  if (checks.some(check => check.status !== "pass" ||
      (check.delta_paise !== undefined && Math.abs(check.delta_paise) > 1))) return false;
  const reported = new Set(checks.map(({ code, field_path }) => `${code}:${field_path}`));
  const passed = (code: string, path: string) => reported.has(`${code}:${path}`);
  const withinPaisa = (difference: bigint, scale = 1n) => difference >= -scale && difference <= scale;
  if (!passed("gstin_state", "/supplier/gstin") || !passed("gstin_state", "/buyer/gstin") ||
      !passed("supply_tax_kind", "/place_of_supply")) return false;

  const taxableSum = items.reduce((sum, item) => sum + BigInt(item.taxable_paise), 0n);
  if (!passed("taxable_sum", "/totals/taxable_paise") ||
      !withinPaisa(BigInt(totals.taxable_paise) - taxableSum)) return false;

  let taxTotal = 0n;
  for (const tax of invoiceTaxes) {
    const total = BigInt(totals[`${tax}_paise`]);
    const applicable = tax === "cess" || (tax === "igst" ? interstate : !interstate);
    if (!applicable && total !== 0n) return false;
    let lineSum = 0n;
    for (const [index, item] of items.entries()) {
      const { rate_pct, amount_paise } = item[tax];
      const amount = BigInt(amount_paise);
      if (!applicable && (amount !== 0n || (rate_pct !== null && /[1-9]/.test(rate_pct)))) return false;
      lineSum += amount;
      if (rate_pct === null) continue;

      // Compare in fractional paise without rounding the rate or expected tax.
      const [whole, fraction = ""] = rate_pct.split(".");
      const scale = 10n ** BigInt(fraction.length + 2);
      const delta = amount * scale - BigInt(item.taxable_paise) * BigInt(whole + fraction);
      if (!passed("line_tax_math", `/items/${index}/${tax}/amount_paise`) ||
          !withinPaisa(delta, scale)) return false;
    }
    if (!passed("tax_bucket_sum", `/totals/${tax}_paise`) || !withinPaisa(total - lineSum)) return false;
    taxTotal += total;
  }
  const expected = BigInt(totals.taxable_paise) + taxTotal + BigInt(totals.other_charges_paise) -
    BigInt(totals.discount_paise) + BigInt(totals.round_off_paise);
  return passed("grand_total_math", "/totals/grand_total_paise") &&
    withinPaisa(BigInt(totals.grand_total_paise) - expected);
}

/** Independently check accounting, then compare source evidence with a fresh replay. */
export function createInvoiceVerifier(reference: DispatchInvoice) {
  return async (input: InvoiceInput, candidate: GstInvoiceResultV1, signal = new AbortController().signal) => {
    const place = candidate.place_of_supply;
    if (place === null || !validInvoiceState(place)) return false;
    const interstate = place !== candidate.supplier.state_code;
    const localTaxKind = utgstStates.has(candidate.supplier.state_code) ? "UTGST" : "SGST";
    const paths = new Set(candidate.evidence.map(location => location.field_path));
    const required = ["/invoice_number", "/invoice_date", "/place_of_supply", "/totals/taxable_paise",
      "/totals/grand_total_paise"];
    for (const role of ["supplier", "buyer"]) {
      for (const field of ["legal_name", "gstin", "state_code"]) required.push(`/${role}/${field}`);
    }
    const taxes = interstate ? ["igst"] : ["cgst", "sgst"];
    if (candidate.totals.cess_paise !== 0 || paths.has("/totals/cess_paise") ||
        candidate.items.some((item, i) => item.cess.amount_paise !== 0 || paths.has(`/items/${i}/cess/amount_paise`))) {
      taxes.push("cess");
    }
    for (const tax of taxes) required.push(`/totals/${tax}_paise`);
    for (const adjustment of ["other_charges_paise", "discount_paise", "round_off_paise"] as const) {
      if (candidate.totals[adjustment] !== 0) required.push(`/totals/${adjustment}`);
    }
    for (const [index, item] of candidate.items.entries()) {
      const path = `/items/${index}`;
      required.push(`${path}/description`, `${path}/taxable_paise`);
      for (const tax of taxes) required.push(`${path}/${tax}/amount_paise`);
      if (!interstate || item.sgst.local_tax_kind !== null || paths.has(`${path}/sgst/amount_paise`)) {
        if (item.sgst.local_tax_kind !== localTaxKind) return false;
        required.push(`${path}/sgst/local_tax_kind`);
      }
      for (const tax of invoiceTaxes) {
        if (item[tax].rate_pct !== null) required.push(`${path}/${tax}/rate_pct`);
      }
    }
    if (required.some(path => !paths.has(path)) || !passesInvoiceChecks(candidate, interstate)) return false;
    const expected = await reference(input, signal);
    return expected.outcome === "accepted" && isDeepStrictEqual(candidate, expected.result);
  };
}

/** The daemon runs on the trusted coordinator host, with `kata` registered as a microVM runtime. */
export function createKataInvoiceDispatch(docker: string, image: string, timeoutMs = KATA_WORKER_TIMEOUT_MS,
    runtimeArgs: readonly string[] = []): DispatchInvoice {
  if (!isAbsolute(docker) || !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("The invoice sandbox requires an absolute Docker path and a digest-pinned image");
  }
  let quarantined = false;
  return boundedDispatch(() => {
    if (quarantined) throw new Error("Invoice sandbox cleanup could not be confirmed");
    const name = `agent-store-invoice-${randomUUID()}`;
    let attached: ReturnType<typeof launch> | undefined;
    let created = false;
    let cleanup: Promise<void> | undefined;

    async function command(args: string[], timeout: number) {
      const child = launch(docker, [...runtimeArgs, ...args]);
      child.stdout.resume();
      child.stdin.on("error", () => undefined);
      child.stdin.end();
      let expired = false;
      const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, timeout);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        if (expired) throw new Error("Invoice sandbox runtime command timed out");
        return code;
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      async start({ media, maxPages, bytes }, signal) {
        signal.throwIfAborted();
        try {
          const code = await command(["create", "--pull=never", "--name", name, "--runtime=kata",
            "--label=org.agent-store.worker=invoice",
            "--network=none", "--ipc=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--user=65532:65532", "--pids-limit=64", "--cpus=2", "--memory=1g", "--memory-swap=1g",
            "--ulimit=core=0:0", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777",
            "--log-driver=none", "--interactive", image, media, String(maxPages), "--byte-length", String(bytes.length)], timeoutMs);
          if (code !== 0) throw new Error("Invoice sandbox creation failed");
          created = true;
        } catch (error) {
          // The daemon can finish a create after the client disappears.
          quarantined = true;
          throw error;
        }
        signal.throwIfAborted();
        attached = launch(docker, [...runtimeArgs, "start", "--attach", "--interactive", name]);
        return attached;
      },
      destroy() {
        return cleanup ??= (async () => {
          try {
            if (created && await command(["rm", "--force", "--volumes", name], RUNTIME_CLEANUP_MS) !== 0) {
              throw new Error("Invoice sandbox removal failed");
            }
          } catch (error) {
            quarantined = true;
            throw error;
          } finally {
            attached?.kill("SIGKILL");
          }
        })();
      },
    };
  }, timeoutMs);
}
