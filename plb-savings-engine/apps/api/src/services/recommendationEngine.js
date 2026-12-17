// Applies the PLB allocation rules (confirmed with the business owner, 18 Dec — supersedes the
// family-based vehicle rule from 17 Dec) to compute line items and produces the RI/SP
// recommendation — using real AWS Pricing API rates, not estimates.
//
// CALCULATION MODEL — two rules, applied in order:
//
//   Rule 1 — Usage hours decide the VEHICLE, universally (no family exception):
//     < 500 hrs/mo    -> always On-Demand — a commitment could cost more than actual usage
//     500-700 hrs/mo  -> Savings Plan
//     >= 700 hrs/mo   -> Reserved Instance
//     Exception: RDS has no Savings Plan coverage at all, so once its usage clears the 500-hr
//     floor it always gets a Reserved Instance (500-700 AND >=700 both -> RI for RDS).
//     GPU (G-family) instances still get a usage-hours plan like everything else, but carry an
//     extra remark flagging that GPU usage is often volatile even when the hours look steady —
//     a caution, not an override, since the business rule no longer exempts GPU outright.
//
//   Rule 2 — Growth trajectory decides the TERM, once a commitment is already happening:
//     growing    -> 1yr, reassess next cycle
//     stable     -> 3yr, maximum discount
//     shrinking  -> 1yr max (never 3yr)
//     Growth is read directly off the bill's own "highest-spend service" MoM trend (see
//     billParserService.extractComputeGrowthTrendPct) — one number for the whole account, since
//     a single bill has no per-instance history to compare against. If the bill didn't carry a
//     usable trend (or the highest-spend service wasn't EC2), this falls back to "stable".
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

// Rule 1 thresholds (usage hours/month).
const USAGE_STRONG_HOURS = 700;
const USAGE_MODERATE_HOURS = 500;

// Rule 2 threshold (MoM % away from flat before calling it growing/shrinking vs stable).
const GROWTH_BAND_PCT = 10;

function usageConfidence(usageHours) {
  if (usageHours >= USAGE_STRONG_HOURS) return "strong";
  if (usageHours >= USAGE_MODERATE_HOURS) return "moderate";
  return "low";
}

/** @param {number|null} trendPct — month-over-month % change in compute spend, or null if unknown. */
function growthTrajectory(trendPct) {
  if (trendPct == null) return "unknown"; // no usable trend on this bill — treated as stable below
  if (trendPct > GROWTH_BAND_PCT) return "growing";
  if (trendPct < -GROWTH_BAND_PCT) return "shrinking";
  return "stable";
}

function termForTrajectory(trajectory) {
  if (trajectory === "growing") return "1yr";
  if (trajectory === "shrinking") return "1yr"; // "On-Demand or 1-Year max" -> never commit past 1yr
  return "3yr"; // stable, or unknown (documented fallback)
}

/**
 * Combines both rules into one plan per instance: usage hours (Rule 1) decide the vehicle
 * universally, with only RDS's SP-incompatibility as an exception; growth (Rule 2) decides the
 * term once a commitment is happening.
 */
function decidePlan({ instanceFamily, usageHours, trajectory }) {
  const confidence = usageConfidence(usageHours);
  const isRds = instanceFamily === "RDS";

  if (confidence === "low") {
    return { recommendedPlan: "on_demand", strategy: "low_usage_od" };
  }

  const term = termForTrajectory(trajectory);

  if (isRds) {
    return { recommendedPlan: term, strategy: "rds_ri" }; // no SP coverage for RDS at any usage level
  }
  if (confidence === "moderate") {
    return { recommendedPlan: term, strategy: "usage_sp" }; // 500-700 hrs/mo
  }
  return { recommendedPlan: term, strategy: "usage_ri" }; // >= 700 hrs/mo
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

  const trajectory = growthTrajectory(report.computeGrowthTrendPct);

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
      trajectory,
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
        trajectory,
        trendPct: report.computeGrowthTrendPct,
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

// Rule 1 explanation — which vehicle, and why (usage hours, with the RDS exception called out).
function vehicleRemark(strategy, usageQuantity) {
  const hrs = Math.round(usageQuantity);
  switch (strategy) {
    case "low_usage_od":
      return `Only ${hrs} hrs/mo billed (<500) — kept On-Demand; a commitment could cost more than actual usage.`;
    case "usage_sp":
      return `${hrs} hrs/mo (500-700) — recommending a Savings Plan.`;
    case "usage_ri":
      return `${hrs} hrs/mo (>=700) — recommending a Reserved Instance.`;
    case "rds_ri":
      return "RDS instance — Savings Plans don't cover RDS, so this is flagged for a Reserved Instance regardless of usage tier; exact RI pricing needs a manual AWS RDS quote (not wired into the Pricing API call here, which is scoped to EC2).";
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

// Rule 2 explanation — only relevant once a commitment is actually happening.
function trajectoryRemark(trajectory, trendPct) {
  const pctText = trendPct != null ? ` (${trendPct > 0 ? "+" : ""}${trendPct.toFixed(1)}% MoM)` : "";
  if (trajectory === "unknown") return "No month-over-month trend found on this bill's summary page — term defaulted to 3yr as if stable.";
  if (trajectory === "growing") return `Account compute spend is growing${pctText} — term capped at 1yr, reassess next cycle.`;
  if (trajectory === "shrinking") return `Account compute spend is shrinking${pctText} — term capped at 1yr max.`;
  return `Account compute spend is stable${pctText} — 3yr term for maximum discount.`;
}

function remarkFor({ strategy, usageQuantity, trajectory, trendPct, isRds, isGpu, onDemandRate, oneYrRate, threeYrRate, rateDriftPct }) {
  const pieces = [];

  if (!isRds && onDemandRate == null && oneYrRate == null && threeYrRate == null) {
    pieces.push(
      "Pricing API returned no data for this instance/region/OS combination — using the bill's own rate as a fallback; commitment pricing not available."
    );
  }

  pieces.push(vehicleRemark(strategy, usageQuantity));
  pieces.push(gpuCautionRemark(isGpu, strategy));

  // Term/growth only matters once a commitment is actually happening — skip it for on-demand outcomes.
  if (strategy !== "low_usage_od") {
    pieces.push(trajectoryRemark(trajectory, trendPct));
  }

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
