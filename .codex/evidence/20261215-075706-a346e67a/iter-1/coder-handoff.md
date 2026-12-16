Milestone 3 implementation is ready for Evaluator review. Completion remains pending the full test gate.

- [Invoice worker](workers/invoice/README.md) validates PDF, PNG and JPEG inputs, extracts source coordinates offline, and checks GSTINs and invoice arithmetic. Unsupported documents and discrepancies return zero-charge outcomes.
- [API adapter](apps/api/src/invoice-worker.ts) applies input and output caps, enforces a 45-second timeout, and validates results against the shared invoice v1 schema before independent verification.
- Fabricated worker and API tests cover one-page and three-page invoices, GST math discrepancies, six-page rejection, inert instructions, and replay.

`pnpm build`, `pnpm typecheck`, the shared contract tests, and the adapter process tests passed. A fabricated mapper result also passed shared-schema validation. `pnpm test` stopped at a missing `pypdf` dependency. A separate PostgreSQL run with `POSTGRES_BIN` reached `pg_ctl`, which could not start the cluster under the sandbox. Escalation requests for dependency installation and PostgreSQL execution failed.

Production execution requires an approved disposable launcher and independent verifier. Parser, OCR, and PostgreSQL settlement acceptance remain unverified, so the Milestone 3 completion entry in `DECISIONS.md` remains pending.