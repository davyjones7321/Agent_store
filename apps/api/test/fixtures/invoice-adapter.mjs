import { isDeepStrictEqual } from "node:util";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fixturePdf, fixtureThreePagePdf, invoice } from "./invoice.mjs";

// This adapter recognises only the fabricated invoice used by the runtime test.
export async function dispatch(input, signal) {
  signal.throwIfAborted();
  if (input.media !== "application/pdf" || !input.bytes.equals(fixturePdf)) {
    return { outcome: "unsupported", reason_codes: ["fixture_mismatch"] };
  }
  return { outcome: "accepted", result: invoice() };
}

export async function verify(input, result, signal) {
  signal?.throwIfAborted();
  if (input?.media !== "application/pdf") return false;
  const pages = input.bytes.equals(fixturePdf) ? 1 : input.bytes.equals(fixtureThreePagePdf) ? 3 : 0;
  return pages > 0 && isDeepStrictEqual(result, invoice(pages));
}

const workerFixtures = new Map();
export function workerFixture(kind) {
  if (!workerFixtures.has(kind)) {
    const script = fileURLToPath(new URL("../../../../workers/invoice/tests/fixtures.py", import.meta.url));
    workerFixtures.set(kind, execFileSync(process.env.INVOICE_PYTHON ?? "python", ["-B", script, kind], {
      timeout: 5000, maxBuffer: 5 * 1024 * 1024,
    }));
  }
  return workerFixtures.get(kind);
}
