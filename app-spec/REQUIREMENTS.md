# PLB Savings Engine — Requirements & Build Plan

## 0. Infra model (confirmed by manager, 16 Dec)
PLB Savings Engine is a **separate, standalone application** — it does not share code,
tables, or business logic with SalesEdge. What it reuses is **infrastructure**:
- Same AWS account, VPC, and **the same RDS Postgres instance** as SalesEdgeLens — PLB gets
  its own **new database** on that instance (`plb_savings_engine`), not new tables bolted
  onto Lens's schema, and not a new RDS resource.
- Same tech stack as SalesEdgeLens (React + Node/Express), per the manager's direction.
- Likely the same ECS cluster and ALB too (new service + new routing rule), and probably the
  same Zoho One OIDC tenant for login — **both of those need confirming with whoever manages
  that infra**, they weren't explicitly stated, only the DB reuse was.

This removes most of the infra-provisioning risk from the plan below (no new RDS, no new VPC).
What's left to actually build is the application itself.

## 0.1 Timeline reality check
Today: Wed 16 Dec 2026. Target: Friday 18 Dec 2026 — **2 working days**.
A full production app (multi-tenant RBAC, Bedrock, approval workflow, PDF export, AWS Pricing
integration, CI/CD) is not buildable at production quality in 2 days, even with shared infra.
"v1 by Friday" is defined below as a **scoped, demo-able slice**. Everything not in v1 is
listed under Phase 1.5 / Phase 2 so nothing gets silently dropped.

---

## 1. V1 Scope (ship by Friday)

**In scope**
1. Single salesperson login (basic email/password via Cognito — no multi-role yet).
2. Upload one AWS bill (CSV/CUR preferred, PDF fallback using the parser already built).
3. Parse bill into structured line items (service, region, instance type, usage, cost).
4. Call AWS Pricing API to get On-Demand / 1-yr RI-SP / 3-yr RI-SP rates per instance.
5. Apply the PLB allocation rules:
   - Workload % eligible for RI/SP (default 80%, editable, >80% flagged for approval — flag only, approval workflow itself is Phase 2).
   - 1-yr / 3-yr split (default 50/50, editable).
   - T/M/C family pooling vs. R/G family separate commitment logic.
6. Compute savings table (OD vs 1yr vs 3yr vs recommended plan vs projected savings).
7. Non-compute recommendations via **AWS Bedrock**: feed it the parsed non-compute line items
   (EBS, S3, VPC, CloudWatch, GuardDuty, etc.) and get back prioritised savings suggestions.
8. Render the customer-facing report (reuse/extend the HTML template already built) with:
   Consolidated Summary, Pricing Table, Cost & Savings Summary, Region-wise breakdown.
9. Export report to PDF.
10. Store original system-recommended values and sales-modified values separately (audit requirement from the source doc) — just the data model, not a full approval UI yet.

**Explicitly out of v1 (Phase 1.5 — next ~1-2 weeks)**
- Admin / superadmin roles and the approval workflow.
- "Which salesperson owns which client" access control (open question from the original requirements doc — needs a decision before building this properly).
- Anomaly detection tab (AWS Cost Anomaly Detection integration).
- Trusted Advisor / Compute Optimizer integration (v1 uses Bedrock + rule-based heuristics for non-compute instead).
- Reset-to-recommendation UI polish, draft/save versioning UI.

**Phase 2 (per original meeting notes)**
- AI chatbot for sales personnel to safely modify discount parameters (Bedrock-backed, with guardrails).
- Full approval & administration module with audit trail UI.

---

## 2. Functional Requirements

| ID | Requirement | Priority |
|----|---|---|
| FR-1 | Salesperson can log in and upload a customer billing file | P0 (v1) |
| FR-2 | System parses billing file into line items with service/region/resource granularity | P0 (v1) |
| FR-3 | System fetches current AWS pricing (OD/1yr/3yr) per resource via Pricing API | P0 (v1) |
| FR-4 | System computes RI/SP recommendation per resource, respecting workload %, 1/3-yr split, and family grouping rules | P0 (v1) |
| FR-5 | Salesperson can edit workload %, 1-yr %, 3-yr % and system retains original + modified values | P0 (v1) |
| FR-6 | System generates non-compute recommendations using Bedrock, grounded in parsed bill data (no hallucinated $ figures — all $ amounts computed in code, Bedrock only drafts the recommendation text/prioritisation) | P0 (v1) |
| FR-7 | System renders a customer-facing report (bill, savings, resource breakdown, region view) | P0 (v1) |
| FR-8 | Report exportable as PDF | P0 (v1) |
| FR-9 | Salesperson can reset modified values back to system defaults | P1 |
| FR-10 | Admin/superadmin review + approval workflow with full audit trail | P1 (Phase 1.5) |
| FR-11 | Access control: salesperson sees only their own clients | P1 (Phase 1.5 — needs ownership-mapping decision) |
| FR-12 | Anomaly detection tab | P2 |
| FR-13 | AI chatbot for guided discount modification | P2 |

## 3. Non-Functional Requirements
- **Correctness over speed**: every $ figure in the report must trace to a computed value, not an LLM guess. Bedrock is used only for *non-compute recommendation narrative/prioritisation*, never for arithmetic.
- **Auditability**: every edit to a recommendation value is logged with who/when/old→new.
- **Data residency**: confirm with your manager whether customer billing data can go to Bedrock (it will, by design, in v1) — this needs a sign-off, not an assumption.
- **Multi-tenancy**: not required for v1 (single salesperson), required before real rollout.

---

## 4. Tech Stack — same as SalesEdgeLens, confirmed

