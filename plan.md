# Agent Store (India) — Initial Product & Architecture Plan

## 1. Vision & One-Liner
**Agent Store (India)** is an INR-native, UPI-funded marketplace and MCP gateway where Indian developers, SaaS tools, data providers, and websites monetize AI agents per call—and where AI agents discover, test, and pay for any tool through **one single connection**.

---

## 2. The Problem We Solve

### Demand Side (AI Builders & Agents in India)
* To give an agent real-world Indian capabilities (GST/PAN verification, WhatsApp/SMS notifications, logistics/pincode checks, PDF parsing, web scraping), a builder currently has to:
  * Sign up for 5–10 separate vendors.
  * Lock up ₹500+ minimum recharges per vendor (₹2,500+ fragmented across dashboards).
  * Manage multiple API keys, auth flows, and international USD card failures (RBI recurring/forex friction).
* **Our promise:** Top up ₹199 once via **UPI**, connect **one Master MCP**, and let your agent pay per call across all tools.

### Supply Side (Indian Devs, SaaS, Data Providers & Websites)
* Indie devs and data startups building MCP servers or niche Indian APIs have no simple INR "App Store" to charge ₹0.25–₹3.00 per call and receive automated payouts to an Indian bank account.
* Indian websites and portals currently block bots (Cloudflare/CAPTCHAs) and earn ₹0 from AI traffic because there is no lightweight way to charge agents in INR.
* **Our promise:** Register an endpoint or drop in a 1-line middleware, set a ₹ price per call, and earn **85%** of every successful call directly in INR.

---

## 3. Competitive Landscape & Our Wedge

| Player | What They Do | Why We're Different |
| :--- | :--- | :--- |
| **Razorpay ACE / Cashfree AgentPay / Pine Labs P3P** | B2C shopping & BBPS utility bill payments for consumers | Focused on retail D2C checkouts, not B2D developer APIs, data, or MCP tools |
| **Vaaya (`vaaya.ai`)** | UPI-funded MCP gateway for models & curated tools | Single-provider curated gateway, not an open two-sided marketplace with external vendor payouts |
| **Smithery / MCP.so** | Free open-source MCP directories | Discovery only; users must bring their own API keys and pay vendors separately |
| **Cloudflare Pay-Per-Crawl / TollBit** | Global publisher bot-monetization | Focused on global media crawling; lacks INR/UPI rails, Indian compliance, and action-oriented MCP tools |

**Our Wedge:** An **open, two-sided, INR-native marketplace** combining:
1. **Dynamic MCP Discovery + Execution** (`1 connection` for all tools)
2. **UPI/INR Wallet + Indian Bank Payouts** (zero USD/crypto friction)
3. **Seeded Day-1 Utility Catalog** (solves cold-start immediately)

---

## 4. Core Technical Architecture

### A. Master MCP Gateway (Dynamic Tool Discovery)
Dumping 100+ tool JSON schemas into an LLM context window wastes tokens and degrades reasoning. Our Master MCP (`mcp.agentstore.in`) exposes only **3 meta-tools**:
1. `search_tools(query, max_price_inr)` — searches the registry and returns matching tool IDs, descriptions, input schemas, and exact ₹ price per call.
2. `call_tool(tool_id, payload)` — checks balance/rate-limits, executes the proxied call, settles payment, and returns the output.
3. `get_balance()` — returns remaining ₹ balance and recent spend.

### B. Metering Proxy (The Middle Ground)
1. Agent calls `call_tool` (via MCP or REST API `POST /v1/run/{tool_id}`).
2. Gateway verifies API key, checks atomic ₹ balance (prevents negative balances), and enforces per-minute rate limits (stops runaway agent loops).
3. Gateway forwards the request to the provider's upstream URL with a signed verification header (`X-AgentStore-Signature` HMAC/JWT) so the provider knows it is paid traffic.
4. **Fair Billing Rule:** Only deduct ₹ and credit the provider on valid `200 OK` responses (never charge for upstream timeouts or `5xx` failures).

### C. Website "Bot-Tollbooth" Middleware (Phase 2)
A 1-line middleware (Cloudflare Worker / Express / Next.js / Nginx) for Indian sites:
* Unpaid direct bot hit → returns `402 Payment Required` with pointer to `agentstore.in/tools/{site_id}`.
* Signed request from Agent Store Gateway → allowed through and credited in INR.

---

## 5. Phased Rollout Plan

### Phase 1: Seeded MVP (Weeks 1–4 — Zero Marketplace Payout Compliance Friction)
* **Goal:** Prove Indian developers and agents will fund a ₹ wallet via UPI and pay per call.
* **Catalog:** Seed 5–8 high-demand tools hosted/wrapped by us (no external vendor payouts needed yet):
  * Clean Web-to-Markdown & JS-rendered Scraper
  * PDF / Invoice-to-JSON Extractor
  * GSTIN / PAN / IFSC / Pincode Lookup wrappers
  * WhatsApp / Notification utility wrapper
* **Payments:** Standard Razorpay or Cashfree UPI checkout (₹99 / ₹499 / ₹999 credit packs).
* **Deliverables:**
  * Web storefront + developer dashboard (API key, UPI recharge, usage logs)
  * Master MCP Server (Streamable HTTP / SSE) + REST Gateway
  * Atomic INR Ledger + Rate Limiter

### Phase 2: Open Two-Sided Marketplace (Months 2–3)
* **Goal:** Let external Indian devs, SaaS apps, and websites list tools and get paid.
* **Provider Onboarding:** Paste OpenAPI spec or MCP URL → set ₹ price → configure payout account → live after automated health/schema check.
* **Money & Compliance (India):**
  * Use **Razorpay Route** or **Cashfree Easy Split** (RBI-compliant Payment Aggregator split settlements—never pool and manually transfer vendor funds from a regular current account).
  * Automated ledger tracking for **15% platform commission**, **18% GST on commission**, **1% GST TCS**, and **Section 194-O TDS** where applicable.
* **Bot-Tollbooth:** Release drop-in middleware for Indian websites.

---

## 6. Open Questions & Risks to Evaluate
1. **Tech Stack:** TypeScript (Next.js + Hono/Node MCP SDK + Postgres/Prisma) vs. Python (FastAPI + React/Next.js).
2. **Unit Economics on Micro-transactions:** Razorpay/Cashfree charges ~2% MDR on UPI/cards (or 0% on some UPI tiers depending on merchant agreement)—how do we ensure ₹0.25–₹1.00 calls remain profitable? (Prepaid wallet top-ups solve per-call MDR, since MDR is only paid once on the ₹199/₹499 recharge!).
3. **Provider Abuse / Quality:** How to prevent providers from returning empty/garbage `200 OK` responses just to collect ₹?
4. **Prompt Injection & Security:** Preventing malicious tool descriptions from hijacking the calling agent's context.
