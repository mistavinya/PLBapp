# PLB Savings Engine — Handover Document (fill in as you build)

Structure mirrors the SalesEdgeAI handover document your manager has already seen
(`Sharfuddin-SalesEdgeAI-Handover-Final.pptx`), adapted for this app. Fill in each section as
you actually build that part — don't leave it all for Friday afternoon. Once complete, this can
be converted into a slide deck in the same style if your manager expects that format.

## 1. Project Overview
- Purpose: one sentence on what it does and who uses it.
- Tech stack one-liner (table from `REQUIREMENTS.md` §4, condensed).
- Status: what's done, what's deferred to Phase 1.5/2 (link to `REQUIREMENTS.md` §1).

## 2. Tech Stack & Dependencies
- Frontend libraries actually used (vs. what was planned — note any deviations and why).
- Backend libraries actually used.
- AWS services actually wired up vs. planned.

## 3. Architecture & Code Structure
- Repo layout, as actually built.
- Request flow: upload → parse → price → recommend → report → export.
- Diagram (even a simple one) showing frontend → ALB → backend → RDS/S3/Bedrock/Pricing API.

## 4. Architecture Diagram
- [insert diagram]

## 5. API Endpoints
- Table: method, path, purpose, auth requirement — same format as the SalesEdgeAI deck.

## 6. Authentication & Security
- What auth mechanism ended up being used (Zoho OIDC reuse, or the Friday fallback).
- Known gaps, stated plainly (the SalesEdgeAI handover is a good model for this — it lists
  gaps explicitly rather than hiding them, e.g. "single shared API key, no ownership checks").
- Data residency note: confirm whether billing data going to Bedrock was signed off, and by whom.

## 7. Database Design
- Point to `schema.sql`. Note: new database on the existing RDS instance, confirm instance
  details (size, single-AZ vs multi-AZ) once known.
- Any deviations from the schema as originally designed, and why.

## 8. AWS Integration
- Table: service, purpose, resource name/ID, same format as the SalesEdgeAI deck
  ("S3 — salesedgeai-recordings — call recordings via presigned PUT").

## 9. Key Business Logic
- The RI/SP allocation rules (workload %, 1yr/3yr split, T/M/C pooling vs R/G separate) —
  restate as implemented, with any adjustments made during build.
- What Bedrock is and isn't responsible for (narrative only, never arithmetic — restate this
  explicitly so it's not re-litigated later).

## 10. Application Screenshots
- [insert screenshots once UI exists]

