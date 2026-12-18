// Production repository — matches schema.sql on the plb_savings_engine database.
// Active automatically once DATABASE_URL is set. No RDS instance exists in this AWS
// account yet (checked 16 Dec) — review carefully against schema.sql once one does,
// before relying on this for the real demo.

import pg from "pg";

const { Pool } = pg;

let pool;
function getPool() {
  if (!pool) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

async function findOrCreateClientByName(clientName) {
  const db = getPool();
  const existing = await db.query("SELECT id FROM clients WHERE name = $1", [clientName]);
  if (existing.rows.length > 0) return existing.rows[0].id;

  const inserted = await db.query("INSERT INTO clients (name) VALUES ($1) RETURNING id", [clientName]);
  return inserted.rows[0].id;
}

// --- Reports ---

export async function listReportsForUser(userId) {
  const db = getPool();
  const { rows } = await db.query(
    `SELECT br.id, c.name AS "clientName",
            to_char(br.billing_month, 'YYYY-MM') AS "billingMonth",
            br.source_file_key AS "fileStorageKey", br.source_file_type AS "fileType",
            br.status, br.parse_error AS "parseError", br.created_at AS "createdAt",
            br.total_pretax AS "totalPretax", br.total_incl_tax AS "totalInclTax",
            br.compute_growth_trend_pct AS "computeGrowthTrendPct", br.billing_entity_region AS "billingEntityRegion", br.tax_by_service AS "taxByService"
     FROM billing_reports br
     JOIN clients c ON c.id = br.client_id
     WHERE br.uploaded_by = $1
     ORDER BY br.created_at DESC`,
    [userId]
  );
  return rows;
}

export async function createReport({ uploadedBy, clientName, billingMonth, fileStorageKey, fileType }) {
  const db = getPool();
  const clientId = await findOrCreateClientByName(clientName);
  const billingMonthDate = `${billingMonth}-01`; // "YYYY-MM" -> first of month
  const { rows } = await db.query(
    `INSERT INTO billing_reports
       (client_id, uploaded_by, billing_month, source_file_key, source_file_type, status)
     VALUES ($1, $2, $3, $4, $5, 'uploaded')
     RETURNING id, to_char(billing_month, 'YYYY-MM') AS "billingMonth",
               source_file_key AS "fileStorageKey", source_file_type AS "fileType",
               status, created_at AS "createdAt"`,
    [clientId, uploadedBy, billingMonthDate, fileStorageKey, fileType]
  );
  return { ...rows[0], clientName };
}

export async function getReportById(id) {
  const db = getPool();
  const { rows } = await db.query(
    `SELECT br.id, c.name AS "clientName",
            to_char(br.billing_month, 'YYYY-MM') AS "billingMonth",
            br.source_file_key AS "fileStorageKey", br.source_file_type AS "fileType",
            br.status, br.parse_error AS "parseError", br.created_at AS "createdAt",
            br.total_pretax AS "totalPretax", br.total_incl_tax AS "totalInclTax",
            br.compute_growth_trend_pct AS "computeGrowthTrendPct", br.billing_entity_region AS "billingEntityRegion", br.tax_by_service AS "taxByService"
     FROM billing_reports br
     JOIN clients c ON c.id = br.client_id
     WHERE br.id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function updateReportStatus(id, status, parseError = null) {
  const db = getPool();
  await db.query(`UPDATE billing_reports SET status = $2, parse_error = $3 WHERE id = $1`, [id, status, parseError]);
  return getReportById(id);
}

/** Pre-tax/post-tax totals, the compute MoM trend, and the invoicing entity's region — read off
 *  the bill's own summary page at parse time (see billParserService's extract* functions). */
export async function updateReportBillingMeta(id, { totalPretax, totalInclTax, computeGrowthTrendPct, billingEntityRegion, taxByService }) {
  const db = getPool();
  await db.query(
    `UPDATE billing_reports SET total_pretax = $2, total_incl_tax = $3, compute_growth_trend_pct = $4, billing_entity_region = $5, tax_by_service = $6 WHERE id = $1`,
    [id, totalPretax ?? null, totalInclTax ?? null, computeGrowthTrendPct ?? null, billingEntityRegion ?? null, taxByService ? JSON.stringify(taxByService) : null]
  );
  return getReportById(id);
}

// --- Bill line items ---

export async function replaceLineItems(reportId, items) {
  const db = getPool();
  await db.query("DELETE FROM bill_line_items WHERE billing_report_id = $1", [reportId]);
  for (const item of items) {
    await db.query(
      `INSERT INTO bill_line_items
         (billing_report_id, service_name, category, region, resource_type, instance_type,
          instance_family, usage_description, usage_quantity, usage_unit, on_demand_rate, on_demand_cost)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        reportId,
        item.serviceName,
        item.category,
        item.region,
        item.resourceType,
        item.instanceType,
        item.instanceFamily,
        item.description,
        item.usageQuantity,
        item.usageUnit,
        item.onDemandRate,
        item.onDemandCost,
      ]
    );
  }
  return items;
}

export async function getLineItemsForReport(reportId) {
  const db = getPool();
  const { rows } = await db.query(
    `SELECT id, service_name AS "serviceName", category, region, resource_type AS "resourceType",
            instance_type AS "instanceType", instance_family AS "instanceFamily",
            usage_description AS "description", usage_quantity AS "usageQuantity",
            usage_unit AS "usageUnit", on_demand_rate AS "onDemandRate", on_demand_cost AS "onDemandCost"
     FROM bill_line_items WHERE billing_report_id = $1`,
    [reportId]
  );
  return rows;
}

