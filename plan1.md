# Agent Store (India) — Revised Plan (plan1.md: Option B Pilot)

## 1. Strategic Pivot from `plan.md`
Incorporating the findings from the first evaluation:
* **Defer the 2-sided marketplace** until Phase 1 proves repeat paid usage by real buyers.
* **Fix the "10-line script" weakness** of the dispatch pilot: instead of PIN lookups and parcel weight math (which any dev can DIY locally in 20 minutes), Phase 1 will sell **two high-pain, hard-to-DIY tools** that AI agents and Indian automation teams genuinely struggle to build and maintain reliably.
* **Preserve all India compliance & economic guardrails:** Closed-system first-party credits only in Phase 1 (₹100 ex-tax / ₹118 gross via UPI), `BIGINT` paise ledger, and Phase 2 marketplace gated on repeat purchases + PA/CA approval (Razorpay Route / Cashfree Easy Split, 0.5% GST TCS, 0.1% TDS under Income-tax Act 2025 Sec 393(1)).

---

## 2. Phase 1 Target Buyer & Offer

### Target Buyer
* Indian **SME finance / ERP automation agencies, CA-tech builders, D2C ops teams, and AI agent builders** who process Indian GST invoices or need agents to read messy JS-heavy web pages reliably.

### Commercial Offer
* **One Pilot Pack:** **₹100** in ex-tax service credit (**₹118 total** including 18% GST) via hosted UPI Checkout (Razorpay/Cashfree).
* Non-transferable, first-party closed credits, no auto-recharge, no expiry during pilot.
* Free public fixture playground + REST quickstart + tested Master MCP configuration.

---

## 3. The First Two "Hard-to-DIY" Tools

### Tool 1: `in.gst_invoice.extract` — **₹2.50 per page (250 paise)**
* **What it does:** Accepts a bounded Indian GST invoice PDF or image (strict max size e.g. 5 MiB, max 5 pages per call in pilot) and returns **strictly typed, schema-validated JSON**:
  * Supplier & buyer GSTIN, legal name, state code
  * Invoice number, invoice date, place of supply
  * Line items (description, HSN/SAC, qty, taxable value, CGST/SGST/IGST rates & amounts)
  * Totals + **deterministic accounting audit flags** (verifies `taxable_value + taxes == total`, state code matches intra/inter-state CGST+SGST vs. IGST, and GSTIN checksum format is valid).
* **Why buyers pay instead of DIY:** Prompting a raw LLM on messy scanned/multi-table Indian GST invoices hallucinates numbers, misses HSNs, and fails tax math checks. Combining extraction + deterministic GST math validation saves hours of edge-case engineering.
* **Billable outcome:** Schema-valid JSON + math verification report. Unsupported/corrupt files or internal errors are **not charged**.

### Tool 2: `in.web.clean_read` — **₹1.00 per page (100 paise)**
* **What it does:** Accepts a public `https://` URL, renders JavaScript in an isolated headless browser (Playwright) with strict timeouts and content-size caps, strips navigation/ads/scripts, and returns **clean, bounded Markdown** + title/canonical URL/fetch timestamp.
* **Why buyers pay instead of DIY:** Running headless Chromium in production (memory leaks, timeouts, cookie banners, proxy/container management) is painful for small teams and impossible inside lightweight serverless agents.
* **Safety & Rights Guardrails:** Strict SSRF protection (block private/loopback/metadata IPs, validate DNS resolution & redirects), no CAPTCHA bypassing, no authenticated/paywalled scraping, respect `robots.txt` / opt-out, strict per-call timeout (e.g. 12s).
* **Billable outcome:** Non-empty clean Markdown within size bounds. Timeouts, blocked/unreachable targets, or internal errors are **not charged**.

---

## 4. Architecture Adjustments for Remote I/O & Heavy Compute
Unlike pure local math/DB lookups, both Option B tools involve **heavy compute / network I/O** (headless browser rendering, PDF/OCR parsing). Therefore:
1. **Never hold a PostgreSQL transaction open during execution:**
   * **Step 1 (Short DB Tx):** Authenticate, check idempotency key, verify account/key status & daily caps, **atomically reserve** `max_price_paise` (`available → reserved`).
   * **Step 2 (Isolated Worker Execution):** Dispatch to isolated sandboxed worker (Playwright container / PDF extraction worker) with strict CPU/RAM/time limits.
   * **Step 3 (Short DB Tx):** On billable success, **capture** actual price (`reserved → consumed`, release any remainder); on failure/timeout, **release** reserved funds back to `available`.
2. **Master MCP Gateway (3 Meta-Tools):** Keep `search_tools`, `call_tool`, and `get_balance` over Streamable HTTP + matching REST v1 endpoints.
3. **Tech Stack:** TypeScript (Node LTS), Next.js (dashboard), Hono (REST + MCP), PostgreSQL (`pg` + SQL migrations), plus an isolated worker service (Node/Playwright + Python or Node PDF/OCR worker) running on separate container/egress-restricted network.

---

## 5. Unit Economics Check (Target Margins)
* **`in.gst_invoice.extract` (₹2.50/page):**
  * Payment fee (~2.78% incl. GST): ~₹0.07
  * Compute/OCR/model inference cost: target ≤ ₹0.40–₹0.60/page
  * **Estimated contribution:** ~₹1.80+/page (~72% margin)
* **`in.web.clean_read` (₹1.00/page):**
  * Payment fee (~2.78% incl. GST): ~₹0.03
  * Headless browser compute/egress: target ≤ ₹0.15–₹0.25/page
  * **Estimated contribution:** ~₹0.72+/page (~72% margin)

---

## 6. Phase 2 Gate (Unchanged Discipline)
Only open the two-sided marketplace (Razorpay Route / Cashfree Easy Split, 0.5% GST TCS, 0.1% TDS Sec 393(1), and website bot-tollbooth) after:
1. At least 5 of 10 pilot teams fund a ₹118 pack within 14 days.
2. At least 3 run real production jobs on 3+ distinct days over 30 days.
3. At least 2 purchase a second pack with their own money within 30 days.
4. At least 3 paying teams request the same missing third-party capability.
