// Applies the PLB allocation rules (confirmed with the business owner, 19 Dec — fixes the 18 Dec
// bug below) to compute line items and produces the RI/SP recommendation — using real AWS
// Pricing API rates, not estimates.
//
// CALCULATION MODEL — usage hours alone decide BOTH the vehicle and the term shown in the
// Recommended Plan column (On-Demand / 1yr / 3yr), with no other factor overriding it:
//
//     < 500 hrs/mo    -> On-Demand — a commitment could cost more than actual usage
//     500-700 hrs/mo  -> 1yr (Savings Plan)
//     >= 700 hrs/mo   -> 3yr (Reserved Instance)
//
//   Exception: RDS has no Savings Plan coverage at all, so it's always a Reserved Instance once
//   it clears the 500-hr floor — but it still follows the same hours -> term mapping (500-700 ->
//   1yr RI, >=700 -> 3yr RI), it just never becomes a Savings Plan.
//
//   GPU (G-family) instances still get a usage-hours plan like everything else, but carry an
//   extra remark flagging that GPU usage is often volatile even when the hours look steady — a
//   caution, not an override.
//
// FIXED 19 Dec: the 18 Dec version additionally let the bill's own account-wide month-over-month
// growth trend (see billParserService.extractComputeGrowthTrendPct) override the term — e.g. a
// "growing" account forced every commitment to 1yr regardless of hours. That silently produced
// 3yr-eligible (>=700 hrs) instances showing up as 1yr whenever the account happened to be
// growing, which is the bug reported 19 Dec: "recommending OD/1Y/3Y wrong... based on hours and
// the range I shared". The growth trend is still extracted and stored on the report (it may be
// useful context later) but no longer feeds into which plan gets recommended.
//
// Net saving for whichever plan ends up recommended is still only a configurable percentage
// (oneYrSplitPct/threeYrSplitPct, default 50%) of the full-term cost at 100% usage hours — the
// rest is margin, not passed through:
//
//     netSaving = pct% × (usageHours × term rate); on-demand instances: 0 saving.
//
// workloadPct (default 80%, configurable on the Settings page) is still the PORTFOLIO-level
// coverage target checked separately below (symmetric ±2/±10-point green/amber/red band) — that
// flag is orthogonal to which plan/term each instance gets.
//
// The "current cost" baseline always comes from the bill's own onDemandCost/Rate, never from a
// freshly-fetched Pricing API on-demand rate — AWS's live price can differ from whatever was in
// effect during the bill's period (caught 16 Dec: silently drifted the total by $216). The
// Pricing API is only used for the forward-looking 1yr/3yr term rates, and isn't called at all
// for RDS (the API call here is scoped to AmazonEC2 — see pricingService.js).

import { reportsRepository } from "../db/index.js";
import { getRatesForLineItem } from "./pricingService.js";

const DEFAULT_WORKLOAD_CAP_PCT = 80;
const DEFAULT_ONE_YR_SAVINGS_PCT = 50;
const DEFAULT_THREE_YR_SAVINGS_PCT = 50;

// Fixed band widths (percentage points away from the target) — not settings, per the business
// owner's rule: only the target % itself is user-editable, these widths are not.
const GREEN_BAND_PCT = 2;
const AMBER_BAND_PCT = 10;

// Usage hour thresholds/month — these directly produce the term too (no separate term rule):
// < MODERATE -> on_demand, MODERATE-STRONG -> 1yr, >= STRONG -> 3yr.
const USAGE_STRONG_HOURS = 700;
const USAGE_MODERATE_HOURS = 500;

function usageConfidence(usageHours) {
  if (usageHours >= USAGE_STRONG_HOURS) return "strong";
  if (usageHours >= USAGE_MODERATE_HOURS) return "moderate";
  return "low";
}

/**
 * Usage hours alone decide both vehicle and term. RDS is the only exception to the vehicle
 * (always Reserved Instance, never Savings Plan, once it clears the 500-hr floor) — it still
 * follows the same hours -> term mapping.
 */
function decidePlan({ instanceFamily, usageHours }) {
  const confidence = usageConfidence(usageHours);
  const isRds = instanceFamily === "RDS";

  if (confidence === "low") {
    return { recommendedPlan: "on_demand", strategy: "low_usage_od" };
  }
  if (confidence === "moderate") {
    return { recommendedPlan: "1yr", strategy: isRds ? "rds_ri" : "usage_sp" }; // 500-700 hrs/mo
  }
  return { recommendedPlan: "3yr", strategy: isRds ? "rds_ri" : "usage_ri" }; // >= 700 hrs/mo
}

