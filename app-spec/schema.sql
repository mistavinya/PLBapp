-- PLB Savings Engine — v1 Database Schema (PostgreSQL)
-- Designed to satisfy the auditability requirement from the source requirements doc:
-- "The system must retain the original recommended values and the modified values
--  for audit and approval purposes."
--
-- DEPLOYMENT NOTE: PLB Savings Engine is a separate application reusing the EXISTING
-- RDS Postgres instance (same one used by SalesEdgeLens), not a new RDS resource.
-- It gets its own DATABASE on that instance, with its own credentials — it does not
-- share tables or a schema with Lens. Run this as a superuser/admin connection first:
--
--   CREATE DATABASE plb_savings_engine;
--   CREATE USER plb_app WITH PASSWORD '<generate — store in Secrets Manager, not here>';
--   GRANT ALL PRIVILEGES ON DATABASE plb_savings_engine TO plb_app;
--
-- Then connect to plb_savings_engine specifically (\c plb_savings_engine in psql, or set
-- the connection string's database name) and run everything below.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ======================================================================
-- USERS & ACCESS
-- ======================================================================

CREATE TABLE users (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    oidc_subject    VARCHAR(255) UNIQUE NOT NULL,   -- 'sub' claim from the Zoho One OIDC
                                                     -- token the ALB attaches to each request
                                                     -- (same pattern as SalesEdgeLens)
    name            VARCHAR(255) NOT NULL,
    email           VARCHAR(255) UNIQUE NOT NULL,
    role            VARCHAR(20) NOT NULL DEFAULT 'sales'
                    CHECK (role IN ('sales', 'admin', 'superadmin')),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ======================================================================
-- CLIENTS
-- ======================================================================

CREATE TABLE clients (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name                VARCHAR(255) NOT NULL,          -- e.g. "Stemz Global FZCO"
    aws_account_id      VARCHAR(20),
    primary_region      VARCHAR(50),
    assigned_sales_rep  UUID REFERENCES users(id),       -- ownership mapping (confirm rule with the team)
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_clients_sales_rep ON clients(assigned_sales_rep);

-- ======================================================================
-- BILLING REPORTS (uploaded source files)
-- ======================================================================

CREATE TABLE billing_reports (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    client_id           UUID NOT NULL REFERENCES clients(id),
    uploaded_by         UUID NOT NULL REFERENCES users(id),
    billing_month       DATE NOT NULL,                  -- stored as the 1st of the month, e.g. 2026-10-01
    source_file_key     TEXT NOT NULL,                  -- S3 object key (or local filename in dev mode)
    source_file_type     VARCHAR(10) NOT NULL CHECK (source_file_type IN ('csv','cur','pdf')),
    currency             VARCHAR(3) NOT NULL DEFAULT 'USD',
    total_pretax         NUMERIC(14,2),                  -- discount-eligible base; read off the bill's own summary page
    total_incl_tax        NUMERIC(14,2),                 -- what the customer actually pays; shown separately from total_pretax
    compute_growth_trend_pct NUMERIC(6,2),                -- MoM % change for the bill's highest-spend service, read off
                                                           -- the same summary page — only trusted when that service is EC2;
                                                           -- drives the growth-trajectory term rule in the recommendation engine
    tax_by_service          JSONB,                        -- [{service, postTax, preTax, tax}] from the bill's "Taxes by service" table; NULL if not found
    billing_entity_region   VARCHAR(50),                  -- invoicing entity's region (e.g. "EMEA" from "Amazon Web
                                                           -- Services EMEA SARL"), not the AWS resource region
    status               VARCHAR(20) NOT NULL DEFAULT 'uploaded'
                        CHECK (status IN ('uploaded','parsing','parsed','failed')),
    parse_error          TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_billing_reports_client ON billing_reports(client_id);

-- ======================================================================
-- PARSED LINE ITEMS (resource-level granularity from the bill)
-- ======================================================================

CREATE TABLE bill_line_items (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    billing_report_id   UUID NOT NULL REFERENCES billing_reports(id) ON DELETE CASCADE,
    service_name        VARCHAR(100) NOT NULL,          -- e.g. "Elastic Compute Cloud"
    category            VARCHAR(30) NOT NULL
                        CHECK (category IN ('compute','storage','network','management','security','other')),
    region               VARCHAR(50),
    resource_type        VARCHAR(30),                   -- 'ec2-linux','ec2-windows','rds-sql', etc.
    instance_type        VARCHAR(30),                   -- e.g. 't3a.medium'
    instance_family       VARCHAR(5),                    -- 'T','M','C','R','G'
    usage_description      TEXT,
    usage_quantity          NUMERIC(16,4),
    usage_unit              VARCHAR(30),
    on_demand_rate            NUMERIC(14,6),
    on_demand_cost             NUMERIC(14,2) NOT NULL,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_line_items_report ON bill_line_items(billing_report_id);
CREATE INDEX idx_line_items_category ON bill_line_items(billing_report_id, category);

-- ======================================================================
-- PRICING CACHE (AWS Pricing API results, avoid refetching every time)
-- ======================================================================

CREATE TABLE pricing_cache (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    instance_type   VARCHAR(30) NOT NULL,
    region          VARCHAR(50) NOT NULL,
    os              VARCHAR(20) NOT NULL,                -- 'Linux','Windows','Windows+SQL'
    term            VARCHAR(10) NOT NULL CHECK (term IN ('on_demand','1yr','3yr')),
    payment_option  VARCHAR(20),                          -- 'no_upfront','partial_upfront','all_upfront'
    hourly_rate     NUMERIC(14,6) NOT NULL,
    fetched_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (instance_type, region, os, term, payment_option)
);

-- ======================================================================
-- RECOMMENDATIONS (one per billing report; holds the configurable PLB variables)
-- ======================================================================

CREATE TABLE recommendations (
    id                      UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    billing_report_id       UUID NOT NULL REFERENCES billing_reports(id) ON DELETE CASCADE,
    status                  VARCHAR(20) NOT NULL DEFAULT 'draft'
                            CHECK (status IN ('draft','pending_approval','approved','rejected')),

    -- system-generated defaults (never overwritten)
    default_workload_pct     NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    default_1yr_split_pct    NUMERIC(5,2) NOT NULL DEFAULT 50.00,
    default_3yr_split_pct    NUMERIC(5,2) NOT NULL DEFAULT 50.00,

    -- current working values (editable by sales)
    workload_pct              NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    one_yr_split_pct           NUMERIC(5,2) NOT NULL DEFAULT 50.00,
    three_yr_split_pct          NUMERIC(5,2) NOT NULL DEFAULT 50.00,

    -- amber band applied at computation time (copied from app_settings so each recommendation
    -- records what was actually used, even if the global setting changes later)
    amber_band_pct              NUMERIC(5,2) NOT NULL DEFAULT 10.00,
    committed_pct                NUMERIC(5,2),                    -- actual $-weighted coverage achieved
    coverage_status                VARCHAR(10) CHECK (coverage_status IN ('green','amber','red')),

    requires_admin_approval      BOOLEAN NOT NULL DEFAULT FALSE,  -- true when coverage_status <> 'green'

    created_by                UUID NOT NULL REFERENCES users(id),
    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_recommendations_report ON recommendations(billing_report_id);

-- ======================================================================
-- RECOMMENDATION ITEMS (per-resource RI/SP recommendation)
-- ======================================================================

CREATE TABLE recommendation_items (
    id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    recommendation_id      UUID NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    bill_line_item_id       UUID NOT NULL REFERENCES bill_line_items(id),

    on_demand_cost            NUMERIC(14,2) NOT NULL,
    one_yr_cost                NUMERIC(14,2),
    three_yr_cost                NUMERIC(14,2),

    current_commitment          VARCHAR(10) DEFAULT 'none'
                                CHECK (current_commitment IN ('none','1yr','3yr')),
    recommended_plan              VARCHAR(10) NOT NULL
                                CHECK (recommended_plan IN ('on_demand','1yr','3yr')),
    family_group_strategy           VARCHAR(20)
                                CHECK (family_group_strategy IN
                                  -- usage_sp/usage_ri/rds_ri/low_usage_od are the current (18 Dec) usage-hours-driven
                                  -- rule; tmc_pooled/r_separate/r_sp_safety/g_evaluate are kept for older stored rows
                                  -- from the superseded family-based rule (17 Dec), not produced by new code.
                                  ('usage_sp','usage_ri','rds_ri','low_usage_od','tmc_pooled','r_separate','r_sp_safety','g_evaluate')),

    projected_savings                NUMERIC(14,2) NOT NULL,
    remarks                            TEXT,

    created_at                          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_rec_items_recommendation ON recommendation_items(recommendation_id);

-- ======================================================================
-- AUDIT LOG — "track changes made by sales personnel" (explicit requirement)
-- ======================================================================

CREATE TABLE recommendation_audit_log (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    recommendation_id    UUID NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    field_changed          VARCHAR(50) NOT NULL,      -- e.g. 'workload_pct', 'recommended_plan'
    old_value               TEXT,
    new_value                TEXT,
    changed_by                UUID NOT NULL REFERENCES users(id),
    changed_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_audit_log_recommendation ON recommendation_audit_log(recommendation_id);

-- ======================================================================
-- NON-COMPUTE RECOMMENDATIONS (Bedrock-generated, grounded in computed $ values)
-- ======================================================================

CREATE TABLE non_compute_recommendations (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    billing_report_id    UUID NOT NULL REFERENCES billing_reports(id) ON DELETE CASCADE,
    category               VARCHAR(30) NOT NULL,        -- 'storage','network','management','security'
    title                    VARCHAR(150) NOT NULL,      -- e.g. "EBS Snapshot Cleanup"
    current_cost               NUMERIC(14,2) NOT NULL,   -- computed in code, not by the model
    savings_low                 NUMERIC(14,2) NOT NULL,
    savings_high                 NUMERIC(14,2) NOT NULL,
    discount_pct_low               NUMERIC(5,2),
    discount_pct_high               NUMERIC(5,2),
    priority                          VARCHAR(2) CHECK (priority IN ('P1','P2','P3')),
    effort                             VARCHAR(10) CHECK (effort IN ('Low','Medium','High')),
    bedrock_model_id                    VARCHAR(100),      -- model used, for audit/reproducibility
    bedrock_prompt                       TEXT,              -- what was sent
    bedrock_response_raw                   TEXT,            -- what came back, stored verbatim
    created_at                                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_non_compute_report ON non_compute_recommendations(billing_report_id);

-- ======================================================================
-- APPROVALS (Phase 1.5 / Phase 2 — table created now so v1 data model doesn't need a breaking migration later)
-- ======================================================================

CREATE TABLE approvals (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    recommendation_id    UUID NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    reviewer_id            UUID NOT NULL REFERENCES users(id),
    decision                 VARCHAR(20) NOT NULL DEFAULT 'pending'
                            CHECK (decision IN ('pending','approved','rejected')),
    comments                   TEXT,
    decided_at                   TIMESTAMPTZ
);

-- ======================================================================
-- GENERATED CUSTOMER REPORTS
-- ======================================================================

CREATE TABLE customer_reports (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    billing_report_id    UUID NOT NULL REFERENCES billing_reports(id),
    recommendation_id      UUID NOT NULL REFERENCES recommendations(id),
    generated_by             UUID NOT NULL REFERENCES users(id),
    pdf_url                    TEXT,                       -- S3 key
    status                       VARCHAR(20) NOT NULL DEFAULT 'draft'
                                CHECK (status IN ('draft','final','shared')),
    shared_at                     TIMESTAMPTZ,
    created_at                      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ======================================================================
-- ANOMALIES (Phase 2 — AWS Cost Anomaly Detection results)
-- ======================================================================

-- ======================================================================
-- APP SETTINGS (workspace-wide defaults — singleton row, set via the Settings page)
-- ======================================================================

CREATE TABLE app_settings (
    id                  SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- singleton row
    workload_cap_pct      NUMERIC(5,2) NOT NULL DEFAULT 80.00,  -- RI/SP coverage threshold (green up to this)
    amber_band_pct          NUMERIC(5,2) NOT NULL DEFAULT 10.00,  -- points above the cap that are still amber (vs red)
    updated_by                UUID REFERENCES users(id),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO app_settings (id) VALUES (1);

CREATE TABLE anomalies (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    billing_report_id    UUID NOT NULL REFERENCES billing_reports(id) ON DELETE CASCADE,
    anomaly_type           VARCHAR(50) NOT NULL,          -- 'mom_spike','idle_resource','unusual_usage'
    description               TEXT NOT NULL,
    severity                    VARCHAR(10) CHECK (severity IN ('low','medium','high')),
    detected_value                 NUMERIC(14,2),
    created_at                       TIMESTAMPTZ NOT NULL DEFAULT now()
);
