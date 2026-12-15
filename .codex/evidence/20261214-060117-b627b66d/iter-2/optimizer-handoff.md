**Iteration 2 verdict remains `revise`.** Build and typecheck passed. All 7 harness tests and 11 shared-contract tests passed. `pnpm test` exited 1 because `initdb` was unavailable, before any migration or SQL assertion ran.

Updated [AGENTS.md](./AGENTS.md) with the PostgreSQL prerequisites and tenant read-isolation checks. Recorded decision H07 in [DECISIONS.md](./DECISIONS.md), superseding H06’s implementation status. `AGENTS.md` is 8,925 bytes. Verified that the [Evaluator report](./.codex/eval-report.json) retained its original hash.

**Coder handoff for iteration 3 of 3**

1. Make `initdb`, `pg_ctl` and `psql` available to the runner through `PATH` or `POSTGRES_BIN`.
2. Preserve cumulative tax rounding when pending refunds settle or release out of order. Cover the reported pair of 3-paise refunds in SQL.
3. Prevent replacement of bound web input and accepted result ciphertext. Preserve input purge and make result deletion atomic with its tombstone. Verify the receipt and charge survive deletion.
4. Align stored terminal outcomes with the REST and MCP receipt schemas. Validate a receipt for every supported outcome.
5. Test receipt and result reads as a non-owner subject to row-level security, using both its own account and another tenant.

Control returns to the runner. The final gate evidence must show the fresh database applying `db/migrations/001_initial.sql`, executing `db/tests/001_initial.sql`, and all three root checks exiting zero.