// RI/SP recommendation engine — implements "PLB Savings Engine: RI/SP Recommendation
// Algorithm (v3 final, 18 Dec 2026)", the spec doc at the repo root ("PLB Algorithm Spec.md").
// This is a full rewrite (19 Dec) replacing every earlier ad-hoc rule in this file's history —
// the spec is now the single source of truth; see that document for the authoritative text.
//
// SHAPE, IN BRIEF (full detail is in the spec doc, not duplicated here):
//
//   1. Compute line items are grouped by (instanceType, region, OS) — a bill's "usage hours"
//      for one group can exceed a single month's hours, because it's the SUM across every
//      physical instance of that exact type/region/OS running that month, not one instance's
//      runtime. Treating it as one instance was the bug in every earlier version of this file.
//   2. monthHours = days-in-that-calendar-month × 24 (or a flat 730 if hoursBasis="standard").
//      fullInstances = floor(totalHours / monthHours); leftoverHours = the remainder.
//   3. Family decides the commitment VEHICLE for the "full" blocks (never hours — that was
//      also wrong in an earlier version): T/M/C/unknown -> Savings Plan, R/X/Z -> Reserved
//      Instance, RDS -> RDS Reserved Instance (no Savings Plan coverage at all), G/P/Inf/DL/
//      Trn/F -> stays On-Demand with a review flag, unconditionally (these accelerator
//      families are never committed, regardless of hours).
//   4. The leftover block stays On-Demand if under leftoverMinHours (default 500), otherwise
//      it's promoted into one more full commitment on the same vehicle.
//   5. Each committed block's term is split across 1yr/3yr by split1yrPct/split3yrPct (default
//      50/50) — a blended rate, not a per-instance either/or choice.
//   6. Of the resulting gross $ discount, passThroughPct (default 50%) goes to the customer;
//      the rest is Mist's margin — internal only, never shown in customerView-equivalent data.
//   7. Portfolio coverage (committed $ ÷ total compute $) is flagged green/amber/red against
//      workloadCapPct/amberBandPct — asymmetric per the spec: only going OVER the cap matters,
//      there's no "too low" flag (this supersedes an earlier symmetric ±band interpretation).
//   8. Admin approval is required if coverage isn't green, OR Mist's margin % of what the
//      customer pays drops below minMarginPct, OR any of passThroughPct/split1yrPct/
//      leftoverMinHours/hoursBasis were overridden from their defaults for this report.
//
// Units: the spec writes percentages as 0-1 fractions; this implementation keeps 0-100 for
// every percentage field (passThroughPct, split1yrPct, split3yrPct, minMarginPct,
// workloadCapPct, amberBandPct) to match the rest of this app's API/UI convention — converted
// to a 0-1 fraction only at the point a formula needs it.
//
// The "current cost" baseline always comes from the bill's own billed $ (never a freshly-
// fetched Pricing API on-demand rate — see rule 1 in the spec doc). Pricing API calls are only
// for the forward-looking 1yr/3yr rates, and are skipped entirely for RDS (scoped to EC2 only).

import { reportsRepository } from "../db/index.js";
import { getRatesForLineItem } from "./pricingService.js";

// ---------------------------------------------------------------------------------------
// Defaults (spec §2) — all percentages in 0-100 units, see the units note above.
// ---------------------------------------------------------------------------------------
const DEFAULT_SETTINGS = {
  hoursBasis: "actual", // 'actual' | 'standard'
  leftoverMinHours: 500,
  split1yrPct: 50,
  split3yrPct: 50,
  passThroughPct: 50,
  workloadCapPct: 80,
  amberBandPct: 10,
  minMarginPct: 5,
};

const SAVINGS_PLAN_FAMILIES = new Set(["T", "M", "C"]);
const RESERVED_INSTANCE_FAMILIES = new Set(["R", "X", "Z"]);
const ON_DEMAND_REVIEW_FAMILIES = new Set(["G", "P", "INF", "DL", "TRN", "F"]);

const PLAN_PHRASE = {
  SAVINGS_PLAN: "a Savings Plan",
  RESERVED_INSTANCE: "a Reserved Instance",
  RDS_RI: "an RDS Reserved Instance",
};

