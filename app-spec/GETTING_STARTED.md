# Getting Started — PLB Savings Engine

This is the literal "what do I do first" runbook. Follow it in order. Don't skip the access
checklist to start coding sooner — the Bedrock access request in particular can sit in a
pending state for a while, so it needs to go in first thing Day 1, not when you get to it.

---

## Step 0 — Get access (do this first, today, before writing any code)

Ask whoever manages the SalesEdgeLens AWS account/infra (your manager or the DevOps person
who set up Lens) for:

1. **AWS Console or CLI access** to the same account Lens runs in, scoped at minimum to:
   RDS (read connection info), Secrets Manager (create a secret), ECS (view/create a service),
   S3 (create a bucket or prefix), Bedrock (request model access), IAM (create a role).
2. **The existing RDS instance's connection details** — host/endpoint, port, and either an
   admin credential to create the new database yourself, or ask them to run the `CREATE
   DATABASE` / `CREATE USER` statements at the top of `schema.sql` for you.
3. **Confirm the three open infra questions** from `REQUIREMENTS.md` §4 before you build around
   an assumption:
   - Does PLB get a new ECS service in the *existing* cluster, or its own cluster?
   - Is Zoho One OIDC via the ALB being reused for PLB login, or does v1 need a simpler auth
     (e.g. a single shared password) for the Friday demo?
   - New S3 bucket, or a new prefix inside an existing bucket?
4. **Request Amazon Bedrock model access** yourself, right now, in the AWS console
   (Bedrock → Model access → request access to an Anthropic Claude model). This is the one
   item on this list that's genuinely new to the account and the most likely thing to cause
   a Friday delay if left until Day 2.
5. **Repo access** — ask whether this goes in a new repo or as a new app inside the existing
   monorepo (Lens keeps code in `apps/lens-web`; PLB would likely be `apps/plb-web` and
   `apps/plb-api`, or similar, if the same monorepo convention applies).

---

## Step 1 — Database setup

Once you have an admin connection to the existing RDS instance:

```sql
CREATE DATABASE plb_savings_engine;
CREATE USER plb_app WITH PASSWORD '<generate a strong password>';
GRANT ALL PRIVILEGES ON DATABASE plb_savings_engine TO plb_app;
```

Store that password in a new AWS Secrets Manager secret (e.g. `plb-savings-engine/db-credentials`),
not in a `.env` file that gets committed. Then connect specifically to `plb_savings_engine`
(not the default database) and run everything in `schema.sql`:

```bash
psql "host=<rds-endpoint> port=5432 dbname=plb_savings_engine user=plb_app password=<pw>" -f schema.sql
```

---

## Step 2 — Repo scaffolding

Mirror the Lens layout so the structure feels familiar to anyone else who touches this later.

```
plb-savings-engine/
├── apps/
│   ├── web/              # React frontend (Vite)
│   └── api/               # Node/Express backend
├── schema.sql
└── README.md
```

**Backend (`apps/api`)**
```bash
npm init -y
npm install express pg zod helmet cors express-rate-limit morgan dotenv jose
npm install @aws-sdk/client-s3 @aws-sdk/client-secrets-manager @aws-sdk/client-pricing @aws-sdk/client-bedrock-runtime
npm install --save-dev nodemon
```
Folder structure inside `apps/api/src/`: `routes/`, `controllers/`, `services/`, `models/` —
same layered pattern Lens uses (Controller → Service → Repository/DB).

**Frontend (`apps/web`)**
```bash
npm create vite@latest . -- --template react
npm install react-router-dom recharts lucide-react
```

---

## Step 3 — Environment variables (backend `.env`, never committed)

```
DATABASE_URL=postgres://plb_app:<pw>@<rds-endpoint>:5432/plb_savings_engine
AWS_REGION=<same region as Lens, e.g. ap-south-1>
S3_BUCKET=<confirmed in Step 0>
BEDROCK_MODEL_ID=<e.g. anthropic.claude-3-haiku-... — confirm what's available after access is granted>
```
In production these come from Secrets Manager / ECS task definition environment, exactly like Lens.

---

## Step 4 — Build order (matches `REQUIREMENTS.md` §6, with concrete tasks)

1. **Ingestion endpoint**: `POST /api/billing-reports` — accepts a file upload, stores it in S3,
   parses it into `bill_line_items` rows. Port the parsing logic already validated earlier this
   session (it correctly reproduced every figure in the sample bill — reuse that logic, don't
   rewrite the parsing rules from scratch).
2. **Pricing service**: a function that takes an instance type + region + OS and returns
   OD/1yr/3yr rates, calling the AWS Pricing API and writing through `pricing_cache`.
3. **Recommendation engine**: applies the workload %/1yr-3yr split/family-grouping rules from
   the original requirements doc, writes `recommendations` + `recommendation_items`.
4. **Validation checkpoint — do this before moving on**: run the engine against
   `Bills-report-October.pdf` (or its CSV/CUR equivalent) and confirm it reproduces the numbers
   already verified earlier this session: pre-tax total $13,251.66, EC2 Linux RI/SP savings
   $2,067.80, total compute savings $2,336.70. If these don't match, stop and fix the engine
   before building anything on top of it.
5. **Bedrock integration**: `POST /api/billing-reports/:id/non-compute-recommendations` — sends
   the already-computed non-compute line items (EBS, S3, VPC, CloudWatch, etc.) as context,
   asks Bedrock only for prioritised recommendation text, never for dollar figures. Store the
   raw prompt and response in `non_compute_recommendations` for audit.
6. **Report rendering**: React page that renders Consolidated Summary / Pricing Table / Cost &
   Savings / Region-wise, reusing the structure already validated in the HTML prototype
   (`PLB Savings Engine – Print Version.html` in the parent folder) as the visual reference.
7. **PDF export**: server-side render-to-PDF endpoint.

---

## Step 5 — Deploy

- Build Docker images for `apps/web` (nginx serving the Vite build, same as Lens) and `apps/api`
  (node:20-alpine, same as Lens).
- Push to ECR.
- Create (or extend) the ECS Fargate service(s), per whatever was confirmed in Step 0.
- Add an ALB listener rule routing to the new service (new path or new subdomain — confirm which).
- Smoke-test: `curl <path>/api/health` equivalent, then walk through the full upload → report flow
  with the real sample bill.

If Terraform access/time doesn't materialize by Friday, deploy manually through the console/CLI
and note clearly in `HANDOVER.md` that Terraform needs to be backfilled — don't silently skip it.

---

## Step 6 — Handover

Start filling in `HANDOVER.md` now, alongside building, not after. See that file for the
structure (it mirrors the real SalesEdgeAI handover document your manager has already seen,
so the format will be familiar to him).
