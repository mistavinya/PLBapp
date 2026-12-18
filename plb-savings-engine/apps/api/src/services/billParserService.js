// Turns Textract Blocks into structured bill_line_items rows.
//
// Ported from a Python prototype validated against the real sample bill (Stemz Global FZCO,
// Oct 2026) on 16 Dec — EC2 Linux/Windows/SQL totals matched the previously-verified figures
// exactly ($5,994.75 / $678.27 / $91.82). There's a small (~0.4% of total bill) undercount on
// long-tail near-zero line items where Textract merges adjacent table rows — acceptable for
// v1, documented in HANDOVER.md as a known limitation. The core compute totals that drive the
// RI/SP recommendation engine are unaffected.
//
// RDS rate-line parsing (below) has NOT been validated against a real bill — the Stemz sample
// doesn't have any RDS usage. It follows the same "$X per RDS <type> ... instance hour" shape
// documented in AWS's own billing line format, but treat it as best-effort until a real RDS
// bill confirms the exact wording Textract extracts.

const REGION_RE = /^[A-Za-z][A-Za-z .]*\([A-Za-z .,]+\)$/;
const MONEY_RE = /USD\s*([\d,]+\.\d+)/;
const RATE_LINE_RE =
  /^\$([\d.]+)\s*per\s+On\s*Demand\s+(Linux|Windows)(?:\s+with\s+SQL\s+(\w+))?\s+([a-z0-9]+\.[a-z0-9]+)\s+Instance\s*Hour/i;
const RDS_RATE_LINE_RE =
  /^\$([\d.]+)\s*per\s+RDS\s+(db\.[a-z0-9]+\.[a-z0-9]+)\s*(Multi-AZ(?:\s+Single-Standby)?|Single-AZ)?\s*instance\s*hour/i;
const USAGE_RE = /^([\d,]+\.?\d*)\s*(.+)$/;
const FAMILY_RE = /^([a-zA-Z]+?)(\d)/;

function parseMoney(s) {
  const m = MONEY_RE.exec(s || "");
  return m ? parseFloat(m[1].replace(/,/g, "")) : null;
}

function parseUsage(s) {
  const m = USAGE_RE.exec((s || "").trim());
  if (!m) return { quantity: null, unit: null };
  return { quantity: parseFloat(m[1].replace(/,/g, "")), unit: m[2].trim() };
}

function cellText(cell, byId) {
  const parts = [];
  for (const rel of cell.Relationships || []) {
    if (rel.Type === "CHILD") {
      for (const id of rel.Ids) {
        const child = byId.get(id);
        if (child && child.BlockType === "WORD") parts.push(child.Text);
      }
    }
  }
  return parts.join(" ").trim();
}

function tableRows(table, byId) {
  const cellIds = [];
  for (const rel of table.Relationships || []) {
    if (rel.Type === "CHILD") cellIds.push(...rel.Ids);
  }
  const cells = cellIds.map((id) => byId.get(id)).filter((c) => c && (c.BlockType === "CELL" || c.BlockType === "MERGED_CELL"));
  if (cells.length === 0) return [];

  const maxRow = Math.max(...cells.map((c) => c.RowIndex));
  const maxCol = Math.max(...cells.map((c) => c.ColumnIndex));
  const grid = Array.from({ length: maxRow }, () => Array(maxCol).fill(""));
  for (const c of cells) {
    grid[c.RowIndex - 1][c.ColumnIndex - 1] = cellText(c, byId);
  }
  return grid;
}

/**
 * @param {object[]} blocks — raw Textract Blocks from textractService.analyzeDocument()
 * @returns {object[]} line items shaped for reportsRepository.replaceLineItems()
 */
