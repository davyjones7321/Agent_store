**Milestone 4 sign-off remains pending.** The Windows runner recorded exit 0 for `pnpm build`, `pnpm test` and `pnpm typecheck`. The Evaluator returned `revise`. I recorded the verdict and five blockers in [DECISIONS.md, H28](C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md:150). [Full reviewed test log](C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-172559-8a55d187/iter-1/check-test.log) · [Evaluator report](C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-172559-8a55d187/iter-1/eval-report.json)

The next Coder iteration should fix and regression-test all five findings:

1. Preserve the freeze and discrepancy when a 250-paise hold cannot be released against a 249-paise balance, and continue reconciliation for the next tenant.
2. Quarantine a verified capture missing its order reference. Duplicate delivery must produce one case, one alert and zero credit.
3. Freeze the affected account on an attributable capture mismatch, release its holds and verify another tenant can still spend.
4. Release the revoked key’s holds and both daily reservations before revocation returns success. Verify immediate credit availability to a second key and rejection of stale completion.
5. Reconcile held, captured and released amounts by account, run and purchase lot. Test a wrong-lot allocation that preserves the run total.

Live Razorpay settlement remains unverified. Control returns to the runner for iteration 2.