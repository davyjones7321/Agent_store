import { serve } from "@hono/node-server";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import type { GstInvoiceResultV1 } from "@agent-store/shared";
import { createApp } from "./app.js";
import { Coordinator } from "./coordinator.js";
import type { DispatchInvoice, InvoiceInput } from "./coordinator.js";
import { createInvoiceVerifier, createInvoiceWorkerDispatch, createKataInvoiceDispatch } from "./invoice-worker.js";
import { MeteringService } from "./service.js";
import { TransientUploads } from "./uploads.js";
import { OidcOwner } from "./owner-auth.js";
import { Payments } from "./payments.js";
import { razorpayClient } from "./razorpay.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
function secret(name: string): Buffer {
  const value = required(name);
  if (!/^[a-fA-F0-9]{64}$/.test(value)) throw new Error(`Invalid ${name}`);
  return Buffer.from(value, "hex");
}

interface InvoiceAdapter {
  dispatch: DispatchInvoice;
  verify(input: InvoiceInput, result: GstInvoiceResultV1, signal?: AbortSignal): Promise<boolean>;
}

// The operator supplies a trusted host adapter for the approved sandbox and
// independent evidence verifier. Both operations must honour the abort signal.
async function loadAdapter(): Promise<InvoiceAdapter | undefined> {
  const path = process.env.APPROVED_INVOICE_ADAPTER;
  const docker = process.env.INVOICE_KATA_DOCKER;
  const image = process.env.INVOICE_KATA_IMAGE;
  if (docker || image) {
    if (!docker || !image || path || process.env.APPROVED_INVOICE_WORKER_LAUNCHER) {
      throw new Error("Invoice Kata execution requires both runtime settings and a single adapter configuration");
    }
    const dispatch = createKataInvoiceDispatch(docker, image);
    return { dispatch, verify: createInvoiceVerifier(dispatch) };
  }
  if (!path) return;
  if (!isAbsolute(path)) throw new Error("The approved invoice adapter path must be absolute");
  const adapter = await import(pathToFileURL(path).href) as Partial<InvoiceAdapter>;
  const launcher = process.env.APPROVED_INVOICE_WORKER_LAUNCHER;
  const args: unknown = launcher ? JSON.parse(process.env.APPROVED_INVOICE_WORKER_ARGS ?? "[]") : [];
  if (!Array.isArray(args) || !args.every((arg: unknown) => typeof arg === "string" && !arg.includes("\0"))) {
    throw new Error("Invalid invoice worker launcher arguments");
  }
  const dispatch = launcher ? createInvoiceWorkerDispatch(launcher, args) : adapter.dispatch;
  if (typeof dispatch !== "function" || typeof adapter.verify !== "function") {
    throw new Error("Invoice execution requires a dispatch function and an independent verifier");
  }
  return { dispatch, verify: adapter.verify };
}

