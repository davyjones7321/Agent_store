Milestone 3 code is ready for Evaluator review. Release verification remains incomplete.

- The Python worker now requires invoice evidence on every nonblank page, counts genuine blank pages, and handles both spellings of `Reverse Charge: No`. Fabricated fixtures cover rotated evidence and conflicting visible and hidden amounts. [Invoice worker](/C:/Users/DavyJ/Desktop/agent-store/workers/invoice)
- The API checks required evidence and compares the candidate with a fresh extraction of the sealed upload. The Kata launcher waits for guest removal before returning a timed-out slot and quarantines capacity if removal fails. [API adapter](/C:/Users/DavyJ/Desktop/agent-store/apps/api/src/invoice-worker.ts)

Direct TypeScript build and typecheck passed, along with 12 shared contract tests, seven harness tests, and five API worker tests. The live Kata probe was skipped. The root `pnpm` gates could not start because the pinned pnpm download was blocked. Python and OCR provisioning were also blocked, and PostgreSQL could not start under the managed Windows token. Escalation requests failed to open.

The Python fixtures, hosted settlement assertions, and live microVM cleanup still need verification. `DECISIONS.md` retains the prior incomplete status.