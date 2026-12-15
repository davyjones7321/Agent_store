**Milestone 2 Coder handoff**

- Added Hono REST v1 and Streamable HTTP MCP with `search_tools`, `call_tool`, and `get_balance`. Both transports share API-key authorization, idempotency, FIFO credit reservation, IST budgets, and durable jobs.
- Added the trusted coordinator, lease fencing, encrypted results with 24-hour expiry, and the five-second overdue-hold sweeper.
- Updated `apps/api`, `db/migrations`, `db/tests`, and `pnpm-lock.yaml`. Added integration tests for the 100-job credit race, 100 cross-transport retries, conflicts, midnight rollover, tenant isolation, and refund races.

**Verified:** All three migrations and both SQL assertion files passed on fresh PostgreSQL 17. The 12 shared contract tests, seven cycle harness tests, and offline frozen lockfile validation passed.

**Still open:** The full API build, typecheck, and REST/MCP integration suite remain unverified. The sandbox blocked npm downloads, and escalation returned `approval request failed`. Invoice admission defaults to disabled until the trusted worker verifier is wired in. The web reader remains gated.