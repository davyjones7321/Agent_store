**All three Windows gates passed. Milestone 3 sign-off remains pending.** The reviewed run passed Tesseract OCR, supplier and buyer GSTIN checksum checks, hosted settlement, PostgreSQL migrations and non-owner RLS assertions. Both H19 receipts returned `unsupported`, captured zero, released all 1,250 paise and stored no result. [Full reviewed test log](<C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-025957-0e275dab/iter-1/check-test.log>)

The Evaluator returned `revise`. The next Coder iteration has two actions. [Evaluator report](<C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-025957-0e275dab/iter-1/eval-report.json>)

1. Parse the reverse-charge flag with its answer. Verify that `Note: RCM - Yes` produces the H19 receipt outcome and `Note: RCM applicable: No` remains supported.
2. Require source locations for every nonzero line or total cess amount. Verify that missing evidence yields `needs_review`, zero capture and full release even when replay agrees.

I added H23 to record the Windows gate results and the local Kata skip. `INVOICE_KATA_PROBE_IMAGE` was unset. The live timeout, guest removal and clean-scratch probe remains a Linux release-host gate. [DECISIONS.md](<C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md>)