import { boundedString, closedObject, literal, nullable, reasonCodeSchema, uuidSchema, versioned } from "./schema.js";

export const GST_INVOICE_TOOL_ID = "in.gst_invoice.extract";
export const GST_INVOICE_VERSION = 1;
export const GST_INVOICE_PAGE_PRICE_PAISE = 250;
export const GST_INVOICE_MAX_PAGES = 5;
export const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const INVOICE_RESULT_MAX_BYTES = 256 * 1024;
export const INVOICE_MEDIA_TYPES = ["application/pdf", "image/png", "image/jpeg"] as const;

export interface GstInvoiceInputV1 {
  upload_id: string;
  max_pages: number;
}

interface InvoiceParty {
  legal_name: string;
  gstin: string;
  state_code: string;
}

interface InvoiceTax {
  rate_pct: string | null;
  amount_paise: number;
}

interface InvoiceItem {
  description: string;
  hsn_sac: string | null;
  qty: string | null;
  taxable_paise: number;
  cgst: InvoiceTax;
  sgst: InvoiceTax & { local_tax_kind: "SGST" | "UTGST" | null };
  igst: InvoiceTax;
  cess: InvoiceTax;
}

interface InvoiceTotals {
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  other_charges_paise: number;
  discount_paise: number;
  round_off_paise: number;
  grand_total_paise: number;
}

type InvoiceEvidence = { field_path: string; page: number } &
  ({ span_id: string } | { bbox: [number, number, number, number] });

interface InvoiceCheck {
  code: string;
  field_path: string;
  status: "pass" | "fail" | "unknown";
  delta_paise?: number;
}

export interface GstInvoiceResultV1 {
  supplier: InvoiceParty;
  buyer: InvoiceParty;
  invoice_number: string;
  invoice_date: string;
  place_of_supply: string | null;
  currency: "INR";
  pages: number;
  items: InvoiceItem[];
  totals: InvoiceTotals;
  evidence: InvoiceEvidence[];
  checks: InvoiceCheck[];
  warnings?: string[];
  pipeline_version: string;
  schema_version: 1;
}

export const invoicePageSchema = { type: "integer", minimum: 1, maximum: GST_INVOICE_MAX_PAGES } as const;
const invoiceMoney = { type: "integer", minimum: -1_000_000_000_000, maximum: 1_000_000_000_000 } as const;
const stateCode = { type: "string", pattern: "^[0-9]{2}$" } as const;
const decimal = { type: "string", pattern: "^-?[0-9]+(?:\\.[0-9]{1,4})?$", maxLength: 64 } as const;
const rate = { ...decimal, pattern: "^[0-9]+(?:\\.[0-9]{1,4})?$" } as const;
const fieldPath = boundedString(256);
const party = closedObject({
  legal_name: boundedString(512),
  gstin: { type: "string", pattern: "^[0-9]{2}[A-Z0-9]{13}$" },
  state_code: stateCode,
});
const taxFields = { rate_pct: nullable(rate), amount_paise: invoiceMoney };
const tax = closedObject(taxFields);
const item = closedObject({
  description: boundedString(4096),
  hsn_sac: nullable({ type: "string", pattern: "^[0-9]+$", maxLength: 32 }),
  qty: nullable(decimal),
  taxable_paise: invoiceMoney,
  cgst: tax,
  sgst: closedObject({ ...taxFields, local_tax_kind: nullable({ enum: ["SGST", "UTGST"] }) }),
  igst: tax,
  cess: tax,
});
const totals = closedObject({
  taxable_paise: invoiceMoney,
  cgst_paise: invoiceMoney,
  sgst_paise: invoiceMoney,
  igst_paise: invoiceMoney,
  cess_paise: invoiceMoney,
  other_charges_paise: invoiceMoney,
  discount_paise: invoiceMoney,
  round_off_paise: invoiceMoney,
  grand_total_paise: invoiceMoney,
});
const location = { field_path: fieldPath, page: invoicePageSchema };
const coordinate = { type: "number", minimum: 0, maximum: 1 };
const evidence = {
  oneOf: [
    closedObject({ ...location, span_id: boundedString(128) }),
    closedObject({
      ...location,
      bbox: { type: "array", minItems: 4, maxItems: 4, items: coordinate },
    }),
  ],
};
const check = closedObject({
  code: reasonCodeSchema,
  field_path: fieldPath,
  status: { enum: ["pass", "fail", "unknown"] },
  delta_paise: invoiceMoney,
}, ["code", "field_path", "status"]);

export const invoiceInputShape = closedObject({ upload_id: uuidSchema, max_pages: invoicePageSchema });
export const invoiceResultShape = closedObject({
  supplier: party,
  buyer: party,
  invoice_number: boundedString(256),
  invoice_date: { type: "string", format: "date" },
  place_of_supply: nullable(stateCode),
  currency: literal("INR"),
  pages: invoicePageSchema,
  items: { type: "array", minItems: 1, maxItems: 100, items: item },
  totals,
  evidence: { type: "array", minItems: 1, maxItems: 4000, items: evidence },
  checks: { type: "array", minItems: 1, maxItems: 2000, items: check },
  warnings: { type: "array", maxItems: 200, items: reasonCodeSchema },
  pipeline_version: boundedString(128),
  schema_version: literal(GST_INVOICE_VERSION),
}, ["supplier", "buyer", "invoice_number", "invoice_date", "place_of_supply", "currency", "pages",
  "items", "totals", "evidence", "checks", "pipeline_version", "schema_version"]);

export const gstInvoiceInputSchemaV1 = versioned("invoice-input", invoiceInputShape);
export const gstInvoiceResultSchemaV1 = versioned("invoice-result", invoiceResultShape);
