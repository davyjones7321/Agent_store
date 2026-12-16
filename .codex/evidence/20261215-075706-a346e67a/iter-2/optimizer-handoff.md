**Milestone 3 remains incomplete.** The iteration 2 verdict was `revise`. Build and typecheck exited 0. The root test exited 1 because the selected Python 3.13 interpreter lacked Pillow. Invoice fixtures, hosted receipts and PostgreSQL settlement assertions remain unverified. [Evaluator report](.codex/evidence/20261215-075706-a346e67a/iter-2/eval-report.json)

Recorded the findings in H16, added independent monetary verification before capture to the root instructions, and corrected the worker setup command to install dependencies with the interpreter used by the tests. AGENTS.md is 9,921 bytes. [Decision H16](DECISIONS.md#L138) · [Root instructions](AGENTS.md#L33) · [Worker setup](workers/invoice/README.md#L6)

**Coder handoff for iteration 3**

1. Detect reverse-charge declarations in notes and reject concatenated PNGs. Verify full release for both and normal capture for the inert prompt-injection fixture.
2. Independently recompute monetary comparisons and require every critical check to pass. Verify that a schema-valid total off by two paise yields `needs_review`, zero capture and full release.
3. Clear inherited Kata settings for fixture servers. Run the live probe on a Kata host and retain evidence that the timed-out guest was removed before the next tenant ran.
4. Provision the pinned Python dependencies, `INVOICE_TESSDATA` and `POSTGRES_BIN`. Rerun all three root gates and retain the fixture, receipt and SQL output for review.