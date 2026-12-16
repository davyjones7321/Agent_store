**Windows dev-host checks passed. Milestone 3 sign-off remains pending.** In iteration 2, `pnpm build`, `pnpm test` and `pnpm typecheck` each exited 0. The reviewed tests covered Tesseract OCR, H19 hosted receipts, supplier and buyer GSTIN checksums, hosted settlement, PostgreSQL migrations and non-owner RLS. [Full reviewed iter-2/check-test.log](/C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-025957-0e275dab/iter-2/check-test.log)

The Evaluator returned `revise`. The next Coder iteration has two billing fixes. [Evaluator report](/C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-025957-0e275dab/iter-2/eval-report.json)

1. Recognise `RCM: Yes` after payment terms in the same note. Verify an `unsupported` hosted receipt with zero capture, all 1,250 paise released and no stored result.
2. Independently reject nonzero IGST on an intra-state invoice, even when worker replay agrees. Verify a `needs_review` receipt with zero capture, full release and no stored result.

I added H24 to record the gate results, both blockers and the local Kata skip. `INVOICE_KATA_PROBE_IMAGE` was unset on Windows. The live probe remains a Linux release-host gate. [DECISIONS.md](/C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md:146)