/**
 * @param {string} reportId
 * @param {{ workloadPct?: number, oneYrSplitPct?: number, threeYrSplitPct?: number }} [overrides]
 *   Lets a salesperson's edited values (FR-5) be passed in later; defaults match requirements.md.
 *   workloadPct here is the approval-flag CAP (not an input to the per-instance formula);
 *   oneYrSplitPct/threeYrSplitPct are the savings pass-through percentages. When workloadPct
 *   isn't explicitly overridden, it comes from the workspace-wide Settings page (app_settings /
 *   db.json "settings") rather than the hardcoded constant below, so an admin can change the
 *   target for every future report without touching code.
 */
export async function generateRecommendation(reportId, overrides = {}) {
  const settings = await reportsRepository.getSettings();
  const workloadCapPct = overrides.workloadPct ?? settings.workloadCapPct ?? DEFAULT_WORKLOAD_CAP_PCT;
  const oneYrSavingsPct = overrides.oneYrSplitPct ?? DEFAULT_ONE_YR_SAVINGS_PCT;
  const threeYrSavingsPct = overrides.threeYrSplitPct ?? DEFAULT_THREE_YR_SAVINGS_PCT;

  const report = await reportsRepository.getReportById(reportId);
  if (!report) throw new Error(`Report ${reportId} not found`);

  const lineItems = await reportsRepository.getLineItemsForReport(reportId);
  const computeItems = lineItems.filter((li) => li.category === "compute" && li.instanceType);

  const items = [];
  let idx = 0;
  for (const li of computeItems) {
    idx += 1;
    const isRds = li.instanceFamily === "RDS";
    const usageQuantity = Number(li.usageQuantity) || 0;
    const billedOnDemandRate = Number(li.onDemandRate) || 0;
    // Trust the bill's own total for this line (what the customer was actually charged) over
    // a recomputed usageQuantity × rate, in case of any rounding already baked into the invoice.
    const onDemandCost = li.onDemandCost != null ? Number(li.onDemandCost) : usageQuantity * billedOnDemandRate;

    // RDS pricing isn't wired up (the Pricing API call below is scoped to AmazonEC2, and
    // there's no real RDS bill to validate rate extraction against yet) — skip the lookup
    // rather than calling an API that can't answer for this resource type.
    let onDemandRate = null;
    let oneYrRate = null;
    let threeYrRate = null;
    if (!isRds) {
      console.log(`[recommend ${reportId}] pricing ${idx}/${computeItems.length}: ${li.instanceType} in ${li.region}`);
      ({ onDemandRate, oneYrRate, threeYrRate } = await getRatesForLineItem(li));
    }

    const { recommendedPlan, strategy } = decidePlan({
      instanceFamily: li.instanceFamily,
      usageHours: usageQuantity,
    });

    // Full-term cost at 100% of usage hours — informational for both columns regardless of
    // which plan is actually recommended, so the pricing table can show "what 1yr would cost"
    // and "what 3yr would cost" side by side.
    const oneYrFullCost = oneYrRate != null ? usageQuantity * oneYrRate : null;
    const threeYrFullCost = threeYrRate != null ? usageQuantity * threeYrRate : null;

    let netSaving = 0;
    if (recommendedPlan === "1yr" && oneYrFullCost != null) {
      netSaving = (oneYrSavingsPct / 100) * oneYrFullCost;
    } else if (recommendedPlan === "3yr" && threeYrFullCost != null) {
      netSaving = (threeYrSavingsPct / 100) * threeYrFullCost;
    }
    // on_demand, or missing pricing data for the recommended term -> netSaving stays 0.
    // customerCost (what the customer actually pays after the saving) is always
    // onDemandCost - projectedSavings — not persisted separately, derive it where needed.

    const rateDriftPct =
      onDemandRate != null && billedOnDemandRate > 0 ? ((onDemandRate - billedOnDemandRate) / billedOnDemandRate) * 100 : null;

    items.push({
      billLineItemId: li.id,
      onDemandCost: round2(onDemandCost),
      oneYrCost: oneYrFullCost != null ? round2(oneYrFullCost) : null,
      threeYrCost: threeYrFullCost != null ? round2(threeYrFullCost) : null,
      recommendedPlan,
      familyGroupStrategy: strategy,
      projectedSavings: round2(netSaving),
      remarks: remarkFor({
        strategy,
        usageQuantity,
        isRds,
        isGpu: li.instanceFamily === "G",
        onDemandRate,
        oneYrRate,
        threeYrRate,
        rateDriftPct,
      }),
    });
  }

  // Portfolio-level coverage check — committed = recommended into 1yr or 3yr, by on-demand $ value.
  const totalOnDemand = items.reduce((sum, i) => sum + i.onDemandCost, 0);
  const committedOnDemand = items
    .filter((i) => i.recommendedPlan === "1yr" || i.recommendedPlan === "3yr")
    .reduce((sum, i) => sum + i.onDemandCost, 0);
  const committedPct = totalOnDemand > 0 ? (committedOnDemand / totalOnDemand) * 100 : 0;

  // Symmetric band around the target: within ±2 points -> green, ±2-10 points -> amber,
  // beyond ±10 points -> red (either above or below the target).
  const distanceFromTarget = Math.abs(committedPct - workloadCapPct);
  let coverageStatus = "green";
  if (distanceFromTarget > AMBER_BAND_PCT) coverageStatus = "red";
  else if (distanceFromTarget > GREEN_BAND_PCT) coverageStatus = "amber";

  const summary = {
    workloadPct: workloadCapPct,
    oneYrSplitPct: oneYrSavingsPct,
    threeYrSplitPct: threeYrSavingsPct,
    committedPct: round2(committedPct),
    coverageStatus,
    requiresAdminApproval: coverageStatus !== "green",
    createdBy: report.uploadedBy,
  };

  return reportsRepository.saveRecommendation(reportId, { summary, items });
}

