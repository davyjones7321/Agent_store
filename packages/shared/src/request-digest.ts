import { createHmac } from "node:crypto";
import type { KeyObject } from "node:crypto";

export interface CanonicalRequestV1 {
  tool_id: string;
  version: number;
  max_price_paise: number;
  payload: unknown;
}

// JSON has no representation for these code points as standalone Unicode characters.
const loneSurrogate = /[\uD800-\uDFFF]/u;

function quote(value: string): string {
  if (loneSurrogate.test(value)) throw new TypeError("Invalid Unicode in request");
  return JSON.stringify(value);
}

function encode(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return quote(value);
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new TypeError("Unsafe JSON integer in request");
    }
    return JSON.stringify(value);
  }
  if (typeof value !== "object" || value === null || ancestors.has(value)) {
    throw new TypeError("Expected acyclic JSON request data");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const elements: string[] = [];
      for (let index = 0; index < value.length; index++) {
        const property = Object.getOwnPropertyDescriptor(value, index);
        if (!property || !("value" in property)) throw new TypeError("Expected a dense JSON array");
        elements.push(encode(property.value, ancestors));
      }
      return "[" + elements.join(",") + "]";
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Expected a JSON object");
    const fields = Object.keys(value).sort().map((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !("value" in property)) throw new TypeError("Expected JSON data properties");
      return quote(key) + ":" + encode(property.value, ancestors);
    });
    return "{" + fields.join(",") + "}";
  } finally {
    ancestors.delete(value);
  }
}

/** Pass the validated command fields and payload before checking admission policy. */
export function canonicalRequestJson(request: CanonicalRequestV1): string {
  const { tool_id, version, max_price_paise, payload } = request;
  if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(max_price_paise) || max_price_paise < 0) {
    throw new TypeError("Invalid request version or ceiling");
  }
  return encode({ tool_id, version, ceiling: max_price_paise, payload }, new Set());
}

/** Raw HMAC-SHA-256 bytes suitable for storage in the run's bytea tombstone. */
export function canonicalRequestDigest(secret: Uint8Array | KeyObject, request: CanonicalRequestV1): Buffer {
  return createHmac("sha256", secret).update(canonicalRequestJson(request), "utf8").digest();
}