export function parseLineItemsFromBlocks(blocks) {
  const byId = new Map(blocks.map((b) => [b.Id, b]));
  const tables = blocks.filter((b) => b.BlockType === "TABLE" && (b.Page || 0) >= 2);

  const lineItems = [];
  let currentRegion = null;
  let currentService = null;

  for (const table of tables) {
    const rows = tableRows(table, byId);
    if (rows.length === 0 || rows[0].length !== 3) continue;
    if (!rows[0][0].toLowerCase().includes("description")) continue; // not a charges table

    for (const row of rows.slice(1)) {
      const [descRaw, usageRaw, amountRaw] = [row[0] || "", row[1] || "", row[2] || ""];
      const desc = descRaw.trim();
      if (!desc) continue;
      const amount = parseMoney(amountRaw);

      const rateMatch = RATE_LINE_RE.exec(desc);
      if (rateMatch) {
        const [, rate, osName, sqlEdition, instanceType] = rateMatch;
        const { quantity, unit } = parseUsage(usageRaw);
        const familyMatch = FAMILY_RE.exec(instanceType);
        const instanceFamily = familyMatch ? familyMatch[1].toUpperCase() : null;
        const resourceType = sqlEdition ? "ec2-windows-sql" : `ec2-${osName.toLowerCase()}`;

        lineItems.push({
          region: currentRegion,
          serviceName: currentService,
          category: "compute",
          resourceType,
          instanceType,
          instanceFamily,
          onDemandRate: parseFloat(rate),
          usageQuantity: quantity,
          usageUnit: unit,
          onDemandCost: amount,
          description: desc,
        });
        continue;
      }

      // RDS gets its own family sentinel ("RDS") rather than the T/M/C/R/G letter its db.xxx.yyy
      // type would otherwise imply — the PLB rule is "RDS -> RDS Reserved Instance" regardless of
      // the underlying instance family, since Savings Plans don't cover RDS at all.
      const rdsMatch = RDS_RATE_LINE_RE.exec(desc);
      if (rdsMatch) {
        const [, rate, instanceType, deployment] = rdsMatch;
        const { quantity, unit } = parseUsage(usageRaw);

        lineItems.push({
          region: currentRegion,
          serviceName: currentService,
          category: "compute",
          resourceType: "rds",
          instanceType,
          instanceFamily: "RDS",
          onDemandRate: parseFloat(rate),
          usageQuantity: quantity,
          usageUnit: unit,
          onDemandCost: amount,
          description: deployment ? `${desc} (${deployment})` : desc,
        });
        continue;
      }

      if (desc.startsWith("$")) {
        const { quantity, unit } = parseUsage(usageRaw);
        lineItems.push({
          region: currentRegion,
          serviceName: currentService,
          category: inferCategory(currentService),
          resourceType: null,
          instanceType: null,
          instanceFamily: null,
          onDemandRate: null,
          usageQuantity: quantity,
          usageUnit: unit,
          onDemandCost: amount,
          description: desc,
        });
        continue;
      }

      // Header row: blank usage + a dollar amount, no "$"-prefix in the description —
      // either a region subtotal or a service subtotal. Track whichever it is as context
      // for the detail rows that follow.
      if (usageRaw.trim() === "" && amount !== null) {
        if (REGION_RE.test(desc)) {
          currentRegion = desc;
        } else {
          currentService = desc;
        }
      }
    }
  }

  return lineItems;
}

// ---------------------------------------------------------------------------------------
// Page-1 summary extraction — the bill's own "AWS bill summary" / "Highest cost by service
// provider" page already carries two things v1 needs that the per-line charge tables don't:
// the pre-tax/post-tax split, and the highest-spend service's month-over-month trend (the
// input to the growth-trajectory term rule in recommendationEngine.js). Both are read
// directly off the bill rather than inferred, matching the verified sample
// ("Total pre-tax USD 13,251.66", "Grand total: USD 13,914.24", "Trend compared to prior
// month 32.0%" under the Elastic Compute Cloud row) on 16-17 Dec.
// ---------------------------------------------------------------------------------------

function wordTextForPages(blocks, pages) {
  return blocks
    .filter((b) => b.BlockType === "WORD" && pages.has(b.Page || 1))
    .map((b) => b.Text)
    .join(" ");
}

function page1WordText(blocks) {
  return wordTextForPages(blocks, new Set([1]));
}

const PRETAX_RE = /Total\s*pre-?tax\s*USD\s*([\d,]+\.\d+)/i;
const GRAND_TOTAL_RE = /Grand\s*total\s*:?\s*USD\s*([\d,]+\.\d+)/i;

/**
 * @returns {{ totalPretax: number|null, totalInclTax: number|null }} null for either field if
 *   this bill doesn't match the expected AWS bill-summary wording — callers must handle nulls
 *   (don't fabricate a tax split that wasn't actually on the bill).
 *
 * "Grand total" is on page 1 ("AWS bill summary"); "Total pre-tax" sits at the top of the
 * per-service charges table instead, which on the validated sample is page 2 — scanning pages
 * 1-2 covers both without having to assume a single fixed page number for either.
 */
export function extractBillTotals(blocks) {
  const text = wordTextForPages(blocks, new Set([1, 2]));
  const pretaxMatch = PRETAX_RE.exec(text);
  const grandMatch = GRAND_TOTAL_RE.exec(text);
  return {
    totalPretax: pretaxMatch ? parseFloat(pretaxMatch[1].replace(/,/g, "")) : null,
    totalInclTax: grandMatch ? parseFloat(grandMatch[1].replace(/,/g, "")) : null,
  };
}

// Only trusted when the trend is explicitly attached to the "Elastic Compute Cloud" highest-
// spend row — if some other service tops the bill, there's no reliable single MoM % for
// compute specifically on this page, so this returns null rather than guessing at one.
const COMPUTE_TREND_RE =
  /Service\s*name\s*Elastic\s*Compute\s*Cloud[\s\S]{0,250}?Trend\s*compared\s*to\s*prior\s*month\s*([+-]?[\d.]+)\s*%/i;

/**
 * @returns {number|null} month-over-month % change in compute spend, straight off the bill's
 *   own summary page — null if not found (recommendationEngine then falls back to "stable").
 */
export function extractComputeGrowthTrendPct(blocks) {
  const text = page1WordText(blocks);
  const match = COMPUTE_TREND_RE.exec(text);
  return match ? parseFloat(match[1]) : null;
}

