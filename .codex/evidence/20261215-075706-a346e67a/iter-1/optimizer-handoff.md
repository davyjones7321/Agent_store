**Milestone 3 remains incomplete.** The Evaluator returned `revise`. Build and typecheck exited 0. The root test exited 1 because Python could not import Pillow during test discovery. OCR and PostgreSQL settlement remain unverified. [Evaluator report](.codex/evidence/20261215-075706-a346e67a/iter-1/eval-report.json)

I recorded the verdict in decision H15 and added the Python and OCR prerequisites to the root instructions. `AGENTS.md` is 9,791 bytes, within the 12,000-byte limit. `git diff --check` passed for both edits. [DECISIONS.md](./DECISIONS.md#repository-and-harness-decisions) · [AGENTS.md](./AGENTS.md#development-on-windows)

**Next Coder iteration**

- Provision the pinned Python packages and English OCR data in the interpreter used by the runner.
- Fix page attribution and reverse-charge parsing. Verify that a genuine blank page counts, an unrelated notes page releases the full hold, and both spellings of `Reverse Charge: No` preserve eligibility.
- Supply the disposable offline launcher and independent verifier. Demonstrate process-tree termination and scratch cleanup before reuse. Verify that an altered legal name or missing taxable-amount evidence yields `needs_review`, zero capture and full release.
- Add rotated and conflicting visible/text-layer fixtures. Run all three root gates with `POSTGRES_BIN` configured and retain the worker, API and SQL assertion output.

Control returns to the runner for iteration 2.