## 11. Deployment & CI/CD
- How v1 was actually deployed (manual steps, if Terraform wasn't ready by Friday).
- What's needed to get to the same IaC/CI maturity as Lens, as a follow-up task.

## 12. Known Issues & Technical Debt
- Be as explicit as the SalesEdgeAI deck was. Examples to consider:
  - No automated tests yet (or: what coverage exists).
  - No approval workflow yet — recommendations can be edited with no sign-off gate.
  - No per-client access control yet, if Zoho OIDC/row-filtering wasn't wired by Friday.
  - Bedrock cost/rate-limit behavior untested at any real volume.

**Found and fixed while building the Textract/Pricing pipeline (16 Dec), worth knowing about:**
- **SSO config gotcha**: `aws configure sso` wrote the session name with a literal space and
  quotes (`[sso-session 'PLB app']`). AWS CLI tolerates this; the Node AWS SDK's config parser
  doesn't and throws `Cannot read properties of undefined (reading 'sso_region')`. Fixed by
  renaming the session to `plb-app` (no space/quotes) in `~/.aws/config` and re-running
  `aws sso login`. If a teammate sets up their own profile and hits this, check for spaces in
  the session name first.
- **AWS SDK v3 Pricing client gotcha**: `GetProductsCommand` returns `PriceList` entries as a
  `LazyJsonString` wrapper, not a plain JS string — `typeof entry === "string"` is always false.
  Use `JSON.parse(entry.toString())` regardless of what `typeof` reports. Cost about an hour to
  track down; documented inline in `pricingService.js` so it doesn't happen again.
- **Pricing API uses Reserved Instance pricing, not Compute Savings Plans**, specifically
  "No Upfront, standard" (falling back to "convertible" if standard isn't offered). The Price
  List Query API doesn't expose arbitrary Savings Plan rates the way it does RI rates. This is
  a reasonable real proxy but isn't literally a Savings Plan quote — revisit if exact SP pricing
  becomes a hard requirement.
- **Some Windows instances return no 1yr/3yr rate** (3 of 24 in the validated test run) —
  likely a `preInstalledSw`/offering-class combination the current filter doesn't match for
  those specific instance types. Worth a closer look before relying on Windows RI figures.
- **Textract parsing has a small, known gap** (~0.4% of total bill value on long-tail
  near-zero line items, from Textract merging adjacent table rows on some pages). The compute
  totals that drive the RI/SP engine were verified exact; this only affects minor non-compute
  line items.
- **End-to-end validated for real** on 16 Dec against the actual sample bill: upload → S3 →
  Textract (14 pages, ~35s) → parsed 24 compute line items (totals matched exactly: EC2 Linux
  $5,994.75, Windows $678.27, Windows+SQL $91.82) → live Pricing API calls → 27.8% blended
  compute savings recommendation, correctly split by family (T/M/C pooled/3yr, R separate/1yr,
  G left on-demand pending usage review).
- **Found and fixed a real correctness bug** (16 Dec, caught by comparing the app's numbers
  against the bill): the "current cost" baseline was being recomputed from a freshly-fetched
  Pricing API on-demand rate instead of the bill's own rate. AWS's live on-demand price can
  differ from whatever was in effect during the bill's period — 3 of 24 instances in the
  sample bill had a live rate 22–51% different from the billed rate, which silently drifted
  the compute total by $216 (from the correct $6,764.84 down to $6,548.63). Fixed in
  `recommendationEngine.js`: the baseline now always comes from `bill_line_items.onDemandCost`
  (what was actually charged), and the Pricing API is only used for the forward-looking 1yr/3yr
  commitment quotes. The rate drift, when it happens, is now surfaced as a remark on the
  affected row instead of silently changing the number.

- **The RI/SP savings formula was wrong twice before landing on the confirmed model** (16 Dec).
  Two earlier versions blended an instance's usage hours across on-demand/1yr/3yr rates within
  a single instance — that was never right. The confirmed model, given directly by the business
  owner:
  1. Each instance gets ONE recommended plan by family (T/M/C → 3yr, R → 1yr, G → on-demand) —
     not a blend of hours within the instance.
  2. For an instance recommended at 1yr: `net saving = oneYrPct% × (100% of its usage hours at
     the live 1yr Reserved rate)`. Same for 3yr. The rest of the wholesale RI/SP discount is
     margin, not passed to the customer. On-demand instances: 0 saving, full price stands.
  3. `workloadPct` (default 80%) is a **portfolio-level cap**, not a per-instance input: total
     on-demand-dollar value of every instance recommended into 1yr/3yr, divided by total compute
     on-demand value, must not exceed it. Exceeding it only sets `requiresAdminApproval = true`
     — nothing is auto-corrected. On the validated sample bill, actual coverage came out to
     **80.9%**, just over the cap, and the flag fires correctly.
  Worked example (r5a.large, 744 hrs, $101.18 on-demand, $63.98 at 100% 1yr commitment,
  oneYrPct=50%): net saving = 0.5 × $63.98 = **$31.99**, customer pays $101.18 − $31.99 = $69.19.

## 13. Local Development Setup
- Point to `GETTING_STARTED.md`, update with anything that changed from the plan.

## 14. Next Steps & Action Items
- Immediate: whatever got cut from v1 scope under time pressure.
- Short-term: Phase 1.5 items from `REQUIREMENTS.md` §1.
- Long-term: Phase 2 (chatbot, full approval module).
