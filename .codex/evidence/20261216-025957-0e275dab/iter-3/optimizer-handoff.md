**Milestone 3 Windows dev-host checks are complete. Sign-off remains blocked.** The runner’s build, test and typecheck each exited 0. The reviewed tests passed Tesseract OCR, supplier and buyer GSTIN checksum checks, H19 hosted settlement, PostgreSQL migrations and non-owner RLS. I recorded the results in [decision H25](C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md:147). [Full reviewed iteration 3 test log](C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-025957-0e275dab/iter-3/check-test.log)

The Evaluator returned `revise` in iteration 3 of 3. Two fixes return to the Coder in a future cycle. [Evaluator report](C:/Users/DavyJ/Desktop/agent-store/.codex/evidence/20261216-025957-0e275dab/iter-3/eval-report.json)

- Recognise `Subject to RCM.` after payment terms in the same note. The hosted receipt must report `unsupported`.
- Require the printed local tax kind and its source location when SGST or UTGST applies. An invoice showing 900 paise of SGST with `local_tax_kind: null` must yield `needs_review`.

Both regressions must verify zero capture, release of all 1,250 paise and no stored result. The live Kata probe skipped on Windows because `INVOICE_KATA_PROBE_IMAGE` was unset. Its live isolation check remains a Linux release-host gate.