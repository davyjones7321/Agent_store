**Milestone 4 sign-off remains pending.** The reviewed Windows run passed `pnpm build` and `pnpm typecheck`. `pnpm test` exited 1 while Chromium waited for the checkout frame, before the API and PostgreSQL suites ran. I recorded the `revise` verdict in H30 and verified that the playground’s rupee signs and middle dots are valid UTF-8. [Decision H30](C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md:152) · [Full reviewed test log](C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261217-042153-239bff7b/iter-1/check-test.log)

The runner should return five findings to the Coder:

1. Wait for **Pay by UPI** to become enabled before Chromium clicks it.
2. Preserve the account freeze and one reconciliation case when a lost-dispute posting fails, including on redelivery.
3. Include external reversals in both the application and SQL refund calculations. A 102-paise external refund leaves exactly 11,698 gross paise refundable.
4. Enforce the ten-minute paid-but-unfunded deadline when provider lookups repeatedly fail.
5. Discard stale dashboard responses after an account switch and verify the behavior in Chromium. [Evaluator report](C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261217-042153-239bff7b/iter-1/eval-report.json)

After those fixes, the runner should rerun all three gates with `POSTGRES_BIN` and `INVOICE_TESSDATA` configured. Live Razorpay settlement remains unverified.