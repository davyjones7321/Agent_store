# Agent Store (India)

Build the first-party GST invoice pilot for Indian AP and ERP teams. The executable contract is in [evaluation-and-spec-1.md](evaluation-and-spec-1.md). Consult [DECISIONS.md](DECISIONS.md) for provenance, inherited platform rules and deferred work. Web reading requires its own buyer, permission, quality and margin gates. Marketplace payouts and publisher tolls are deferred.

## Development on Windows

Use Git 2.54, Node 24.15.x, pnpm 9.15.4 and Python 3.13 for the invoice worker. Run in PowerShell from the repository root. Install once per lockfile change in the checkout that runs the gates. If the Coder adds workspace dependencies during a cycle, complete the frozen install before handing off to the Evaluator.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm typecheck
```

Build emits the shared TypeScript package. Typecheck runs the compiler with no emit. Tests exercise the shared contracts and the PowerShell workflow with local stand-ins for Codex and pnpm. Add each implemented workspace's build, test and typecheck scripts to its manifest. Pilot release tests in the specification apply as their features land.

Before running the root gates or starting a cycle, install the pinned invoice requirements into the Python 3.13 interpreter the runner will use. Set `INVOICE_PYTHON` to its absolute path if needed. Set `INVOICE_TESSDATA` in the same shell to the directory containing the pinned `eng.traineddata`. The worker checks its digest during OCR. [Worker setup and dependency pins](workers/invoice/README.md)

Before running `pnpm test` or starting the three-agent cycle, put PostgreSQL's `initdb`, `pg_ctl` and `psql` on `PATH`, or set `$env:POSTGRES_BIN` to the directory containing all three executables. The test runner starts a temporary local cluster, applies the ordered migrations to a fresh database and executes the SQL assertions in `db/tests`. Include the database output in the test log and propagate setup, migration and assertion failures to the root exit code. Exercise tenant read policies under a non-owner role subject to row-level security. Verify that the role can read its own receipts and results and sees no rows for another account.

Use `apps/api` for Hono REST and Streamable HTTP MCP, `apps/web` for the Next.js owner dashboard, `packages/shared` for versioned contracts, `workers/invoice` for the offline Python parser and `db/migrations` for ordered PostgreSQL SQL. Keep parsing, network I/O and model calls outside money transactions. REST and MCP share admission, receipts, quotas and one idempotency namespace. Expose exactly `search_tools`, `call_tool` (submit/status) and `get_balance`.

## Money, execution and replay

- Use bare hyphenated UUIDs for REST and MCP idempotency keys, upload IDs and run lookups. Store unique receipt reason codes. Exercise these boundaries in the PostgreSQL and shared contract tests so admitted identifiers reach storage and stored receipts validate on both transports.
- Persist every monetary column as PostgreSQL `BIGINT` paise. Bound public integer amounts to the JSON safe range. Use exact decimal arithmetic for rates and quantities. The append-only, balanced journal is authoritative. Only posting procedures change projections. Allocate exact FIFO lots by creation time and ID. Corrections are linked compensating moves.
- Reserve entitlement **and** both daily budgets. In one short transaction authenticate/authorise, lock and check dedupe, immutable version, ownership, price ceiling, available credit, key and account caps. Stamp Asia/Kolkata budget date. Bind sealed input, post the hold and insert the durable job together. Reply 202 after commit. Invoice hold = 250 × authorised physical pages (1–5). Approved web hold = 100 paise. Enforce the caller ceiling and key cap on the entire hold.
- Execute outside the transaction in a single-use sandbox. Fence claims, heartbeats and completions by lease epoch and database time. At most two attempts share a hold and absolute deadline. Retry uncertain provider work only with guaranteed same-operation deduplication or retrieve its recorded result.
- Trusted finalisation locks and rechecks open state, epoch, lease, freeze and deadline. In one commit store the accepted encrypted result, capture verified units, release the remainder to the held lots, convert both budgets on the original IST date and terminalise the job/receipt. Failures, timeouts, unsupported inputs and `needs_review` capture zero. Terminal charge + release = original hold. Reject stale completions. Sweep overdue holds every 5 seconds.
- Lock account, key if applicable, run, scope-ordered spend rows, FIFO lots, then job. Release lease-only locks before taking money locks. Cap reductions honour open holds. Revocation/security freeze fences and releases affected work. Refunds use unreserved credit from the specific purchase. Reconcile accounts, lots, budgets, receipts, PA settlements and bank daily. Freeze affected spend on the first unexplained paisa.
- Unique `(account_id,key_id,idempotency_key)` across REST/MCP. Authenticate receipt access, compare keyed canonical tool/version/ceiling/payload digest **before** new-run checks. Exact retry replays the same run for free, changed digest returns 409. Preserve the tombstone for the pilot account's lifetime. Result deletion/expiry, disconnect and transport changes cannot authorise another charge.
- Charge 250 paise per verified physical invoice page only when the whole supported document passes the closed schema, source-evidence and exact accounting gates. Before capture, the trusted verifier independently recomputes the monetary comparisons and requires every critical check to pass. No partial billing. Web capture requires an authorised, useful main document passing the content gate. Treat inputs and results as untrusted data. Workers have no ledger, merchant or infrastructure credentials.

## Indian payments, tax and privacy

- Domestic owner-only hosted UPI purchase. The pilot assumption is 10,000 paise first-party entitlement plus 1,800 GST, 11,800 gross. Unused credit is a liability. Recognise service revenue on tool capture. Forbid transfers, withdrawals, third-party redemption, auto-recharge and pilot expiry. Verify the signed raw webhook and authoritative PA capture against merchant, environment, order, owner, INR and amount. Issue one funded lot per order. Refund only to the original source. Never fund from a browser callback.
- Live collection requires PA acceptance of the actual principal-supplier flow and CA/counsel review of classification, place/time of supply, documents, tax, refunds and retention. Marketplace tax assumptions in the decision log are for future review.
- Record each tenant's AP purpose, lawful ground, rights to the files and agency/end-client authority. Agree fiduciary/processor roles, DPA, providers, regions, security, grievance and rights handling. Account/billing/security have their own purposes. Restrict production access to approved paths, including the receiving host. Keep fixtures fabricated or separately authorised and redacted. Forbid training on production payloads.
- Seal upload bytes in private, unversioned transient storage excluded from snapshots and backups. Keep the opaque object binding in PostgreSQL. Expire unbound inputs in 15 minutes. Purge terminal inputs/intermediates within 15 minutes and sweep hourly. Encrypted results last up to 24 hours with earlier authorised deletion. Backups age out within 30 days. Apply tombstones before a restore serves data. Keep purpose-specific statutory records and agreed holds separately with audited access and dated deletion. Suppress payloads, URLs with queries, GSTINs, prompts, tokens and bank data in logs.
- India-region data and security logs are a pilot choice. Counsel confirms phased DPDP duties and any transfer/sector rules at launch. Maintain applicable CERT-In logs for 180 days and exercise six-hour reporting for covered incidents. Escalate to the fiduciary immediately and rehearse forthcoming DPDP notices and the 72-hour detailed Board report.

## Three-agent cycle

For Milestone 3, retain and link the OCR, hosted settlement and PostgreSQL test output in the Coder handoff. Link the full reviewed test log at `iter-<n>/check-test.log` because the 40-line tail can contain only the final SQL assertions. Preserve the reviewed logs when collecting post-Optimizer checks. Record Windows dev-host completion when all three gates pass. Record a skipped local Kata probe and link the live Linux release-host probe output when available.

```powershell
powershell.exe -NoProfile -File .\.codex\run-cycle.ps1 -Task "Implement the agreed acceptance criteria"
```

The runner uses the three Markdown role files as prompts for separate `codex exec` processes. Supply an authenticated Codex CLI with access to `gpt-6.2-sol` (Coder) and `gpt-6.2-astra` (Evaluator/Optimizer) and pnpm on PATH. Each iteration runs **Coder → Evaluator → Optimizer** sequentially. Each process performs only its assigned role. Launching nested cycles or delegating to other agents violates this contract.

1. **Coder** (`gpt-6.2-sol`, medium reasoning) implements the task and addresses prior findings. Preserve pending user edits.
2. **Evaluator** (`gpt-6.2-astra`, high reasoning) reviews the complete working tree read-only. The runner executes the three root gates and supplies actual exit codes and output. The Evaluator returns structured evidence and a verdict. The runner validates it and publishes `.codex/eval-report.json`.
3. **Optimizer** (`gpt-6.2-astra`, high reasoning) records durable decisions and maintains AGENTS.md, DECISIONS.md and harness/docs. Product fixes return to the Coder with the review. Preserve the Evaluator's findings.

Exit successfully only on a pass followed by a successful Optimizer and green final checks. Revisions feed the next Coder. Stop after at most three iterations, including the initial one. A command/agent failure that prevents a valid review, malformed report or exhausted budget exits nonzero. Each run writes a timestamped **Codex Evidence Pack** under `.codex/evidence/<run-id>/` (with `.codex/evidence/latest-manifest.json`), capturing `manifest.json`, per-iteration handoffs, command logs, `eval-report.json`, and git status/diff snapshots alongside `.codex/eval-report.json`.