function osLabelFor(resourceType) {
  switch (resourceType) {
    case "ec2-linux":
      return "Linux";
    case "ec2-windows":
      return "Windows";
    case "ec2-windows-sql":
      return "Windows + SQL Server";
    case "rds":
      return "RDS";
    default:
      return "Unknown";
  }
}

/** Family decides the vehicle (spec §3 "familyPlan") — RDS and the accelerator families are
 *  exceptions to "family decides"; everything else (including anything unrecognised) defaults
 *  to Savings Plan per the spec's explicit "and unknown -> SAVINGS_PLAN". */
function familyPlanFor(instanceFamily) {
  if (instanceFamily === "RDS") return "RDS_RI";
  if (ON_DEMAND_REVIEW_FAMILIES.has(instanceFamily)) return "ON_DEMAND_REVIEW";
  if (RESERVED_INSTANCE_FAMILIES.has(instanceFamily)) return "RESERVED_INSTANCE";
  return "SAVINGS_PLAN"; // T, M, C, and unknown/unrecognised families
}

/** month is 1-indexed (1=Jan...12=Dec). `new Date(year, month, 0)` lands on day 0 of the
 *  (0-indexed) `month`-th month, i.e. the last day of the 1-indexed month we actually want. */
function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

function monthHoursFor(year, month, hoursBasis) {
  return hoursBasis === "standard" ? 730 : daysInMonth(year, month) * 24;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/** Per-report settings = defaults <- workspace Settings page (workloadCapPct/amberBandPct only)
 *  <- explicit per-request overrides (everything else, from the Pricing Table's controls). */
function resolveSettings(globalSettings, overrides = {}) {
  const split1yrPct = overrides.split1yrPct ?? DEFAULT_SETTINGS.split1yrPct;
  return {
    hoursBasis: overrides.hoursBasis ?? DEFAULT_SETTINGS.hoursBasis,
    leftoverMinHours: overrides.leftoverMinHours ?? DEFAULT_SETTINGS.leftoverMinHours,
    split1yrPct,
    split3yrPct: 100 - split1yrPct,
    passThroughPct: overrides.passThroughPct ?? DEFAULT_SETTINGS.passThroughPct,
    workloadCapPct: overrides.workloadPct ?? globalSettings.workloadCapPct ?? DEFAULT_SETTINGS.workloadCapPct,
    // amberBandPct has no UI control anymore (Settings only exposes workloadCapPct) — always
    // the spec's fixed default, never read from storage, so a stale historical test value
    // can't silently resurface (caught 19 Dec: db.json still had an old amberBandPct=2 test
    // value sitting there with no way to change it back through the app).
    amberBandPct: DEFAULT_SETTINGS.amberBandPct,
    minMarginPct: DEFAULT_SETTINGS.minMarginPct,
  };
}

/** "any setting changed from default" (spec §4) — scoped to the per-report knobs a salesperson
 *  can actually override here; workloadCapPct/amberBandPct are workspace-wide admin settings
 *  with their own dedicated coverage-status flagging, not re-flagged by this check. */
function isReportConfigDefault(settings) {
  return (
    settings.hoursBasis === DEFAULT_SETTINGS.hoursBasis &&
    settings.leftoverMinHours === DEFAULT_SETTINGS.leftoverMinHours &&
    settings.split1yrPct === DEFAULT_SETTINGS.split1yrPct &&
    settings.passThroughPct === DEFAULT_SETTINGS.passThroughPct
  );
}

// ---------------------------------------------------------------------------------------
// Grouping (spec §1/§3) — sum hours and billed $ across every line item sharing the same
// (instanceType, region, OS); CPU credits/EBS/data-transfer are already excluded by the
// category==="compute" && instanceType filter the caller applies before this.
// ---------------------------------------------------------------------------------------
function groupComputeItems(computeItems) {
  const groups = new Map();
  for (const li of computeItems) {
    const os = osLabelFor(li.resourceType);
    const key = `${li.instanceType}|${li.region}|${os}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        instanceType: li.instanceType,
        instanceFamily: li.instanceFamily,
        region: li.region,
        os,
        resourceType: li.resourceType,
        totalHours: 0,
        totalCost: 0,
        lineItemIds: [],
      });
    }
    const g = groups.get(key);
    g.totalHours += Number(li.usageQuantity) || 0;
    g.totalCost += Number(li.onDemandCost) || 0;
    g.lineItemIds.push(li.id);
  }
  return [...groups.values()];
}

/** Pricing API is scoped to AmazonEC2 (see pricingService.js) — RDS has no lookup here, and
 *  Savings Plan rates aren't separately exposed by the Price List API, so the RI rate is used
 *  as a documented proxy for the Savings Plan rate too (spec §3 "fallback to RI rates, noted"). */
async function getPricingRates(group) {
  if (group.instanceFamily === "RDS") {
    return {
      onDemand: null,
      ri1yr: null,
      ri3yr: null,
      sp1yr: null,
      sp3yr: null,
      note: "RDS instance — Savings Plans don't cover RDS, and this Pricing API call is scoped to EC2, so RI pricing here needs a manual AWS RDS quote.",
    };
  }
  const { onDemandRate, oneYrRate, threeYrRate } = await getRatesForLineItem({
    instanceType: group.instanceType,
    region: group.region,
    resourceType: group.resourceType,
  });
  // Note whenever EITHER term rate is missing, not just when all three are — AWS's Pricing API
  // can return an on-demand rate while the Reserved Instance terms (No Upfront/standard or
  // convertible) aren't available for a given OS, which previously fell through silently with
  // no explanation (fixed 19 Dec — r5a.large/Windows surfaced this with no reason/notes at all).
  const note =
    oneYrRate == null || threeYrRate == null
      ? onDemandRate == null
        ? "Pricing API returned no data for this instance/region/OS combination — commitment pricing not available."
        : "Pricing API found an on-demand rate but no 1yr/3yr Reserved Instance rate for this instance/region/OS combination — commitment pricing not available."
      : null;
  return {
    onDemand: onDemandRate,
    ri1yr: oneYrRate,
    ri3yr: threeYrRate,
    sp1yr: oneYrRate, // documented proxy — see module comment above
    sp3yr: threeYrRate,
    note,
  };
}

function baseGroupFields(group) {
  return {
    groupKey: group.key,
    instanceType: group.instanceType,
    instanceFamily: group.instanceFamily,
    region: group.region,
    os: group.os,
    resourceType: group.resourceType,
    totalHours: round2(group.totalHours),
    lineItemIds: group.lineItemIds,
  };
}

function onDemandOnlyResult(group, reason, notes, review) {
  return {
    ...baseGroupFields(group),
    plan: "ON_DEMAND",
    commitQuantity: 0,
    commit1yrQuantity: 0,
    commit3yrQuantity: 0,
    odHours: round2(group.totalHours),
    blocks: group.totalHours > 0 ? [{ type: "on_demand", hours: round2(group.totalHours) }] : [],
    rates: null,
    costs: {
      onDemandCost: round2(group.totalCost),
      commitCost: 0,
      odValue: round2(group.totalCost),
      customerPays: round2(group.totalCost),
      awsCost: round2(group.totalCost),
    },
    savings: { grossDiscount: 0, customerSavings: 0, mistMargin: 0 },
    reason,
    notes: notes.filter(Boolean),
    review,
  };
}

function reasonFor(familyPlan, fullInstances, leftoverPromoted, leftoverHours, leftoverMinHours) {
  const vehicle = PLAN_PHRASE[familyPlan] || familyPlan;
  const parts = [];
  if (fullInstances > 0) {
    parts.push(`${fullInstances} full-month instance${fullInstances === 1 ? "" : "s"} committed to ${vehicle}`);
  }
  if (leftoverPromoted) {
    parts.push(`${Math.round(leftoverHours)} leftover hrs promoted to one more ${vehicle} commitment (>= ${leftoverMinHours} hrs)`);
  } else if (leftoverHours > 0) {
    parts.push(`${Math.round(leftoverHours)} leftover hrs kept On-Demand (< ${leftoverMinHours} hrs)`);
  }
  return parts.join("; ") || null;
}

/**
 * One group (instanceType/region/OS) -> one recommendation line, per spec §3.
 * @param {object} group
 * @param {number} monthHours
 * @param {object} settings resolved settings (0-100 percentages)
 * @param {object} rates { onDemand, ri1yr, ri3yr, sp1yr, sp3yr, note }
 */
function computeGroupRecommendation(group, monthHours, settings, rates) {
  const familyPlan = familyPlanFor(group.instanceFamily);
  const billedRate = group.totalHours > 0 ? group.totalCost / group.totalHours : 0;

  // Accelerator families never commit, regardless of hours — always On-Demand, flagged for review.
  if (familyPlan === "ON_DEMAND_REVIEW") {
    return onDemandOnlyResult(
      group,
      "GPU/accelerator family — usage is too variable to commit; kept On-Demand for manual review.",
      [],
      true
    );
  }

  const fullInstances = Math.floor(group.totalHours / monthHours);
  const leftoverHours = round2(group.totalHours - fullInstances * monthHours);
  const leftoverPromoted = leftoverHours >= settings.leftoverMinHours;
  const commitQuantity = fullInstances + (leftoverPromoted ? 1 : 0);
  const odHoursIfOnDemand = leftoverPromoted ? 0 : leftoverHours;

  if (commitQuantity === 0) {
    const note = odHoursIfOnDemand > 0 ? `${Math.round(odHoursIfOnDemand)} hrs/mo (< ${settings.leftoverMinHours}) — kept On-Demand.` : null;
    return onDemandOnlyResult(group, note, [], false);
  }

  const rate1yr = familyPlan === "SAVINGS_PLAN" ? rates.sp1yr : rates.ri1yr;
  const rate3yr = familyPlan === "SAVINGS_PLAN" ? rates.sp3yr : rates.ri3yr;

  if (rate1yr == null || rate3yr == null) {
    return onDemandOnlyResult(group, null, [rates.note], true);
  }

  const split1yrFrac = settings.split1yrPct / 100;
  const split3yrFrac = settings.split3yrPct / 100;
  const blendedRate = split1yrFrac * rate1yr + split3yrFrac * rate3yr;
  const commitCost = commitQuantity * monthHours * blendedRate;
  const odValue = commitQuantity * monthHours * billedRate; // hours this commitment replaces, at the billed rate
  const grossDiscount = odValue - commitCost;

  if (grossDiscount <= 0) {
    return onDemandOnlyResult(
      group,
      "Committing would cost more than staying On-Demand at this bill's rate — kept On-Demand.",
      [],
      false
    );
  }

  const passThroughFrac = settings.passThroughPct / 100;
  const customerSavings = grossDiscount * passThroughFrac;
  const mistMargin = grossDiscount - customerSavings;

  const blocks = [];
  for (let i = 0; i < fullInstances; i++) blocks.push({ type: "full", hours: monthHours });
  if (leftoverPromoted) blocks.push({ type: "leftover_promoted", hours: leftoverHours, billedAsHours: monthHours });
  else if (leftoverHours > 0) blocks.push({ type: "leftover_on_demand", hours: leftoverHours });

  const rateDriftPct =
    rates.onDemand != null && billedRate > 0 ? ((rates.onDemand - billedRate) / billedRate) * 100 : null;
  const driftNote =
    rateDriftPct != null && Math.abs(rateDriftPct) >= 1
      ? `AWS's current on-demand rate is ${Math.abs(rateDriftPct).toFixed(1)}% ${rateDriftPct > 0 ? "up" : "down"} from this bill's rate — current-cost figures here still use the bill's own rate, not the live one.`
      : null;

  return {
    ...baseGroupFields(group),
    plan: familyPlan,
    commitQuantity,
    commit1yrQuantity: round2(commitQuantity * split1yrFrac),
    commit3yrQuantity: round2(commitQuantity * split3yrFrac),
    odHours: round2(odHoursIfOnDemand),
    blocks,
    rates: { onDemand: round2(billedRate), ri1yr: rates.ri1yr, ri3yr: rates.ri3yr, sp1yr: rates.sp1yr, sp3yr: rates.sp3yr },
    costs: {
      onDemandCost: round2(group.totalCost),
      commitCost: round2(commitCost),
      odValue: round2(odValue),
      customerPays: round2(group.totalCost - customerSavings),
      awsCost: round2(group.totalCost - grossDiscount),
    },
    savings: {
      grossDiscount: round2(grossDiscount),
      customerSavings: round2(customerSavings),
      mistMargin: round2(mistMargin),
    },
    reason: reasonFor(familyPlan, fullInstances, leftoverPromoted, leftoverHours, settings.leftoverMinHours),
    notes: [driftNote].filter(Boolean),
    review: false,
  };
}

/**
 * @param {string} reportId
 * @param {object} [overrides] Per-report overrides — workloadPct, passThroughPct, split1yrPct,
 *   leftoverMinHours, hoursBasis. Anything omitted falls back to the workspace Settings page
 *   (workloadPct only) or the hardcoded DEFAULT_SETTINGS above.
 */
export async function generateRecommendation(reportId, overrides = {}) {
  const globalSettings = await reportsRepository.getSettings();
  const settings = resolveSettings(globalSettings, overrides);

  const report = await reportsRepository.getReportById(reportId);
  if (!report) throw new Error(`Report ${reportId} not found`);

  const [yearStr, monthStr] = String(report.billingMonth || "").split("-");
  const billingYear = Number(yearStr) || new Date().getFullYear();
  const billingMonthNum = Number(monthStr) || 1;
  const monthHours = monthHoursFor(billingYear, billingMonthNum, settings.hoursBasis);

  const lineItems = await reportsRepository.getLineItemsForReport(reportId);
  const computeItems = lineItems.filter((li) => li.category === "compute" && li.instanceType);
  const groups = groupComputeItems(computeItems);

  const items = [];
  let idx = 0;
  for (const group of groups) {
    idx += 1;
    console.log(`[recommend ${reportId}] pricing ${idx}/${groups.length}: ${group.instanceType} (${group.os}) in ${group.region}`);
    const rates = await getPricingRates(group);
    const result = computeGroupRecommendation(group, monthHours, settings, rates);
    items.push({ ...result, remarks: [result.reason, ...(result.notes || [])].filter(Boolean).join(" ") || null });
  }

  // Portfolio totals (spec §4).
  const totalOnDemand = items.reduce((sum, i) => sum + i.costs.onDemandCost, 0);
  const totalOdValueCommitted = items.reduce((sum, i) => sum + (i.commitQuantity > 0 ? i.costs.odValue : 0), 0);
  const totalCustomerSavings = items.reduce((sum, i) => sum + i.savings.customerSavings, 0);
  const totalMistMargin = items.reduce((sum, i) => sum + i.savings.mistMargin, 0);
  const totalCustomerPays = items.reduce((sum, i) => sum + i.costs.customerPays, 0);

  const coveragePct = totalOnDemand > 0 ? (totalOdValueCommitted / totalOnDemand) * 100 : 0;
  // Asymmetric per spec §4: only going OVER the cap is penalised, there's no "too low" flag.
  let coverageStatus = "green";
  if (coveragePct > settings.workloadCapPct + settings.amberBandPct) coverageStatus = "red";
  else if (coveragePct > settings.workloadCapPct) coverageStatus = "amber";

  const mistMarginPct = totalCustomerPays > 0 ? (totalMistMargin / totalCustomerPays) * 100 : 0;
  const splitSumsTo100 = Math.round(settings.split1yrPct + settings.split3yrPct) === 100;
  const requiresAdminApproval =
    coverageStatus !== "green" || mistMarginPct < settings.minMarginPct || !isReportConfigDefault(settings) || !splitSumsTo100;

  const annualFactor = monthHours > 0 ? 8760 / monthHours : 12;

  const summary = {
    // Fields older UI bits still read directly.
    workloadPct: settings.workloadCapPct,
    committedPct: round2(coveragePct),
    coverageStatus,
    requiresAdminApproval,
    createdBy: report.uploadedBy,

    // Full resolved config + the default it's compared against, stored together for audit
    // (spec §7 rule 3 — "store both the default config and the modified config").
    config: settings,
    defaultConfig: DEFAULT_SETTINGS,

    passThroughPct: settings.passThroughPct,
    split1yrPct: settings.split1yrPct,
    split3yrPct: settings.split3yrPct,
    leftoverMinHours: settings.leftoverMinHours,
    hoursBasis: settings.hoursBasis,
    monthHours,
    annualFactor,
    billingYear,
    billingMonthNum,

    totalCustomerSavings: round2(totalCustomerSavings),
    totalMistMargin: round2(totalMistMargin),
    mistMarginPct: round2(mistMarginPct),
  };

  return reportsRepository.saveRecommendation(reportId, { summary, items });
}