// Vehicle + term explanation — both come from usage hours alone, with the RDS exception called out.
function vehicleRemark(strategy, usageQuantity) {
  const hrs = Math.round(usageQuantity);
  switch (strategy) {
    case "low_usage_od":
      return `Only ${hrs} hrs/mo billed (<500) — kept On-Demand; a commitment could cost more than actual usage.`;
    case "usage_sp":
      return `${hrs} hrs/mo (500-700) — recommending a 1-Year Savings Plan.`;
    case "usage_ri":
      return `${hrs} hrs/mo (>=700) — recommending a 3-Year Reserved Instance.`;
    case "rds_ri": {
      const term = hrs >= USAGE_STRONG_HOURS ? "3-Year" : "1-Year";
      return `${hrs} hrs/mo — RDS instance; Savings Plans don't cover RDS, so this is flagged for a ${term} Reserved Instance instead. Exact RI pricing needs a manual AWS RDS quote (not wired into the Pricing API call here, which is scoped to EC2).`;
    }
    default:
      return null;
  }
}

// GPU instances still get a usage-hours plan like everything else (no blanket on-demand
// override) — but usage patterns on GPU workloads are often volatile even when hours look
// steady, so this adds a caution rather than silently committing.
function gpuCautionRemark(isGpu, strategy) {
  if (!isGpu || strategy === "low_usage_od") return null;
  return "GPU instance — usage is often volatile even when hours look steady; review actual utilisation before finalising this commitment.";
}

function remarkFor({ strategy, usageQuantity, isRds, isGpu, onDemandRate, oneYrRate, threeYrRate, rateDriftPct }) {
  const pieces = [];

  if (!isRds && onDemandRate == null && oneYrRate == null && threeYrRate == null) {
    pieces.push(
      "Pricing API returned no data for this instance/region/OS combination — using the bill's own rate as a fallback; commitment pricing not available."
    );
  }

  pieces.push(vehicleRemark(strategy, usageQuantity));
  pieces.push(gpuCautionRemark(isGpu, strategy));

  if (rateDriftPct != null && Math.abs(rateDriftPct) >= 1) {
    const direction = rateDriftPct > 0 ? "up" : "down";
    pieces.push(
      `AWS's current on-demand rate is ${Math.abs(rateDriftPct).toFixed(1)}% ${direction} from this bill's rate — current-cost figures here still use the bill's own rate, not the live one.`
    );
  }

  return pieces.filter(Boolean).join(" ") || null;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
