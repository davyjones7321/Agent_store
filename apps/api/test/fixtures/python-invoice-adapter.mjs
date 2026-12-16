import { createInvoiceVerifier, createInvoiceWorkerDispatch } from "../../dist/invoice-worker.js";

export const verify = createInvoiceVerifier(createInvoiceWorkerDispatch(
  process.env.APPROVED_INVOICE_WORKER_LAUNCHER, JSON.parse(process.env.APPROVED_INVOICE_WORKER_ARGS),
));
