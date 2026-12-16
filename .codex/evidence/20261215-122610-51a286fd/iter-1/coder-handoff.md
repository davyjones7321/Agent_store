Implemented the reverse-charge and GSTIN fixes. Milestone 3 remains open pending verification.

**Evaluator handoff**

- [Invoice extractor](/C:/Users/DavyJ/Desktop/agent-store/workers/invoice/extract.py) rejects explicit RCM declarations. The [hosted receipt regression](/C:/Users/DavyJ/Desktop/agent-store/apps/api/test/integration.test.mjs) requires `unsupported`, zero capture, full release of 1,250 paise, and no stored result.
- The [trusted verifier](/C:/Users/DavyJ/Desktop/agent-store/apps/api/src/invoice-worker.ts) independently checks both GSTIN checksums and state prefixes. The tests correct the positive check digits and require full release when a bad checksum or state mismatch survives worker replay.
- The [OCR fixtures](/C:/Users/DavyJ/Desktop/agent-store/workers/invoice/tests/fixtures.py) now render the fabricated invoice at 216 dpi. The PNG, JPEG, and rotation tests retain the production confidence threshold and check the rotated evidence against display coordinates.

Direct TypeScript build and typecheck passed, along with 12 shared contract tests and seven invoice-worker API tests. The live Kata probe was skipped. The sandbox blocked pnpm provisioning and access to Python 3.13, and PostgreSQL failed to start its temporary server. Escalation requests failed, so the root gates, OCR cases, and hosted settlement regressions remain unverified. The completion entry in `DECISIONS.md` is pending the Optimizer’s review.