import { useEffect, useState } from "react";
import { recomputeRecommendation } from "../api/client.js";

// Vehicle is decided by usage hours (Rule 1, 18 Dec), term by growth trajectory (Rule 2) —
// these labels describe the vehicle/reason only; the Recommended Plan column + remarks carry
// the actual term. The tmc_pooled/r_separate/r_sp_safety/g_evaluate entries are kept so older
// stored reports from the superseded 17 Dec family-based rule still render a readable label.
const STRATEGY_LABEL = {
  low_usage_od: "Low Usage (<500 hrs/mo) — Kept On-Demand",
  usage_sp: "Moderate Usage (500-700 hrs/mo) — Savings Plan",
  usage_ri: "High Usage (>=700 hrs/mo) — Reserved Instance",
  rds_ri: "RDS — Reserved Instance (manual quote pending)",
  tmc_pooled: "T/M/C — Pooled Savings Plan",
  r_separate: "R Family — Reserved Instance",
  r_sp_safety: "R Family — Savings Plan (moderate usage, safety)",
  g_evaluate: "G Family (GPU) — Evaluate / On-Demand",
};

const CATEGORY_LABEL = {
  storage: "Storage",
  network: "Network & Transfer",
  management: "Management",
  security: "Security",
  other: "Other",
};

const RESOURCE_TYPE_LABEL = {
  "ec2-linux": "EC2 — Linux",
  "ec2-windows": "EC2 — Windows",
  "ec2-windows-sql": "EC2 — Windows + SQL Server",
  rds: "RDS",
};

const FAMILY_LABEL = {
  T: "T family",
  M: "M family",
  C: "C family",
  R: "R family",
  G: "G family (GPU)",
  RDS: "RDS",
};

// A compute instance running fewer hours than this (out of ~720-744 in a full month) gets
// flagged on the Anomalies tab — the one signal derivable from a single month's bill without
// AWS Cost Anomaly Detection or a prior month to compare against (neither is wired up yet).
const PARTIAL_MONTH_HOURS_THRESHOLD = 360;

