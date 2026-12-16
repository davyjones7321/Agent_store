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
const app = createApp(service, {
  origins: (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean),
  onError: requestId => console.error("API request failed", requestId),
});
const coordinator: Coordinator = new Coordinator(coordinatorPool, encryption, uploads, adapter && (async (lease, result, signal) => {
  const input = await coordinator.readInvoice(lease);
  signal?.throwIfAborted();
  return !!input && (await adapter.verify(input, result, signal)) === true;
}));
const stopSweeper = coordinator.startSweeper(() => console.error("Hold sweep failed"));
const stopExecutor = adapter && coordinator.startExecutor(adapter.dispatch, () => console.error("Invoice execution failed"));
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, address => {
  console.info(`API listening on 127.0.0.1:${address.port}`);
});
async function shutdown() {
  try {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await Promise.all([stopSweeper(), stopExecutor?.()]);
    await Promise.all([apiPool.end(), coordinatorPool.end()]);
  } catch {
    console.error("API shutdown failed");
    process.exitCode = 1;
  }
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
