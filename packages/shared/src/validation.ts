import { createRequire } from "node:module";
import { Ajv } from "ajv";
import type { FormatsPlugin } from "ajv-formats";
import {
  GST_INVOICE_MAX_PAGES, GST_INVOICE_PAGE_PRICE_PAISE, GST_INVOICE_TOOL_ID, INVOICE_RESULT_MAX_BYTES,
  gstInvoiceInputSchemaV1, gstInvoiceResultSchemaV1,
} from "./invoice-v1.js";
import type { GstInvoiceInputV1, GstInvoiceResultV1 } from "./invoice-v1.js";
import { restSchemasV1 } from "./rest-v1.js";
import type { RunReceiptV1 } from "./rest-v1.js";

const addFormats = createRequire(import.meta.url)("ajv-formats") as FormatsPlugin;

export function createContractAjv(): Ajv {
  return addFormats(new Ajv({ strict: true, ownProperties: true }));
}

const ajv = createContractAjv();
export const validateGstInvoiceInputV1 = ajv.compile<GstInvoiceInputV1>(gstInvoiceInputSchemaV1);
const validateInvoiceShape = ajv.compile<GstInvoiceResultV1>(gstInvoiceResultSchemaV1);
const validateReceiptShape = ajv.compile<RunReceiptV1>(restSchemasV1.receipt);

/** Shape and transport bounds. The coordinator still verifies evidence and tax arithmetic. */
export function validateGstInvoiceResultV1(value: unknown): value is GstInvoiceResultV1 {
  return validateInvoiceShape(value)
    && Buffer.byteLength(JSON.stringify(value), "utf8") <= INVOICE_RESULT_MAX_BYTES
    && value.evidence.every(({ page }) => page <= value.pages);
}

export function validateRunReceiptV1(value: unknown): value is RunReceiptV1 {
  if (!validateReceiptShape(value)) return false;
  const unitPrice = value.tool_id === GST_INVOICE_TOOL_ID ? GST_INVOICE_PAGE_PRICE_PAISE : 100;
  const maxUnits = value.tool_id === GST_INVOICE_TOOL_ID ? GST_INVOICE_MAX_PAGES : 1;
  if (value.hold_paise > maxUnits * unitPrice || value.hold_paise % unitPrice !== 0) return false;
  if (value.state === "queued" || value.state === "running") return value.reserved_paise === value.hold_paise;
  if (value.charged_paise !== value.hold_paise - value.released_paise) return false;
  if (value.state !== "succeeded") return true;
  if (value.charged_paise !== unitPrice * value.billed_units) return false;
  if (value.result === null) return true;
  if (value.tool_id === GST_INVOICE_TOOL_ID) {
    return value.result.pages === value.billed_units && validateGstInvoiceResultV1(value.result);
  }
  return Buffer.byteLength(value.result.markdown, "utf8") <= 32768;
}