function money(n) {
  if (n == null) return "—";
  return `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const TABS = [
  { id: "summary", label: "Consolidated Summary" },
  { id: "pricing", label: "Pricing Table" },
  { id: "savings", label: "Cost & Savings" },
  { id: "region", label: "Region-Wise" },
  { id: "additional", label: "Additional Recommendations" },
];

export default function ReportView({ reportId, report, lineItems, recommendation, onRecommendationUpdated }) {
  const [tab, setTab] = useState("summary");

  if (!recommendation) {
    return <div className="empty-state">Parsed, but no recommendation was computed — this shouldn't happen; check the server logs.</div>;
  }

  const data = buildReportData(lineItems, recommendation, report);

  return (
    <>
      <div className="tabs-bar no-print">
        {TABS.map((t) => (
          <button key={t.id} className={`tab-btn ${tab === t.id ? "active" : ""}`} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      {/* Every tab stays mounted — hidden on screen via CSS, all shown (stacked) when printing
          to PDF via the "Generate Report" button, same pattern used for the earlier static
          report export. */}
      <div className={`print-panel ${tab === "summary" ? "active" : ""}`}>
        <div className="print-section-title">Consolidated Summary</div>
        <SummaryTab data={data} reportId={reportId} onRecommendationUpdated={onRecommendationUpdated} />
      </div>
      <div className={`print-panel ${tab === "pricing" ? "active" : ""}`}>
        <div className="print-section-title">Pricing Table</div>
        <PricingTab data={data} reportId={reportId} onRecommendationUpdated={onRecommendationUpdated} />
      </div>
      <div className={`print-panel ${tab === "savings" ? "active" : ""}`}>
        <div className="print-section-title">Cost &amp; Savings</div>
        <SavingsTab data={data} />
      </div>
      <div className={`print-panel ${tab === "region" ? "active" : ""}`}>
        <div className="print-section-title">Region-Wise</div>
        <RegionTab data={data} />
      </div>
      <div className={`print-panel ${tab === "additional" ? "active" : ""}`}>
        <div className="print-section-title">Additional Recommendations</div>
        <AdditionalRecommendationsTab data={data} />
      </div>
    </>
  );
}

/** All derived numbers, computed once and shared across tabs. Plain function, not a hook. */
function buildReportData(lineItems, recommendation, report) {
  const itemsById = new Map((recommendation.items || []).map((i) => [i.billLineItemId, i]));
  const computeRows = lineItems
    .filter((li) => li.category === "compute")
    .map((li) => ({ li, rec: itemsById.get(li.id) }))
    .filter((row) => row.rec);

  const totalComputeOnDemand = computeRows.reduce((sum, { rec }) => sum + Number(rec.onDemandCost || 0), 0);
  const totalComputeSavings = computeRows.reduce((sum, { rec }) => sum + Number(rec.projectedSavings || 0), 0);
  const computeSavingsPct = totalComputeOnDemand > 0 ? (totalComputeSavings / totalComputeOnDemand) * 100 : 0;

  const familyGroups = {};
  for (const { rec } of computeRows) {
    const key = rec.familyGroupStrategy;
    familyGroups[key] ??= { count: 0, onDemand: 0, savings: 0 };
    familyGroups[key].count += 1;
    familyGroups[key].onDemand += Number(rec.onDemandCost || 0);
    familyGroups[key].savings += Number(rec.projectedSavings || 0);
  }

  const resourceTypeGroups = {};
  for (const { li, rec } of computeRows) {
    const key = li.resourceType;
    resourceTypeGroups[key] ??= { count: 0, onDemand: 0, savings: 0, rows: [] };
    resourceTypeGroups[key].count += 1;
    resourceTypeGroups[key].onDemand += Number(rec.onDemandCost || 0);
    resourceTypeGroups[key].savings += Number(rec.projectedSavings || 0);
    resourceTypeGroups[key].rows.push({ li, rec });
  }

  const nonComputeItems = lineItems.filter((li) => li.category !== "compute");
  const nonComputeByCategory = {};
  for (const li of nonComputeItems) {
    const key = li.category || "other";
    nonComputeByCategory[key] ??= { cost: 0, count: 0 };
    nonComputeByCategory[key].cost += Number(li.onDemandCost || 0);
    nonComputeByCategory[key].count += 1;
  }
  const totalNonComputeOnDemand = Object.values(nonComputeByCategory).reduce((s, g) => s + g.cost, 0);

  const totalBillOnDemand = totalComputeOnDemand + totalNonComputeOnDemand;

  const regionGroups = {};
  for (const li of lineItems) {
    const key = li.region || "Unspecified";
    regionGroups[key] ??= { total: 0, compute: 0, nonCompute: 0 };
    regionGroups[key].total += Number(li.onDemandCost || 0);
    if (li.category === "compute") regionGroups[key].compute += Number(li.onDemandCost || 0);
    else regionGroups[key].nonCompute += Number(li.onDemandCost || 0);
  }

  const partialMonthInstances = computeRows.filter(
    ({ li }) => Number(li.usageQuantity || 0) > 0 && Number(li.usageQuantity) < PARTIAL_MONTH_HOURS_THRESHOLD
  );

  return {
    computeRows,
    totalComputeOnDemand,
    totalComputeSavings,
    computeSavingsPct,
    familyGroups,
    resourceTypeGroups,
    nonComputeItems,
    nonComputeByCategory,
    totalNonComputeOnDemand,
    totalBillOnDemand,
    regionGroups,
    partialMonthInstances,
    recommendation,
    report,
  };
}

// Editable 1yr/3yr customer discount pass-through % — shared between the Consolidated Summary
// and Pricing Table tabs so a salesperson can adjust it from either place; both recompute the
// same server-side recommendation via POST /api/reports/:id/recommendation.
function DiscountControl({ reportId, oneYrSplitPct, threeYrSplitPct, onRecommendationUpdated }) {
  const [oneYrInput, setOneYrInput] = useState(oneYrSplitPct);
  const [threeYrInput, setThreeYrInput] = useState(threeYrSplitPct);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState(null);

  // Keep the inputs in sync if the other tab (or a settings change) updated the recommendation.
  useEffect(() => {
    setOneYrInput(oneYrSplitPct);
    setThreeYrInput(threeYrSplitPct);
  }, [oneYrSplitPct, threeYrSplitPct]);

  async function apply() {
    setApplying(true);
    setApplyError(null);
    try {
      const updated = await recomputeRecommendation(reportId, {
        oneYrSplitPct: Number(oneYrInput),
        threeYrSplitPct: Number(threeYrInput),
      });
      onRecommendationUpdated(updated);
    } catch (err) {
      setApplyError(err.message);
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="discount-control no-print">
      <div className="field">
        <span>1-Yr customer discount %</span>
        <input type="number" min="0" max="100" value={oneYrInput} onChange={(e) => setOneYrInput(e.target.value)} />
      </div>
      <div className="field">
        <span>3-Yr customer discount %</span>
        <input type="number" min="0" max="100" value={threeYrInput} onChange={(e) => setThreeYrInput(e.target.value)} />
      </div>
      <button className="btn btn-p" onClick={apply} disabled={applying}>
        {applying ? "Applying…" : "Apply"}
      </button>
      {applyError && (
        <span className="form-error" style={{ marginLeft: 8 }}>
          {applyError}
        </span>
      )}
    </div>
  );
}

// RI/SP coverage flag — green within ±2 points of the Settings-page target, amber 2-10 points
// away (either direction), red beyond that (admin approval, Phase 2). Internal-only, so it's
// hidden from the printed customer PDF.
//
// Fixed band widths, kept in sync with GREEN_BAND_PCT/AMBER_BAND_PCT in recommendationEngine.js
// — only the target % is settings-driven, these widths are not.
const COVERAGE_GREEN_BAND_PCT = 2;
const COVERAGE_AMBER_BAND_PCT = 10;

function coverageStatusFor(committedPct, workloadPct) {
  if (committedPct == null || workloadPct == null) return null;
  const diff = Math.abs(committedPct - workloadPct);
  if (diff > COVERAGE_AMBER_BAND_PCT) return "red";
  if (diff > COVERAGE_GREEN_BAND_PCT) return "amber";
  return "green";
}

function CoverageBadge({ committedPct, workloadPct, label }) {
  const coverageStatus = coverageStatusFor(committedPct, workloadPct);
  if (!coverageStatus) return null;

  const diff = committedPct - workloadPct;
  const direction = diff === 0 ? "at" : diff > 0 ? "above" : "below";
  const statusText =
    coverageStatus === "green"
      ? "Within target"
      : `${Math.abs(diff).toFixed(1)} points ${direction} target — flagged for admin approval`;

  return (
    <div className={`coverage-badge ${coverageStatus} no-print`}>
      <span className="coverage-dot" />
      {label || "RI/SP coverage"}: {Number(committedPct).toFixed(1)}% — {statusText}
    </div>
  );
}

// ---------- Tab 1: Consolidated Summary ----------
function SummaryTab({ data, reportId, onRecommendationUpdated }) {
  const { totalComputeOnDemand, totalComputeSavings, computeSavingsPct, familyGroups, recommendation } = data;
  const { oneYrSplitPct, threeYrSplitPct } = recommendation;

  return (
    <>
      <div className="disc-banner">
        <Stat label="Current Compute Cost" value={money(totalComputeOnDemand)} />
        <div className="disc-divider" />
        <Stat label="Net Customer Savings" value={money(totalComputeSavings)} highlight />
        <div className="disc-divider" />
        <Stat label="Blended Discount" value={`${computeSavingsPct.toFixed(1)}%`} highlight="gold" />
      </div>

      <DiscountControl
        reportId={reportId}
        oneYrSplitPct={oneYrSplitPct}
        threeYrSplitPct={threeYrSplitPct}
        onRecommendationUpdated={onRecommendationUpdated}
      />
      <CoverageBadge committedPct={recommendation.committedPct} workloadPct={recommendation.workloadPct} />

      <div className="sh">Instance Family Commitment Strategy</div>
      <div className="fg">
        {Object.entries(familyGroups).map(([key, g]) => (
          <div className="fc f1" key={key}>
            <div className="fn">{STRATEGY_LABEL[key] || key}</div>
            <div className="fv">{money(g.onDemand)}</div>
            <div className="fd">
              {g.count} instance{g.count === 1 ? "" : "s"} &middot; <strong>Savings: {money(g.savings)}/mo</strong>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------- Tab 2: Pricing Table ----------
// Column set per the PLB requirements doc (Section 3.A): instance details, OD/1yr/3yr
// pricing, current commitment, the recommended plan as a clickable 3-way toggle (default
// highlighted), net customer savings, remarks. The 1yr/3yr customer discount % is editable
// here and recomputes server-side — it's the pass-through rate a salesperson controls, not a
// fixed constant.
function PricingTab({ data, reportId, onRecommendationUpdated }) {
  const resourceTypes = Object.keys(data.resourceTypeGroups);
  const [subTab, setSubTab] = useState("all");
  // Per-row plan override from clicking a toggle button — local preview only, not yet saved
  // to the server (persisting edits + audit trail is FR-5/FR-9, Phase 1.5).
  const [overrides, setOverrides] = useState({});

  const { oneYrSplitPct, threeYrSplitPct } = data.recommendation;

  const rowsToShow = subTab === "all" ? data.computeRows : data.resourceTypeGroups[subTab]?.rows || [];

  function computeRowFigures({ li, rec }) {
    const selectedPlan = overrides[li.id] ?? rec.recommendedPlan;
    const onDemandCost = Number(rec.onDemandCost) || 0;
    const oneYrCost = rec.oneYrCost != null ? Number(rec.oneYrCost) : null;
    const threeYrCost = rec.threeYrCost != null ? Number(rec.threeYrCost) : null;

    let netCustomerSavings = 0; // pass-through % of the selected plan's full term cost
    if (selectedPlan === "1yr" && oneYrCost != null) {
      netCustomerSavings = (oneYrSplitPct / 100) * oneYrCost;
    } else if (selectedPlan === "3yr" && threeYrCost != null) {
      netCustomerSavings = (threeYrSplitPct / 100) * threeYrCost;
    }

    return { selectedPlan, onDemandCost, oneYrCost, threeYrCost, netCustomerSavings };
  }

  // Machine count per instance family, for whatever's currently displayed (respects the
  // sub-tab filter above, same scope as the "N instances" badge on the table title below).
  const familyCounts = {};
  for (const { li } of rowsToShow) {
    const key = li.instanceFamily || "Other";
    familyCounts[key] = (familyCounts[key] || 0) + 1;
  }

  const computedRows = rowsToShow.map((row) => ({ ...row, figures: computeRowFigures(row) }));
  const totals = computedRows.reduce(
    (acc, { figures }) => ({
      onDemand: acc.onDemand + figures.onDemandCost,
      net: acc.net + figures.netCustomerSavings,
    }),
    { onDemand: 0, net: 0 }
  );
  const customerDiscountPct = totals.onDemand > 0 ? (totals.net / totals.onDemand) * 100 : 0;

  // RI/SP coverage, recomputed live from whatever plan is currently selected on each row
  // (including un-applied toggle overrides) — a preview of what coverage would be if these
  // selections were saved, independent of the sub-tab filter above (coverage is a portfolio
  // metric, same definition the server uses for the Summary tab's badge).
  const portfolioFigures = data.computeRows.map((row) => computeRowFigures(row));
  const portfolioOnDemand = portfolioFigures.reduce((sum, f) => sum + f.onDemandCost, 0);
  const portfolioCommitted = portfolioFigures
    .filter((f) => f.selectedPlan === "1yr" || f.selectedPlan === "3yr")
    .reduce((sum, f) => sum + f.onDemandCost, 0);
  const liveCommittedPct = portfolioOnDemand > 0 ? (portfolioCommitted / portfolioOnDemand) * 100 : 0;

  return (
    <>
      <div className="subtabs no-print">
        <button className={`subtab-btn ${subTab === "all" ? "active" : ""}`} onClick={() => setSubTab("all")}>
          Consolidated
        </button>
        {resourceTypes.map((rt) => (
          <button key={rt} className={`subtab-btn ${subTab === rt ? "active" : ""}`} onClick={() => setSubTab(rt)}>
            {RESOURCE_TYPE_LABEL[rt] || rt} ({data.resourceTypeGroups[rt].count})
          </button>
        ))}
      </div>

      <DiscountControl
        reportId={reportId}
        oneYrSplitPct={oneYrSplitPct}
        threeYrSplitPct={threeYrSplitPct}
        onRecommendationUpdated={(updated) => {
          onRecommendationUpdated(updated);
          setOverrides({}); // plan-toggle previews were based on the old percentages, reset them
        }}
      />

      <div className="disc-banner">
        <Stat label="Customer Discount %" value={`${customerDiscountPct.toFixed(1)}%`} highlight="gold" />
        <div className="disc-divider" />
        <Stat label="Total Customer Savings" value={money(totals.net)} highlight />
        <div className="disc-divider" />
        <Stat label="Bill Before" value={money(totals.onDemand)} small />
        <div className="disc-divider" />
        <Stat label="Bill After" value={money(totals.onDemand - totals.net)} small />
      </div>

      <CoverageBadge
        committedPct={liveCommittedPct}
        workloadPct={data.recommendation.workloadPct}
        label="RI/SP coverage — updates as you change Recommended Plan below"
      />

      <div className="family-counts">
        {Object.entries(familyCounts).map(([family, count]) => (
          <span className="pill pill-b" key={family}>
            {FAMILY_LABEL[family] || family}: {count} machine{count === 1 ? "" : "s"}
          </span>
        ))}
      </div>

      <div className="tw">
        <div className="tt">
          Compute Pricing Table <span className="bg">{rowsToShow.length} instances</span>
        </div>
        <table>
          <thead>
            <tr>
              <th>Instance</th>
              <th>Family</th>
              <th>Region</th>
              <th>Hours</th>
              <th>On-Demand</th>
              <th>1-Yr RI/SP</th>
              <th>3-Yr RI/SP</th>
              <th>Current Commitment</th>
              <th>Recommended Plan</th>
              <th>Net Customer Savings</th>
              <th>Remarks</th>
            </tr>
          </thead>
          <tbody>
            {computedRows.map(({ li, rec, figures }) => (
              <tr key={li.id}>
                <td className="i">{li.instanceType}</td>
                <td>{li.instanceFamily}</td>
                <td className="rm">{li.region}</td>
                <td>{Number(li.usageQuantity).toLocaleString()}</td>
                <td>{money(figures.onDemandCost)}</td>
                <td className="rm">{money(figures.oneYrCost)}</td>
                <td className="rm">{money(figures.threeYrCost)}</td>
                <td className="rm">None</td>
                <td>
                  <PlanToggle
                    selected={figures.selectedPlan}
                    defaultPlan={rec.recommendedPlan}
                    onChange={(plan) => setOverrides((prev) => ({ ...prev, [li.id]: plan }))}
                  />
                </td>
                <td className="s">{money(figures.netCustomerSavings)}</td>
                <td className="rm">{rec.remarks}</td>
              </tr>
            ))}
            <tr className="tot">
              <td className="i" colSpan={4}>
                TOTAL
              </td>
              <td>{money(totals.onDemand)}</td>
              <td colSpan={4}></td>
              <td className="s">{money(totals.net)}</td>
              <td></td>
            </tr>
          </tbody>
        </table>
      </div>
    </>
  );
}

const PLAN_OPTIONS = [
  { id: "on_demand", label: "OD" },
  { id: "1yr", label: "1Y" },
  { id: "3yr", label: "3Y" },
];

function PlanToggle({ selected, defaultPlan, onChange }) {
  return (
    <div className="plan-toggle">
      {PLAN_OPTIONS.map((opt) => (
        <button
          key={opt.id}
          className={`plan-btn ${selected === opt.id ? "active" : ""} ${opt.id === defaultPlan ? "is-default" : ""}`}
          onClick={() => onChange(opt.id)}
          title={opt.id === defaultPlan ? "System-recommended plan" : undefined}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

// ---------- Tab 3: Cost & Savings ----------
function SavingsTab({ data }) {
  const { totalBillOnDemand, totalComputeOnDemand, totalNonComputeOnDemand, totalComputeSavings, computeSavingsPct, report } = data;
  const projectedBill = totalBillOnDemand - totalComputeSavings; // non-compute savings not computed yet (Bedrock pending)
  const annualSavings = totalComputeSavings * 12;

  // Pre-tax (the figure savings % are computed against — tax itself is never discounted) vs
  // post-tax (what the customer actually pays) — read straight off the bill's own summary page
  // (see billParserService.extractBillTotals). Null on older reports parsed before this field
  // existed; shown as "—" rather than guessed.
  const totalPretax = report?.totalPretax ?? null;
  const totalInclTax = report?.totalInclTax ?? null;
  const taxRatePct = totalPretax && totalInclTax ? ((totalInclTax - totalPretax) / totalPretax) * 100 : null;
  const projectedBillPostTax = taxRatePct != null ? projectedBill * (1 + taxRatePct / 100) : null;

  return (
    <>
      <div className="tw">
        <div className="tt">Cost &amp; Savings Summary</div>
        <table>
          <tbody>
            <tr>
              <td className="i">Current Bill</td>
              <td>{money(totalBillOnDemand)}</td>
            </tr>
            <tr>
              <td className="rm" style={{ paddingLeft: 28 }}>
                Compute
              </td>
              <td>{money(totalComputeOnDemand)}</td>
            </tr>
            <tr>
              <td className="rm" style={{ paddingLeft: 28 }}>
                Non-Compute
              </td>
              <td>{money(totalNonComputeOnDemand)}</td>
            </tr>
            <tr>
              <td className="i">RI/SP Savings (Compute)</td>
              <td className="s">– {money(totalComputeSavings)}</td>
            </tr>
            <tr>
              <td className="i">Non-Compute Savings</td>
              <td className="rm">Pending — needs the Bedrock integration (not built yet)</td>
            </tr>
            <tr className="tot">
              <td className="i">Projected Bill (compute optimised only)</td>
              <td className="s">{money(projectedBill)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="tw" style={{ marginTop: 16 }}>
        <div className="tt">Pre-Tax / Post-Tax (from this bill's own summary)</div>
        <table>
          <tbody>
            <tr>
              <td className="i">Current Bill — Pre-Tax (discount-eligible)</td>
              <td>{totalPretax != null ? money(totalPretax) : "—"}</td>
            </tr>
            <tr>
              <td className="i">Current Bill — Post-Tax (amount due)</td>
              <td>{totalInclTax != null ? money(totalInclTax) : "—"}</td>
            </tr>
            <tr className="tot">
              <td className="i">Projected Bill After Savings — Post-Tax</td>
              <td className="s">{projectedBillPostTax != null ? money(projectedBillPostTax) : "—"}</td>
            </tr>
          </tbody>
        </table>
        {totalPretax == null && (
          <div className="rm" style={{ padding: "0 20px 16px" }}>
            Not available for this report — re-parse (Retry) to pick up the bill's pre-tax/post-tax totals.
          </div>
        )}
      </div>

      <div className="sc sc3" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginTop: 16 }}>
        <div className="fc f1">
          <div className="fn">Annual Compute Savings</div>
          <div className="fv">{money(annualSavings)}</div>
          <div className="fd">Projected monthly savings &times; 12</div>
        </div>
        <div className="fc f1">
          <div className="fn">Compute Discount</div>
          <div className="fv">{computeSavingsPct.toFixed(1)}%</div>
          <div className="fd">On compute spend only</div>
        </div>
        <div className="fc f1">
          <div className="fn">Blended Bill Discount</div>
          <div className="fv">{totalBillOnDemand > 0 ? ((totalComputeSavings / totalBillOnDemand) * 100).toFixed(1) : "0.0"}%</div>
          <div className="fd">On total bill (compute savings only — non-compute pending)</div>
        </div>
      </div>
    </>
  );
}

// ---------- Tab 4: Region-Wise ----------
function RegionTab({ data }) {
  // Drop regions with a zero (or sub-cent) total — a bill's region headers include dozens of
  // free-tier/zero-cost cross-region data-transfer destinations that aren't meaningful here.
  const regions = Object.entries(data.regionGroups)
    .filter(([, g]) => g.total >= 0.01)
    .sort((a, b) => b[1].total - a[1].total);
  const grandTotal = regions.reduce((s, [, g]) => s + g.total, 0);

  return (
    <div className="tw">
      <div className="tt">Region-Wise Breakdown</div>
      <table>
        <thead>
          <tr>
            <th>Region</th>
            <th>Compute</th>
            <th>Non-Compute</th>
            <th>Total</th>
            <th>% of Bill</th>
          </tr>
        </thead>
        <tbody>
          {regions.map(([region, g]) => (
            <tr key={region}>
              <td className="i">{region}</td>
              <td>{money(g.compute)}</td>
              <td>{money(g.nonCompute)}</td>
              <td>{money(g.total)}</td>
              <td>{grandTotal > 0 ? ((g.total / grandTotal) * 100).toFixed(1) : "0.0"}%</td>
            </tr>
          ))}
          <tr className="tot">
            <td className="i">TOTAL</td>
            <td>{money(regions.reduce((s, [, g]) => s + g.compute, 0))}</td>
            <td>{money(regions.reduce((s, [, g]) => s + g.nonCompute, 0))}</td>
            <td>{money(grandTotal)}</td>
            <td>100%</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

// ---------- Tab 5: Additional Recommendations (non-compute costs + anomalies/alerts, combined) ----------
function AdditionalRecommendationsTab({ data }) {
  return (
    <>
      <div className="sh">Non-Compute Recommendations</div>
      <NonComputeTab data={data} />

      <div className="sh" style={{ marginTop: 28 }}>
        Anomalies &amp; Alerts
      </div>
      <AnomaliesTab data={data} />
    </>
  );
}

function NonComputeTab({ data }) {
  const categories = Object.entries(data.nonComputeByCategory).sort((a, b) => b[1].cost - a[1].cost);

  return (
    <>
      <div className="alert no-print">
        <div className="alert-text">
          <strong>Bedrock integration not built yet.</strong> The costs below are real, parsed from the bill.
          Prioritised savings recommendations for these categories (the way the compute tab has) will appear here
          once the AWS Bedrock step is wired in — see the roadmap in <code>app-spec/HANDOVER.md</code>.
        </div>
      </div>
      <div className="tw">
        <div className="tt">
          Non-Compute Costs by Category <span className="bg">{data.nonComputeItems.length} line items</span>
        </div>
        <table>
          <thead>
            <tr>
              <th>Category</th>
              <th>Line Items</th>
              <th>Current Cost</th>
            </tr>
          </thead>
          <tbody>
            {categories.map(([cat, g]) => (
              <tr key={cat}>
                <td className="i">{CATEGORY_LABEL[cat] || cat}</td>
                <td>{g.count}</td>
                <td>{money(g.cost)}</td>
              </tr>
            ))}
            <tr className="tot">
              <td className="i">TOTAL</td>
              <td>{data.nonComputeItems.length}</td>
              <td>{money(data.totalNonComputeOnDemand)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </>
  );
}

function AnomaliesTab({ data }) {
  return (
    <>
      <div className="alert no-print">
        <div className="alert-text">
          <strong>Limited to what one month's bill can show.</strong> Month-over-month spend spikes and idle-resource
          detection need AWS Cost Anomaly Detection and/or Trusted Advisor, neither of which is integrated yet. The
          one thing derivable from a single bill is below: instances billed for well under a full month's hours,
          which can mean a resource was started/stopped mid-month, or is newly provisioned/being decommissioned —
          worth a quick check with the customer either way.
        </div>
      </div>

      {data.partialMonthInstances.length === 0 ? (
        <div className="empty-state">No partial-month compute usage detected in this bill.</div>
      ) : (
        <div className="tw">
          <div className="tt">
            Partial-Month Usage <span className="bg">{data.partialMonthInstances.length} instances</span>
          </div>
          <table>
            <thead>
              <tr>
                <th>Instance</th>
                <th>Region</th>
                <th>Hours Billed</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {data.partialMonthInstances.map(({ li, rec }) => (
                <tr key={li.id}>
                  <td className="i">{li.instanceType}</td>
                  <td className="rm">{li.region}</td>
                  <td>{Number(li.usageQuantity).toLocaleString()} hrs</td>
                  <td>{money(rec.onDemandCost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Stat({ label, value, highlight, small }) {
  return (
    <div className="disc-main">
      <div className="disc-label">{label}</div>
      <div className={`disc-value ${highlight === "gold" ? "gold" : highlight ? "green" : ""} ${small ? "sm" : ""}`}>
        {value}
      </div>
    </div>
  );
}
