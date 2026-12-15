import { isDeepStrictEqual } from "node:util";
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
