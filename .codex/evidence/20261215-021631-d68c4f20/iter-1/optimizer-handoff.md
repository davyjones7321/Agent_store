**Milestone 2 remains pending.** The `search_tools` fix compiles. Build and typecheck passed. PostgreSQL started, but `pnpm test` exited 1 during tenant setup, before the API acceptance assertions and final SQL checks ran. I recorded the verification status and acceptance criteria in [DECISIONS.md, H11](C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md:133). [Evaluator report](C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261215-021631-d68c4f20/iter-1/eval-report.json)

**Next Coder action**

1. Bind `request_hmac` and `billing_snapshot_ciphertext` to separate SQL parameters in the tenant fixture.
2. Update the usage schema to accept the metadata-only success receipt and validate the actual `usage:read` response with invoice results omitted.
3. Use a fabricated three-page PDF to verify a 750-paise capture and 500-paise release. Verify that claiming three pages against a one-page PDF releases the full 1,250-paise hold.

Return the fixes to the runner for all three root gates with `POSTGRES_BIN` set. A passing evaluation can then support the completion entry.