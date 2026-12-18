import { resolve } from "node:path";
import { createInvoiceVerifier, createInvoiceWorkerDispatch } from "./invoice-worker.js";
import type { DispatchInvoice } from "./coordinator.js";

const launcher = process.env.APPROVED_INVOICE_WORKER_LAUNCHER || (process.platform === "win32" ? "python" : "python3");
const rawArgs = process.env.APPROVED_INVOICE_WORKER_ARGS;
const parsedArgs: unknown = rawArgs
  ? JSON.parse(rawArgs)
  : ["-B", resolve(process.cwd(), "workers/invoice/worker.py")];

if (!Array.isArray(parsedArgs) || !parsedArgs.every((arg): arg is string => typeof arg === "string" && !arg.includes("\0"))) {
  throw new Error("Invalid APPROVED_INVOICE_WORKER_ARGS");
}

export const dispatch: DispatchInvoice = createInvoiceWorkerDispatch(launcher, parsedArgs);
export const verify = createInvoiceVerifier(dispatch);
