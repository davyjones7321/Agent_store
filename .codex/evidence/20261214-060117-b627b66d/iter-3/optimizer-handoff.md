**Milestone 1 remains `revise` after iteration 3 of 3.** Build and typecheck passed. All 7 harness tests and 11 shared-contract tests passed, but `pnpm test` exited 1 because `initdb` was missing. The migration and SQL assertions never ran. The runner must end this cycle nonzero. [Evaluator report](.codex/evidence/20261214-060117-b627b66d/iter-3/eval-report.json)

I documented the UUID spelling and receipt reason-code requirements in [AGENTS.md](AGENTS.md) and recorded their rationale, source and pending implementation status in [decision H08](DECISIONS.md#repository-and-harness-decisions). Root instructions total 9,208 bytes. Only those two documents changed.

**Next Coder action in a new cycle**

1. Prevent replacement of an open run’s bound upload. Verify its original ID and content HMAC survive a replacement attempt.
2. Create the purchase lot and post its funding move atomically. Verify that a payment role can replay funding without direct write access to lot balances.
3. Enforce unique receipt reason codes in PostgreSQL and bare hyphenated UUIDs across REST and MCP. Cover duplicate codes and `urn:uuid:` inputs in regression tests.
4. Put `initdb`, `pg_ctl` and `psql` on `PATH` or set `POSTGRES_BIN` before starting the new cycle. Capture green build, test and typecheck evidence, including fresh migration application, non-owner tenant reads and terminal-outcome comparison.