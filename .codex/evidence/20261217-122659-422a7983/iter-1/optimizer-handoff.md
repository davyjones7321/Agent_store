**Milestone 4 sign-off remains pending.** All three Windows gates exited 0, and PostgreSQL passed the three requested monetary regressions. The Evaluator returned `revise` on two additional refund cases. I recorded the verdict and evidence in [DECISIONS.md, H32](/C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md:154). [Gate results](/C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261217-122659-422a7983/iter-1/checks.json) · [Full reviewed test log](/C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261217-122659-422a7983/iter-1/check-test.log) · [Evaluator report](/C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261217-122659-422a7983/iter-1/eval-report.json)

The runner can return both fixes to the Coder.

1. When 250 paise were already consumed, release the owner reservation and recover the remaining 9,750 paise atomically. Verify zero pending and available credit, one billing adjustment, a 250-paise reconciliation shortfall, and unchanged postings on redelivery.
2. When the provider marks a payment `refunded` and the ledger records 11,800 paise refunded, verify that an explicit provider total of 11,799 opens one reconciliation case across redeliveries and 11,800 is accepted. Both paths must preserve the journal.

Live Razorpay settlement remains unverified.