// --- Recommendations ---

export async function saveRecommendation(reportId, { summary, items }) {
  const db = getPool();
  await db.query("DELETE FROM recommendation_items WHERE recommendation_id IN (SELECT id FROM recommendations WHERE billing_report_id = $1)", [reportId]);
  await db.query("DELETE FROM recommendations WHERE billing_report_id = $1", [reportId]);

  const { rows } = await db.query(
    `INSERT INTO recommendations
       (billing_report_id, status, default_workload_pct, default_1yr_split_pct, default_3yr_split_pct,
        workload_pct, one_yr_split_pct, three_yr_split_pct, amber_band_pct, committed_pct, coverage_status,
        requires_admin_approval, created_by)
     VALUES ($1,'draft',$2,$3,$4,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING id`,
    [
      reportId,
      summary.workloadPct,
      summary.oneYrSplitPct,
      summary.threeYrSplitPct,
      10, // amber_band_pct — fixed width (±2 green / ±10 amber), not settings; keep in sync with
      //    GREEN_BAND_PCT/AMBER_BAND_PCT in recommendationEngine.js
      summary.committedPct,
      summary.coverageStatus,
      summary.requiresAdminApproval,
      summary.createdBy,
    ]
  );
  const recommendationId = rows[0].id;

  for (const item of items) {
    await db.query(
      `INSERT INTO recommendation_items
         (recommendation_id, bill_line_item_id, on_demand_cost, one_yr_cost, three_yr_cost,
          recommended_plan, family_group_strategy, projected_savings, remarks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        recommendationId,
        item.billLineItemId,
        item.onDemandCost,
        item.oneYrCost,
        item.threeYrCost,
        item.recommendedPlan,
        item.familyGroupStrategy,
        item.projectedSavings,
        item.remarks,
      ]
    );
  }

  return getRecommendationForReport(reportId);
}

export async function getRecommendationForReport(reportId) {
  const db = getPool();
  const { rows } = await db.query(
    `SELECT id, workload_pct AS "workloadPct", one_yr_split_pct AS "oneYrSplitPct",
            three_yr_split_pct AS "threeYrSplitPct", amber_band_pct AS "amberBandPct",
            committed_pct AS "committedPct", coverage_status AS "coverageStatus",
            requires_admin_approval AS "requiresAdminApproval",
            created_at AS "createdAt"
     FROM recommendations WHERE billing_report_id = $1`,
    [reportId]
  );
  if (!rows[0]) return null;

  const { rows: items } = await db.query(
    `SELECT id, bill_line_item_id AS "billLineItemId", on_demand_cost AS "onDemandCost",
            one_yr_cost AS "oneYrCost", three_yr_cost AS "threeYrCost",
            recommended_plan AS "recommendedPlan", family_group_strategy AS "familyGroupStrategy",
            projected_savings AS "projectedSavings", remarks
     FROM recommendation_items WHERE recommendation_id = $1`,
    [rows[0].id]
  );
  return { ...rows[0], items };
}

// --- Non-compute recommendations (Bedrock) ---

export async function saveNonComputeRecommendations(reportId, recommendations) {
  const db = getPool();
  await db.query("DELETE FROM non_compute_recommendations WHERE billing_report_id = $1", [reportId]);
  for (const r of recommendations) {
    await db.query(
      `INSERT INTO non_compute_recommendations
         (billing_report_id, category, title, current_cost, savings_low, savings_high,
          discount_pct_low, discount_pct_high, priority, effort, bedrock_model_id, bedrock_prompt, bedrock_response_raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        reportId,
        r.category,
        r.title,
        r.currentCost,
        r.savingsLow,
        r.savingsHigh,
        r.discountPctLow,
        r.discountPctHigh,
        r.priority,
        r.effort,
        r.bedrockModelId,
        r.bedrockPrompt,
        r.bedrockResponseRaw,
      ]
    );
  }
  return recommendations;
}

export async function getNonComputeRecommendationsForReport(reportId) {
  const db = getPool();
  const { rows } = await db.query(
    `SELECT id, category, title, current_cost AS "currentCost", savings_low AS "savingsLow",
            savings_high AS "savingsHigh", discount_pct_low AS "discountPctLow",
            discount_pct_high AS "discountPctHigh", priority, effort
     FROM non_compute_recommendations WHERE billing_report_id = $1`,
    [reportId]
  );
  return rows;
}

// --- App settings (singleton row, id = 1) ---

export async function getSettings() {
  const db = getPool();
  const { rows } = await db.query(
    `SELECT workload_cap_pct AS "workloadCapPct", amber_band_pct AS "amberBandPct",
            updated_by AS "updatedBy", updated_at AS "updatedAt"
     FROM app_settings WHERE id = 1`
  );
  return rows[0] || { workloadCapPct: 80, amberBandPct: 10 };
}

export async function updateSettings(partial, updatedBy) {
  const db = getPool();
  const current = await getSettings();
  const next = { ...current, ...partial };
  await db.query(
    `UPDATE app_settings SET workload_cap_pct = $1, amber_band_pct = $2, updated_by = $3, updated_at = now() WHERE id = 1`,
    [next.workloadCapPct, next.amberBandPct, updatedBy]
  );
  return getSettings();
}
