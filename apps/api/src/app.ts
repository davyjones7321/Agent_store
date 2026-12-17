import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { createMcpHandler, ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import type { Tool } from "@modelcontextprotocol/server";
import {
  COMMAND_BODY_MAX_BYTES, createContractAjv, INVOICE_MEDIA_TYPES, mcpToolsV1, restSchemasV1, UPLOAD_MAX_BYTES,
} from "@agent-store/shared";
import type { ApiErrorV1, SearchToolsArgsV1 } from "@agent-store/shared";
import { ApiError, authenticate } from "./db.js";
import type { Principal } from "./db.js";
import type { MeteringService, Submission } from "./service.js";
import { OwnerAccounts, usageCsv } from "./owner.js";
import type { OwnerIdentity } from "./owner-auth.js";
import type { Payments } from "./payments.js";

const ajv = createContractAjv();
const uuid = ajv.compile<string>(restSchemasV1.resourceId);
const catalogueQuery = ajv.compile<{ q?: string }>(restSchemasV1.catalogueQuery);
const usageQuery = ajv.compile<{ cursor?: string; format?: "csv" | "json" }>(restSchemasV1.usageQuery);
const searchArgs = ajv.compile<SearchToolsArgsV1 & Record<string, unknown>>(mcpToolsV1.search_tools.inputSchema);
const balanceArgs = ajv.compile(mcpToolsV1.get_balance.inputSchema);
const callArgs = ajv.compile<{ op: "status"; run_id: string }>(mcpToolsV1.call_tool.inputSchema);
const submitEnvelope = ajv.compile<Omit<Submission, "tool_id" | "idempotency_key">>({
  type: "object", additionalProperties: false, required: ["version", "max_price_paise", "payload"],
  properties: {
    version: { type: "integer", minimum: 1, maximum: 2147483647 },
    max_price_paise: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    payload: {},
  },
});

function businessError(error: unknown) {
  return error instanceof ApiError ? error : new ApiError(503, "service_unavailable", "The service is temporarily unavailable.");
}
function errorBody(error: ApiError, requestId: string): ApiErrorV1 {
  return { error: { code: error.code, message: error.message, retryable: !!error.retryAfter || error.status === 503 }, request_id: requestId };
}
function asToolResult(content: Record<string, unknown>, isError = false) {
  return { structuredContent: content, content: [{ type: "text" as const, text: JSON.stringify(content) }], isError };
}

function submission(toolId: unknown, idempotencyKey: unknown, body: unknown): Submission {
  if (!uuid(idempotencyKey)) throw new ApiError(400, "invalid_idempotency_key", "A UUID idempotency key is required.");
  if (typeof toolId !== "string" || !/^[a-z][a-z0-9_.]{0,127}$/.test(toolId) || !submitEnvelope(body)) {
    throw new ApiError(400, "invalid_command", "The submission envelope is invalid.");
  }
  return { tool_id: toolId, idempotency_key: idempotencyKey, ...body };
}

async function readBytes(request: Request, cap: number): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > cap) {
    throw new ApiError(413, "body_too_large", "The request body exceeds the size limit.");
  }
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        void reader.cancel().catch(() => {});
        throw new ApiError(413, "body_too_large", "The request body exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

async function json(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new ApiError(415, "invalid_content_type", "Send application/json.");
  }
  const bytes = await readBytes(request, COMMAND_BODY_MAX_BYTES);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; }
  catch { throw new ApiError(400, "invalid_json", "The body must be valid UTF-8 JSON."); }
}

const descriptions = {
  search_tools: "Search the enabled catalogue allowed by the issuing key.",
  call_tool: "Submit an invoice run using the displayed per-page price, page limit and caller ceiling, or read a receipt by run ID.",
  get_balance: "Read credit and remaining daily budgets for the issuing key.",
};
const tools: Tool[] = Object.values(mcpToolsV1).map(tool => ({
  name: tool.name,
  description: descriptions[tool.name],
  // The shared schemas use readonly arrays. The SDK exposes mutable JSON.
  inputSchema: JSON.parse(JSON.stringify(tool.inputSchema)) as Tool["inputSchema"],
  outputSchema: tool.outputSchema,
}));