| Layer | Choice | Why |
|---|---|---|
| Frontend | React 18 (JavaScript, not TS — matches Lens) + Vite + React Router 7, plain CSS | Mirrors Lens exactly; Recharts for the savings/pricing charts, lucide-react for icons |
| Backend | Node.js 20 (ES modules) + Express 4, pg driver (+ Sequelize if the team prefers an ORM, Lens uses both) | Mirrors Lens exactly; reuses the bill-parsing logic (ported from the Python prototype built earlier this session) |
| Validation | zod | Matches Lens |
| Auth | **Zoho One OIDC via the ALB**, same pattern as Lens — *confirm this is actually reused, only the DB reuse was explicitly stated* | If reused: no new auth system to build, and Lens's Team-Leader-only-sees-own-team row filtering maps directly onto "which salesperson sees which client." If not reused: budget time to build a simpler auth fallback for v1 |
| Database | PostgreSQL — **new database (`plb_savings_engine`) on the existing RDS instance**, not a new RDS resource | Per manager's direction. Own schema, own credentials, no shared tables with Lens. See `schema.sql` header for the exact `CREATE DATABASE`/`CREATE USER` steps |
| File storage | Amazon S3 (signed URLs) | Same pattern as Lens — uploaded bills + generated PDF reports. Confirm: new bucket, or new prefix in an existing bucket? |
| Secrets | AWS Secrets Manager | New secret for the `plb_app` DB user's password — same pattern as Lens, never in code |
| AI | **Amazon Bedrock** (Claude via Bedrock runtime) | New — neither SalesEdge system uses Bedrock yet. No existing IAM policy/SDK pattern to copy; needs model access requested and an IAM role created from scratch. Budget explicit time for this on Day 1 |
| Pricing data | AWS Price List API (Pricing API) | New — OD/1yr/3yr rates per instance |
| Hosting | AWS ECS Fargate — *confirm whether this is a new service in the existing cluster, or a new cluster* | Same compute model as Lens either way |
| PDF export | Node-side headless Chromium (e.g., Playwright) or server-side templating, same approach validated with Python/Chromium earlier this session, ported to Node | Reuse the already-proven template |
| Infra as code | Terraform (AWS provider 5.x) | Same as Lens — **for v1 by Friday, deploy manually first and backfill Terraform after**, since writing new Terraform modules from scratch eats a full day |
| Logging | CloudWatch Logs | Same as Lens |

**Friday-specific risk**: first-time Bedrock setup is the main unknown — it's genuinely new to
your AWS account, everything else here is extending a pattern that already works. Confirm the
ECS/ALB/Zoho reuse questions above on Day 1 morning so there's no surprise mid-build.

---

## 5. AWS Services Checklist

**Core to this app**
- AWS Pricing API (Price List) — RI/SP rate lookups — **new**
- Amazon Bedrock — non-compute recommendation generation — **new**
- Amazon RDS (PostgreSQL) — **existing instance, new database** (`plb_savings_engine`)
- Amazon S3 — file storage (uploads + generated reports) — existing bucket pattern, new prefix/bucket TBC
- AWS ECS Fargate — hosting — existing cluster pattern, new service(s)
- AWS Secrets Manager — new secret for the new DB user's credentials
- Zoho One OIDC (via ALB) — auth, if reused from Lens (confirm)
- Amazon CloudWatch — logs/monitoring — existing log group pattern, new group for PLB
- AWS IAM — new least-privilege role for Bedrock + Pricing API access specifically (don't widen an existing role, give PLB its own)

**Add later (Phase 1.5 / 2)**
- AWS Cost Explorer API — richer historical trend data, MoM comparisons
- AWS Compute Optimizer — right-sizing signals
- AWS Trusted Advisor API (needs Business/Enterprise support plan) — idle resource detection, replaces manual anomaly derivation
- AWS Cost Anomaly Detection — anomalies tab, properly automated
- Amazon SES — emailing generated reports to clients
- AWS Organizations / Billing Conductor — if you need multi-account consolidated billing later

---

## 6. Two-Day Plan

See `GETTING_STARTED.md` for the literal step-by-step runbook. Summary:

**Day 1 (Wed–Thu)**
- Morning: get access (AWS console/CLI, RDS connection, repo, Bedrock model access request submitted immediately — it can take time to be approved). Confirm the three open infra questions (ECS cluster reuse, ALB/Zoho reuse, S3 bucket).
- Create the `plb_savings_engine` database on the existing RDS instance, apply `schema.sql`.
- Scaffold the repo (frontend + backend, mirroring Lens's structure).
- Port the bill parser (already built earlier this session) into the Node backend as an ingestion endpoint.
- Wire AWS Pricing API calls + the RI/SP allocation logic (workload %, 1/3-yr split, family grouping).
- Unit-test the savings math against the sample bill already validated earlier this session — numbers must match what's already verified ($13,251.66 pre-tax, $2,336.70 compute RI/SP savings, etc.).

**Day 2 (Thu–Fri)**
- Wire the Bedrock call for non-compute recommendations, using the already-computed line items as grounded context.
- Build the report rendering (reuse the HTML template, parameterize it) in React.
- Wire PDF export.
- Deploy frontend + backend, smoke-test end to end with the real sample bill.
- Start filling in `HANDOVER.md` as you go, not at the end — it's much harder to reconstruct decisions from memory on Friday afternoon.
- Buffer in the afternoon for whatever breaks — there will be something.

**Cut first if time runs out**: Bedrock narrative polish (fall back to the rule-based recommendations already computed earlier this session) before cutting the core RI/SP table, which is the actual deliverable per the original requirements doc.