const apiUrl = required("DATABASE_URL");
const coordinatorUrl = required("COORDINATOR_DATABASE_URL");
const encryption = secret("CONTENT_ENCRYPTION_KEY");
const secrets = { apiKey: secret("API_KEY_HMAC_KEY"), request: secret("REQUEST_HMAC_KEY"), encryption };
const uploads = await TransientUploads.open(required("TRANSIENT_UPLOAD_DIR"), required("TRANSIENT_UPLOAD_GENERATION"));
const adapter = await loadAdapter();
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
const apiPool = new pg.Pool({ connectionString: apiUrl, connectionTimeoutMillis: 5000 });
const coordinatorPool = new pg.Pool({ connectionString: coordinatorUrl, connectionTimeoutMillis: 5000 });
apiPool.on("error", () => console.error("API database connection failed"));
coordinatorPool.on("error", () => console.error("Coordinator database connection failed"));
const service = new MeteringService(apiPool, secrets, uploads, !!adapter);
const owner = process.env.OWNER_ORIGIN ? new OidcOwner({
  origin: required("OWNER_ORIGIN"),issuer: required("OIDC_ISSUER"),authorize: required("OIDC_AUTHORIZATION_URL"),
  token: required("OIDC_TOKEN_URL"),jwks: required("OIDC_JWKS_URL"),clientId: required("OIDC_CLIENT_ID"),
  clientSecret: required("OIDC_CLIENT_SECRET"),secret: secret("OWNER_SESSION_KEY"),
}) : undefined;
const paymentUrl = process.env.PAYMENTS_DATABASE_URL;
const environment = process.env.RAZORPAY_ENVIRONMENT;
const settlementGrace = Number(process.env.PAYMENT_SETTLEMENT_GRACE_HOURS ?? 72);
if (paymentUrl && (!owner || (environment !== "test" && environment !== "live") ||
  (environment === "live" && process.env.RAZORPAY_LIVE_APPROVED !== "true") ||
  !Number.isInteger(settlementGrace) || settlementGrace < 1 || settlementGrace > 720)) {
  throw new Error("Invalid or unapproved payments configuration");
}
const paymentPool = paymentUrl && new pg.Pool({ connectionString:paymentUrl,connectionTimeoutMillis:5000 });
if (paymentPool) paymentPool.on("error",() => console.error("Payment database connection failed"));
const payments = paymentPool && (environment === "test" || environment === "live") ? new Payments(paymentPool,razorpayClient({
  merchant: required("RAZORPAY_MERCHANT_ID"),environment,keyId: required("RAZORPAY_KEY_ID"),
  webhookSecrets: [required("RAZORPAY_WEBHOOK_SECRET"),process.env.RAZORPAY_PREVIOUS_WEBHOOK_SECRET].filter((value): value is string => !!value),
},required("RAZORPAY_KEY_SECRET")),secret("PAYMENT_BINDING_KEY"),required("PAYMENT_SUPPLIER_STATE"),encryption) : undefined;
let paymentWork: Promise<void> | undefined;
let reconciliationWork: Promise<void> | undefined;
let reconcileAfter = 0;
const payTick = () => {
  if (!payments) return;
  const error = () => console.error("Payment worker operation failed");
  const difference = () => console.error("Payment reconciliation difference");
  paymentWork ??= payments.tick(error,difference).catch(error).finally(() => { paymentWork = undefined; });
  if (Date.now() >= reconcileAfter && !reconciliationWork) {
    reconcileAfter = Date.now() + 60_000;
    reconciliationWork = payments.reconcile(settlementGrace,difference)
      .catch(error).finally(() => { reconciliationWork = undefined; });
  }
};
const paymentTimer = setInterval(payTick,5000);
paymentTimer.unref();
payTick();
const app = createApp(service, {
  origins: (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean),
  onError: requestId => console.error("API request failed", requestId),
  ...(owner && { owner }), ...(payments && { payments }),
});
const coordinator: Coordinator = new Coordinator(coordinatorPool, encryption, uploads, adapter && (async (lease, result, signal) => {
  const input = await coordinator.readInvoice(lease);
  signal?.throwIfAborted();
  return !!input && (await adapter.verify(input, result, signal)) === true;
}));
const stopSweeper = coordinator.startSweeper(() => console.error("Hold sweep failed"));
const stopExecutor = adapter && coordinator.startExecutor(adapter.dispatch, () => console.error("Invoice execution failed"));
const hostname = process.env.HOST || "127.0.0.1";
const server = serve({ fetch: app.fetch, hostname, port }, address => {
  console.info(`API listening on ${hostname}:${address.port}`);
});
async function shutdown() {
  try {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    clearInterval(paymentTimer);
    await Promise.all([stopSweeper(), stopExecutor?.(),paymentWork,reconciliationWork]);
    await Promise.all([apiPool.end(), coordinatorPool.end(),paymentPool ? paymentPool.end() : undefined]);
  } catch {
    console.error("API shutdown failed");
    process.exitCode = 1;
  }
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