function mcp(service: MeteringService, principal: Principal, requestId: string, reportError: () => void) {
  return createMcpHandler(() => {
    const server = new Server({ name: "Agent Store India", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async () => ({ tools }));
    server.setRequestHandler("tools/call", async ({ params }) => {
      const { name, arguments: args = {} } = params;
      if (!Object.hasOwn(mcpToolsV1, name)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown tool");
      try {
        switch (name) {
          case "search_tools": {
            if (!searchArgs(args)) throw new ApiError(400, "invalid_command", "The search arguments are invalid.");
            return asToolResult({ tools: await service.catalogue(principal, args.query, args.limit) });
          }
          case "get_balance":
            if (!balanceArgs(args)) throw new ApiError(400, "invalid_command", "Balance takes an empty object.");
            return asToolResult({ ...await service.balance(principal) });
          case "call_tool": {
            if (args.op === "status" && callArgs(args)) return asToolResult({ ...await service.status(principal, args.run_id) });
            if (args.op !== "submit") throw new ApiError(400, "invalid_command", "Expected a submit or status command.");
            const { op: _op, tool_id: tool, idempotency_key: key, ...body } = args;
            return asToolResult({ ...await service.submit(principal, submission(tool, key, body)) });
          }
          default: throw new Error("Tool registration mismatch");
        }
      } catch (error) {
        if (!(error instanceof ApiError)) reportError();
        const fault = businessError(error);
        return asToolResult({ ...errorBody(fault, requestId), ...(fault.retryAfter && { retry_after_seconds: fault.retryAfter }) }, true);
      }
    });
    return server;
  }, { maxRequestBodySize: COMMAND_BODY_MAX_BYTES });
}

type Variables = { principal: Principal; requestId: string };
export function createApp(service: MeteringService, options: {
  origins?: readonly string[]; onError?: (requestId: string) => void; owner?: OwnerIdentity; payments?: Payments;
} = {}) {
  const app = new Hono<{ Variables: Variables }>();
  app.use("*", async (c, next) => {
    const requestId = randomUUID();
    c.set("requestId", requestId);
    c.header("Cache-Control", "no-store");
    c.header("X-Request-Id", requestId);
    await next();
  });
  app.onError((error, c) => {
    if (!(error instanceof ApiError)) options.onError?.(c.var.requestId);
    const fault = businessError(error);
    if (fault.retryAfter) c.header("Retry-After", String(fault.retryAfter));
    if (fault.status === 401) c.header("WWW-Authenticate", "Bearer");
    return c.json(errorBody(fault, c.var.requestId), fault.status);
  });
  app.notFound(c => c.json(errorBody(new ApiError(404, "not_found", "The resource is unavailable."), c.var.requestId), 404));
  const owner = options.owner && new OwnerAccounts(service,options.owner);
  owner?.register(app,json,options.payments,() => options.onError?.("order-provider"));
  const payment = options.payments;
  if (payment) app.post("/webhooks/razorpay",async c => {
    const bytes = await readBytes(c.req.raw,128 * 1024);
    await payment.inbox(bytes,c.req.header("X-Razorpay-Signature"),c.req.header("X-Razorpay-Event-Id"));
    return c.body(null,204);
  });
  app.use("/v1/*", async (c, next) => {
    if (owner && c.req.method === "GET" && !c.req.header("Authorization") &&
        (c.req.path === "/v1/usage" || /^\/v1\/runs\/[^/]+$/.test(c.req.path))) return next();
    c.set("principal", await authenticate(service.pool, service.secrets.apiKey, c.req.header("Authorization")));
    await next();
  });
  app.get("/v1/tools", async c => {
    const query = c.req.query();
    if (!catalogueQuery(query)) throw new ApiError(400, "invalid_query", "Only a catalogue search query is supported.");
    return c.json(await service.catalogue(c.var.principal, query.q));
  });
  app.post("/v1/uploads", async c => {
    const media = c.req.header("Content-Type")?.trim().toLowerCase();
    if (!INVOICE_MEDIA_TYPES.some(type => type === media) || !media) {
      throw new ApiError(415, "invalid_content_type", "Send a PDF, PNG or JPEG upload.");
    }
    await service.requireUploadScope(c.var.principal);
    const bytes = await readBytes(c.req.raw, UPLOAD_MAX_BYTES);
    if (bytes.length === 0) throw new ApiError(422, "empty_upload", "The upload is empty.");
    return c.json(await service.upload(c.var.principal, media, bytes), 201);
  });
  app.post("/v1/run/:toolId", async c => {
    const command = submission(c.req.param("toolId"), c.req.header("Idempotency-Key"), await json(c.req.raw));
    const receipt = await service.submit(c.var.principal, command);
    if (receipt.state === "queued" || receipt.state === "running") {
      c.header("Location", `/v1/runs/${receipt.run_id}`);
      c.header("Retry-After", "2");
      return c.json(receipt, 202);
    }
    return c.json(receipt, 200);
  });
  app.get("/v1/runs/:runId",async c => {
    const run = c.req.param("runId");
    if (owner && !c.req.header("Authorization")) {
      const { account } = await owner.resolve(c.req.raw);
      return c.json(await service.ownerStatus(account,run));
    }
    return c.json(await service.status(c.var.principal,run));
  });
  app.get("/v1/balance", async c => c.json(await service.balance(c.var.principal)));
  app.get("/v1/usage", async c => {
    const query = c.req.query();
    if (!usageQuery(query)) {
      throw new ApiError(400, "invalid_query", "Specify an optional usage cursor and json or csv format.");
    }
    const csv = query.format === "csv";
    const page = owner && !c.req.header("Authorization")
      ? await service.usageForAccount((await owner.resolve(c.req.raw)).account,query.cursor,undefined,!csv)
      : await service.usageForAccount(c.var.principal.account_id,query.cursor,c.var.principal,!csv);
    if (!csv) return c.json(page);
    if (page.next_cursor) c.header("X-Next-Cursor",page.next_cursor);
    c.header("Content-Type","text/csv; charset=utf-8");
    c.header("Content-Disposition",'attachment; filename="usage.csv"');
    return c.body(usageCsv(page));
  });
  app.all("/mcp", async c => {
    const origin = c.req.header("Origin");
    if (origin !== undefined && !options.origins?.includes(origin)) {
      throw new ApiError(403, "origin_forbidden", "The request Origin is outside the allowlist.");
    }
    const principal = await authenticate(service.pool, service.secrets.apiKey, c.req.header("Authorization"));
    return mcp(service, principal, c.var.requestId, () => options.onError?.(c.var.requestId)).fetch(c.req.raw);
  });
  return app;
}
