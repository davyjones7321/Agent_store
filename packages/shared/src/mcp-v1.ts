import { GST_INVOICE_TOOL_ID } from "./invoice-v1.js";
import {
  WEB_READ_TOOL_ID, balanceShapeV1, catalogueShapeV1, runReceiptShapeV1, submitFieldsV1, webReadInputShape,
} from "./rest-v1.js";
import { invoiceInputShape } from "./invoice-v1.js";
import type { SubmitCommandV1 } from "./rest-v1.js";
import { boundedString, closedObject, literal, uuidSchema, versioned } from "./schema.js";

export const MCP_PROTOCOL_REVISION = "2026-07-28";
export const MCP_TOOL_NAMES = ["search_tools", "call_tool", "get_balance"] as const;
export interface SearchToolsArgsV1 { query?: string; limit?: number }
export type CallToolArgsV1 = ({ op: "submit" } & SubmitCommandV1) | { op: "status"; run_id: string };
export type GetBalanceArgsV1 = Record<string, never>;

const submission = {
  op: literal("submit"),
  idempotency_key: uuidSchema,
  ...submitFieldsV1,
};
const callToolShape = {
  type: "object",
  oneOf: [
    closedObject({
      ...submission, tool_id: literal(GST_INVOICE_TOOL_ID), payload: invoiceInputShape,
    }),
    closedObject({
      ...submission, tool_id: literal(WEB_READ_TOOL_ID), payload: webReadInputShape,
    }),
    closedObject({ op: literal("status"), run_id: uuidSchema }),
  ],
} as const;

export const mcpToolsV1 = {
  search_tools: {
    name: "search_tools",
    inputSchema: versioned("mcp-search-input", closedObject({
      query: boundedString(256), limit: { type: "integer", minimum: 1, maximum: 5 },
    }, [])),
    outputSchema: versioned("mcp-search-output", closedObject({ tools: catalogueShapeV1 })),
  },
  call_tool: {
    name: "call_tool",
    inputSchema: versioned("mcp-call-input", callToolShape),
    outputSchema: versioned("mcp-call-output", { type: "object", ...runReceiptShapeV1 }),
  },
  get_balance: {
    name: "get_balance",
    inputSchema: versioned("mcp-balance-input", closedObject({})),
    outputSchema: versioned("mcp-balance-output", balanceShapeV1),
  },
} as const;
