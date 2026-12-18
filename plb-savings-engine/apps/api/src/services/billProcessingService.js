// Orchestrates the upload -> parse pipeline: Textract analysis -> line-item extraction ->
// persistence -> status update. Called in the background right after a report is created
// (see routes/reports.js) so the upload response itself stays fast.

import { reportsRepository } from "../db/index.js";
import { analyzeDocument } from "./textractService.js";
import {
  parseLineItemsFromBlocks,
  extractBillTotals,
  extractComputeGrowthTrendPct,
  extractBillingEntityRegion,
  extractTaxByService,
} from "./billParserService.js";
import { S3_BUCKET, storageMode } from "./storageService.js";
import { generateRecommendation } from "./recommendationEngine.js";

export async function processReportAsync(reportId, fileStorageKey, fileType) {
  const log = (msg) => console.log(`[process ${reportId}] ${msg}`);
  log("starting, setting status=parsing");
  await reportsRepository.updateReportStatus(reportId, "parsing");

  try {
    if (fileType !== "pdf") {
      throw new Error("Only PDF billing reports are parsed in this build — CSV support is a follow-up (see HANDOVER.md).");
    }
    if (storageMode !== "s3") {
      throw new Error("Textract requires S3 storage (multi-page PDFs can't be analyzed from local disk). Set S3_BUCKET to enable parsing.");
    }

    log("calling analyzeDocument...");
    const blocks = await analyzeDocument({ bucket: S3_BUCKET, key: fileStorageKey });
    log(`analyzeDocument done, ${blocks.length} blocks. Parsing line items...`);
    const lineItems = parseLineItemsFromBlocks(blocks);
    log(`parsed ${lineItems.length} line items (${lineItems.filter((l) => l.category === "compute").length} compute)`);

    if (lineItems.length === 0) {
      throw new Error("Textract returned no recognisable charge line items — the bill's layout may not match the expected 3-column charges table format.");
    }

    const { totalPretax, totalInclTax } = extractBillTotals(blocks);
    const computeGrowthTrendPct = extractComputeGrowthTrendPct(blocks);
    const billingEntityRegion = extractBillingEntityRegion(blocks);
    const taxByService = extractTaxByService(blocks);
    log(`tax by service: ${taxByService.length} services read from the bill`);
    log(
      `bill summary: pretax=${totalPretax} inclTax=${totalInclTax} computeGrowthTrendPct=${computeGrowthTrendPct} billingEntityRegion=${billingEntityRegion}`
    );

    await reportsRepository.replaceLineItems(reportId, lineItems);
    await reportsRepository.updateReportBillingMeta(reportId, { totalPretax, totalInclTax, computeGrowthTrendPct, billingEntityRegion, taxByService });
    await reportsRepository.updateReportStatus(reportId, "parsed");
    log("line items saved, status=parsed. Starting recommendation engine...");

    // Chain straight into the RI/SP recommendation engine — it only needs the compute
    // line items this step just produced, and the report isn't useful to a salesperson
    // without it.
    await generateRecommendation(reportId);
    log("recommendation engine done.");
  } catch (err) {
    console.error(`[process ${reportId}] FAILED:`, err);
    await reportsRepository.updateReportStatus(reportId, "failed", err.message);
  }
}
