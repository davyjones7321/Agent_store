**Milestone 3 remains open.** I recorded the revision as H17 in [DECISIONS.md](/C:/Users/DavyJ/Desktop/agent-store/DECISIONS.md:139). Build, typecheck and the focused GSTIN verifier tests passed. The root test exited 1 after hosted polling received HTTP 429. The final SQL assertions did not run, and the live Kata probe was skipped.

**Next Coder actions**

1. Handle `Note: RCM: Yes` consistently with standalone `RCM: Yes`. Add a hosted regression proving `unsupported`, zero capture, all 1,250 paise released and no `run_results` row. Preserve acceptance of an explicit negative flag.
2. Honor `Retry-After` when polling, bound the total wait, and include the fixture name and response error on failure.
3. Rerun all three root gates with `INVOICE_TESSDATA` and `POSTGRES_BIN` set. Retain the OCR, settlement and SQL output. Run the live Kata probe on the configured host to verify timeout cleanup and clean scratch for the next tenant.

The approval request to update the protected PowerShell harness failed. It still saves only output tails, so the next run needs a separate full test log. Control returns to the runner.