// The "billing region" that matters here isn't the AWS resource region (ap-southeast-1 etc,
// already shown per-row and on the Region-Wise tab) — it's which AWS invoicing legal entity
// billed the customer (e.g. "Amazon Web Services EMEA SARL" for EMEA-billed customers), shown
// on page 1 right under "Service provider". Validated against the EMEA SARL wording on the
// sample bill; other provider names fall back to the raw name rather than a guessed code.
const BILLING_ENTITY_SARL_RE = /Amazon\s*Web\s*Services\s*([A-Za-z]{2,10})\s*SARL/i;
const SERVICE_PROVIDER_ROW_RE = /Service\s*provider\s*Total\s*in\s*invoice\s*currency\s*Total\s*in\s*USD\s*(Amazon[A-Za-z .,]*?)\s*USD/i;

/** @returns {string|null} e.g. "EMEA" — or the raw invoicing entity name if it doesn't match the SARL pattern. */
export function extractBillingEntityRegion(blocks) {
  const text = page1WordText(blocks);
  const sarlMatch = BILLING_ENTITY_SARL_RE.exec(text);
  if (sarlMatch) return sarlMatch[1].toUpperCase();
  const rowMatch = SERVICE_PROVIDER_ROW_RE.exec(text);
  return rowMatch ? rowMatch[1].trim() : null;
}

const CATEGORY_KEYWORDS = {
  storage: ["EBS", "S3", "Glacier", "Storage"],
  network: ["Data Transfer", "VPC", "NAT Gateway", "Bandwidth", "Virtual Private Cloud"],
  management: ["CloudWatch", "Directory Service", "Database Migration", "CloudTrail", "Config"],
  security: ["GuardDuty", "Security Hub", "KMS", "Key Management"],
};

function inferCategory(serviceName) {
  if (!serviceName) return "other";
  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    if (keywords.some((kw) => serviceName.includes(kw))) return category;
  }
  return "other";
}

// ---------------------------------------------------------------------------------------
// "Taxes by service" — the table near the end of an AWS bill with, per service:
//   Service name | Post-tax charges | Pre-tax charges | Taxes
// e.g. "Elastic Compute Cloud  USD 9,692.74  USD 9,231.18  USD 461.56". This is the bill's own
// post-tax amount per service, so the UI doesn't have to estimate it from a global tax rate.
// ---------------------------------------------------------------------------------------

function parseAmount(s) {
  const m = /([\d,]+\.\d+)/.exec(s || "");
  return m ? parseFloat(m[1].replace(/,/g, "")) : null;
}

const norm = (s) => (s || "").toLowerCase().replace(/[^a-z]/g, "");

/**
 * @returns {{service: string, postTax: number, preTax: number, tax: number|null}[]} empty array
 *   if the bill has no recognisable "Taxes by service" table (callers must show "—", not guess).
 */
export function extractTaxByService(blocks) {
  const byId = new Map(blocks.map((b) => [b.Id, b]));
  const out = [];
  const seen = new Set();
  const push = (service, postTax, preTax, tax) => {
    const name = (service || "").trim();
    if (!name || /total\s*tax/i.test(name) || postTax == null || preTax == null || seen.has(norm(name))) return;
    seen.add(norm(name));
    out.push({ service: name, postTax, preTax, tax: tax ?? Math.round((postTax - preTax) * 100) / 100 });
  };

  // 1) Textract TABLE whose header has Service name / Post-tax / Pre-tax columns.
  for (const table of blocks.filter((b) => b.BlockType === "TABLE")) {
    const rows = tableRows(table, byId);
    if (rows.length < 2) continue;
    const header = rows[0].map(norm);
    const nameCol = header.findIndex((h) => h.includes("servicename"));
    const postCol = header.findIndex((h) => h.includes("posttax"));
    const preCol = header.findIndex((h) => h.includes("pretax"));
    if (nameCol < 0 || postCol < 0 || preCol < 0) continue;
    const taxCol = header.findIndex((h) => h === "taxes" || h === "tax");
    for (const row of rows.slice(1)) {
      push(row[nameCol], parseAmount(row[postCol]), parseAmount(row[preCol]), taxCol >= 0 ? parseAmount(row[taxCol]) : null);
    }
  }
  if (out.length > 0) return out;

  // 2) Fallback: scan the running text after the "Taxes by service" heading.
  const pages = [...new Set(blocks.map((b) => b.Page || 1))].sort((a, b) => a - b);
  const text = wordTextForPages(blocks, new Set(pages));
  const at = text.search(/Taxes\s*by\s*service/i);
  if (at < 0) return out;
  const re = /([A-Za-z][A-Za-z0-9 ()&.,\-]*?)\s*USD\s*([\d,]+\.\d+)\s*USD\s*([\d,]+\.\d+)\s*USD\s*([\d,]+\.\d+)/g;
  let m;
  const tail = text.slice(at);
  while ((m = re.exec(tail))) {
    const name = m[1].split(/\bTaxes\s+/).pop();
    push(name, parseAmount(m[2]), parseAmount(m[3]), parseAmount(m[4]));
  }
  return out;
}