Milestone 1 is implemented.

- Added the PostgreSQL schema with tenant-scoped foreign keys, BIGINT paise, an append-only journal, FIFO lot posting, spend budgets, upload sealing, and durable receipts. [Migration](C:/Users/DavyJ/Desktop/agent-store/db/migrations/001_initial.sql)
- Added versioned TypeScript contracts and strict Ajv schemas for REST v1, all three MCP tools, and GST invoice extraction. Included canonical HMAC-SHA-256 request digests and the Asia/Kolkata budget-date helper. [Shared package](C:/Users/DavyJ/Desktop/agent-store/packages/shared/src/index.ts)
- `pnpm build`, `pnpm test`, and `pnpm typecheck` passed. All 16 tests passed. The migration and SQL smoke tests also passed on embedded PostgreSQL 17.5, covering funding and capture replay, cross-tenant key rejection, refund isolation, and receipt retention after result deletion. [SQL tests](C:/Users/DavyJ/Desktop/agent-store/db/tests/001_initial.sql)

Multi-session locking and lease races remain unverified.