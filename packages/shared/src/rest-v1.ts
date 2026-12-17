import {
  boundedString, closedObject, literal, nullSchema, nullable, paiseSchema, positivePaiseSchema,
  reasonCodeSchema, timestampSchema, uuidSchema, versionSchema, versioned,
} from "./schema.js";
import {
  GST_INVOICE_TOOL_ID, GST_INVOICE_VERSION, INVOICE_MEDIA_TYPES, UPLOAD_MAX_BYTES, invoiceInputShape,
  invoicePageSchema, invoiceResultShape,
} from "./invoice-v1.js";
import type { GstInvoiceInputV1, GstInvoiceResultV1 } from "./invoice-v1.js";

export const REST_VERSION = 1;
export const COMMAND_BODY_MAX_BYTES = 16 * 1024;
export const WEB_READ_TOOL_ID = "in.web.clean_read";
export const RUN_STATES = ["queued", "running", "succeeded", "failed", "expired"] as const;
export type RunState = (typeof RUN_STATES)[number];
export type ToolIdV1 = typeof GST_INVOICE_TOOL_ID | typeof WEB_READ_TOOL_ID;

export interface WebReadInputV1 { url: string }
export interface WebReadResultV1 {
  title: string;
  requested_url: string;
  final_url: string;
  canonical_url: string | null;
  fetched_at: string;
  markdown: string;
  method: "static" | "rendered";
  truncated: boolean;
  trust: "untrusted_external_content";
}

export interface RunSubmitBodyV1<Payload = GstInvoiceInputV1 | WebReadInputV1> {
  version: 1;
  max_price_paise: number;
  payload: Payload;
}

export type SubmitCommandV1 = { idempotency_key: string } & (
  | ({ tool_id: typeof GST_INVOICE_TOOL_ID } & RunSubmitBodyV1<GstInvoiceInputV1>)
  | ({ tool_id: typeof WEB_READ_TOOL_ID } & RunSubmitBodyV1<WebReadInputV1>)
);

interface ReceiptAmounts {
  run_id: string;
  version: 1;
  hold_paise: number;
  reserved_paise: number;
  charged_paise: number;
  released_paise: number;
}

export type OpenReceiptV1 = ReceiptAmounts & {
  tool_id: ToolIdV1;
  state: "queued" | "running";
  charged_paise: 0;
  released_paise: 0;
  poll_after_ms: number;
};

type ResultDelivery<Result> =
  | { result: Result; result_expires_at: string; result_expired?: false }
  | { result: null; result_expired: true; result_expires_at?: string };

export type AcceptedReceiptV1 = ReceiptAmounts & {
  state: "succeeded";
  outcome: "accepted";
  reserved_paise: 0;
  billed_units: number;
} & (
  | ({ tool_id: typeof GST_INVOICE_TOOL_ID } & ResultDelivery<GstInvoiceResultV1>)
  | ({ tool_id: typeof WEB_READ_TOOL_ID; billed_units: 1 } & ResultDelivery<WebReadResultV1>)
);

export const FAILURE_OUTCOMES = [
  "needs_review", "unsupported", "blocked", "no_content", "failed", "cancelled",
] as const;

export type FailedReceiptV1 = ReceiptAmounts & {
  tool_id: ToolIdV1;
  billed_units: 0;
  reserved_paise: 0;
  charged_paise: 0;
  reason_codes: string[];
} & (
  | { state: "failed"; outcome: (typeof FAILURE_OUTCOMES)[number] }
  | { state: "expired"; outcome: "timed_out" }
);

export type RunReceiptV1 = OpenReceiptV1 | AcceptedReceiptV1 | FailedReceiptV1;

export interface BalanceV1 {
  currency: "INR";
  available_paise: number;
  reserved_paise: number;
  refund_pending_paise: number;
  account_remaining_today_paise: number;
  key_remaining_today_paise: number;
}

export const SCOPES_V1 = ["uploads:write", "tools:run", "runs:read", "balance:read", "usage:read"] as const;
export type ScopeV1 = (typeof SCOPES_V1)[number];
export interface ToolListingV1 {
  tool_id: ToolIdV1;
  version: 1;
  unit: string;
  unit_price_paise: number;
  max_units: number;
  billing_rule: string;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  limits: {
    upload_required: boolean;
    zero_charge_outcomes: string[];
    result_ttl_seconds: number;
    max_upload_bytes?: number;
    media_types?: (typeof INVOICE_MEDIA_TYPES)[number][];
  };
}
export interface UploadReceiptV1 { upload_id: string; bytes: number; expires_at: string }
export type UsageReceiptV1 = RunReceiptV1 |
  Omit<AcceptedReceiptV1, "result" | "result_expires_at" | "result_expired">;
export interface UsagePageV1 { receipts: UsageReceiptV1[]; next_cursor: string | null }
export interface ApiErrorV1 {
  error: { code: string; message: string; retryable: boolean };
  request_id: string;
}

