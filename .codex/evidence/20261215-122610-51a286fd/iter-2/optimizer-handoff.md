**Milestone 3 remains open.** Iteration 2 recorded exit 0 for `pnpm build`, `pnpm test` and `pnpm typecheck`, including OCR, hosted receipts and PostgreSQL assertions. The Evaluator confirmed both parties’ GSTIN checksum and state-prefix checks. [Evaluator report](.codex/evidence/20261215-122610-51a286fd/iter-2/eval-report.json)

**Iteration 3 Coder handoff**

1. Reject `Note: RCM applicable.` and `Note: This supply is subject to RCM.` before discarding invoice notes. For each, verify a hosted `unsupported` receipt, zero capture, all 1,250 paise released and no stored result. Preserve acceptance of `Note: RCM: No`.
2. Run the live Kata probe on the configured host. Retain evidence that the descendant was running before timeout, the guest was removed and the next tenant received clean scratch. Iteration 2 skipped this probe.

Recorded the findings in [DECISIONS.md](DECISIONS.md:140) and added evidence-retention instructions to [AGENTS.md](AGENTS.md:45). The approval service rejected the request to update the protected harness for automatic full-log capture, so the next Coder handoff needs to link the detailed output. `git diff --check` passed for both documents.