export interface KeyPolicyV1 {
  scopes: ScopeV1[];
  allowed_tool_ids: ToolIdV1[];
  call_cap_paise: number;
  daily_cap_paise: number;
  expires_at?: string | null;
  paused?: boolean;
}
export interface KeyIssuedV1 { key_id: string; public_prefix: string; secret: string }
export interface AccountSpendPolicyV1 { daily_cap_paise: number }
export interface OrderRequestV1 { pack: "usage_100_v1" }
export interface OrderV1 {
  order_id: string;
  currency: "INR";
  net_paise: 10000;
  tax_paise: 1800;
  gross_paise: 11800;
  state: (typeof ORDER_STATES)[number];
  checkout_reference?: string;
  checkout_public_key?: string;
  billing_document_id?: string;
  refunds?: { id: string; state: (typeof REFUND_STATES)[number]; net_paise: number; tax_paise: number; gross_paise: number }[];
}
export interface RefundRequestV1 { net_paise: number; reason: string }
export interface CaseReceiptV1 { case_id: string; status: (typeof REFUND_STATES)[number] }
export interface ContentDeletionV1 { kind: "run" | "upload"; id: string }

const toolId = { enum: [GST_INVOICE_TOOL_ID, WEB_READ_TOOL_ID] } as const;
const bytes = { type: "integer", minimum: 1, maximum: UPLOAD_MAX_BYTES } as const;
const boolean = { type: "boolean" } as const;
const orderPack = literal("usage_100_v1");
const inr = literal("INR");
const stockVersion = literal(GST_INVOICE_VERSION);
const toolDocument = { type: "object" } as const;
const codes = { type: "array", maxItems: 20, uniqueItems: true, items: reasonCodeSchema } as const;
const ORDER_STATES = ["pending", "created", "funded", "failed", "quarantined"] as const;
const REFUND_STATES = ["requested", "pending", "succeeded", "failed"] as const;
const httpsUrl = { type: "string", format: "uri", pattern: "^https://", maxLength: 2048 } as const;

const dnsLabel = "[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?";
const topLevelLabel = "[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?";
export const webReadInputShape = closedObject({
  url: { ...httpsUrl, pattern: `^https://(?:${dnsLabel}\\.)+${topLevelLabel}\\.?(?::443)?(?:[/?#]|$)` },
});
const webReadResultShape = closedObject({
  title: boundedString(512),
  requested_url: httpsUrl,
  final_url: httpsUrl,
  canonical_url: nullable(httpsUrl),
  fetched_at: { ...timestampSchema, pattern: "Z$" },
  markdown: boundedString(32768),
  method: { enum: ["static", "rendered"] },
  truncated: boolean,
  trust: literal("untrusted_external_content"),
});

export const submitFieldsV1 = {
  version: stockVersion,
  max_price_paise: paiseSchema,
} as const;

const gstSubmit = closedObject({ ...submitFieldsV1, payload: invoiceInputShape });
const webSubmit = closedObject({ ...submitFieldsV1, payload: webReadInputShape });
const receiptAmounts = {
  run_id: uuidSchema,
  tool_id: toolId,
  version: stockVersion,
  hold_paise: positivePaiseSchema,
  reserved_paise: paiseSchema,
  charged_paise: paiseSchema,
  released_paise: paiseSchema,
};
const terminalAmounts = { ...receiptAmounts, reserved_paise: literal(0) };
const accepted = { ...terminalAmounts, state: literal("succeeded"), outcome: literal("accepted"), charged_paise: positivePaiseSchema };
const acceptedInvoice = { ...accepted, tool_id: literal(GST_INVOICE_TOOL_ID), billed_units: invoicePageSchema };
const acceptedWebRead = { ...accepted, tool_id: literal(WEB_READ_TOOL_ID), billed_units: literal(1) };
const failed = {
  ...terminalAmounts,
  billed_units: literal(0),
  charged_paise: literal(0),
  released_paise: positivePaiseSchema,
  reason_codes: codes,
};

function acceptedResultShapes<const Fields extends Record<string, object>>(fields: Fields, result: object) {
  return [
    closedObject({
      ...fields, result, result_expires_at: timestampSchema, result_expired: literal(false),
    }, [...Object.keys(fields), "result", "result_expires_at"]),
    closedObject({
      ...fields, result: nullSchema, result_expires_at: timestampSchema, result_expired: literal(true),
    }, [...Object.keys(fields), "result", "result_expired"]),
  ] as const;
}

export const runReceiptShapeV1 = {
  oneOf: [
    closedObject({
      ...receiptAmounts,
      state: { enum: ["queued", "running"] },
      reserved_paise: positivePaiseSchema,
      charged_paise: literal(0),
      released_paise: literal(0),
      poll_after_ms: versionSchema,
    }),
    ...acceptedResultShapes(acceptedInvoice, invoiceResultShape),
    ...acceptedResultShapes(acceptedWebRead, webReadResultShape),
    closedObject({ ...failed, state: literal("failed"), outcome: { enum: FAILURE_OUTCOMES } }),
    closedObject({ ...failed, state: literal("expired"), outcome: literal("timed_out") }),
  ],
} as const;

export const balanceShapeV1 = closedObject({
  currency: inr,
  available_paise: paiseSchema,
  reserved_paise: paiseSchema,
  refund_pending_paise: paiseSchema,
  account_remaining_today_paise: paiseSchema,
  key_remaining_today_paise: paiseSchema,
});

const catalogueEntry = closedObject({
  tool_id: toolId,
  version: stockVersion,
  unit: boundedString(64),
  unit_price_paise: positivePaiseSchema,
  max_units: invoicePageSchema,
  billing_rule: boundedString(1024),
  input_schema: toolDocument,
  output_schema: toolDocument,
  limits: closedObject({
    upload_required: boolean,
    zero_charge_outcomes: codes,
    result_ttl_seconds: { type: "integer", minimum: 1, maximum: 86400 },
    max_upload_bytes: bytes,
    media_types: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true, items: { enum: INVOICE_MEDIA_TYPES } },
  }, ["upload_required", "zero_charge_outcomes", "result_ttl_seconds"]),
});
export const catalogueShapeV1 = { type: "array", maxItems: 5, items: catalogueEntry } as const;
const cursor = boundedString(2048);
const accountSpendPolicy = closedObject({ daily_cap_paise: { ...paiseSchema, maximum: 10000 } });
const keyFields = {
  scopes: { type: "array", uniqueItems: true, items: { enum: SCOPES_V1 } },
  allowed_tool_ids: { type: "array", uniqueItems: true, items: toolId },
  call_cap_paise: paiseSchema,
  daily_cap_paise: paiseSchema,
  expires_at: nullable(timestampSchema),
  paused: boolean,
} as const;

export const restSchemasV1 = {
  catalogueQuery: versioned("rest-catalogue-query", closedObject({ q: boundedString(256) }, [])),
  catalogue: versioned("rest-catalogue", catalogueShapeV1),
  uploadMetadata: versioned("rest-upload-metadata", closedObject({ content_type: { enum: INVOICE_MEDIA_TYPES } })),
  uploadReceipt: versioned("rest-upload-receipt", closedObject({ upload_id: uuidSchema, bytes, expires_at: timestampSchema })),
  idempotencyKey: versioned("rest-idempotency-key", uuidSchema),
  resourceId: versioned("rest-resource-id", uuidSchema),
  submitInvoice: versioned("rest-submit-invoice", gstSubmit),
  submitWebRead: versioned("rest-submit-web-read", webSubmit),
  receipt: versioned("rest-run-receipt", runReceiptShapeV1),
  balance: versioned("rest-balance", balanceShapeV1),
  usageQuery: versioned("rest-usage-query",closedObject({ cursor,format:{ enum:["csv","json"] } },[])),
  usage: versioned("rest-usage", closedObject({
    receipts: { type: "array", maxItems: 50, items: {
      oneOf: [...runReceiptShapeV1.oneOf, closedObject(acceptedInvoice), closedObject(acceptedWebRead)],
    } },
    next_cursor: nullable(cursor),
  })),
  createOrder: versioned("rest-create-order", closedObject({ pack: orderPack })),
  order: versioned("rest-order", closedObject({
    order_id: uuidSchema,
    currency: inr,
    net_paise: literal(10000),
    tax_paise: literal(1800),
    gross_paise: literal(11800),
    state: { enum: ORDER_STATES },
    checkout_reference: boundedString(512),
    checkout_public_key: boundedString(128),
    billing_document_id: uuidSchema,
    refunds: {
      type: "array",items:closedObject({
        id:uuidSchema,state:{ enum:REFUND_STATES },net_paise:positivePaiseSchema,tax_paise:paiseSchema,gross_paise:positivePaiseSchema,
      }),
    },
  }, ["order_id", "currency", "net_paise", "tax_paise", "gross_paise", "state"])),
  refundRequest: versioned("rest-refund-request", closedObject({
    net_paise: positivePaiseSchema, reason: reasonCodeSchema,
  })),
  caseReceipt: versioned("rest-case-receipt", closedObject({ case_id: uuidSchema, status: { enum: REFUND_STATES } })),
  updateSpendPolicy: versioned("rest-spend-policy-update", accountSpendPolicy),
  spendPolicy: versioned("rest-spend-policy", accountSpendPolicy),
  createKey: versioned("rest-key-create", closedObject(keyFields, ["scopes", "allowed_tool_ids", "call_cap_paise", "daily_cap_paise"])),
  updateKey: versioned("rest-key-update", { ...closedObject(keyFields, []), minProperties: 1 }),
  keyIssued: versioned("rest-key-issued", closedObject({
    key_id: uuidSchema, public_prefix: boundedString(64), secret: boundedString(512),
  })),
  contentDeletion: versioned("rest-content-deletion", closedObject({ kind: { enum: ["run", "upload"] }, id: uuidSchema })),
  error: versioned("rest-error", closedObject({
    error: closedObject({ code: reasonCodeSchema, message: boundedString(512), retryable: boolean }),
    request_id: boundedString(128),
  })),
} as const;

