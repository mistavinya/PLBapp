import { useEffect, useState } from "react";
import { Info } from "lucide-react";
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

// Per-row figures for the selected plan. Shared by the Pricing Table and the Consolidated
// Summary so both always agree. `overrides` maps line-item id -> plan picked with the OD/1Y/3Y
// toggle (page-only preview, never saved to the server).
function rowFigures({ li, rec }, overrides, oneYrSplitPct, threeYrSplitPct) {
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

// RI/SP coverage % (by on-demand $) for the plans currently selected, incl. un-saved toggles.
function liveCoveragePct(computeRows, overrides, oneYrSplitPct, threeYrSplitPct) {
  const figs = computeRows.map((row) => rowFigures(row, overrides, oneYrSplitPct, threeYrSplitPct));
  const total = figs.reduce((s, f) => s + f.onDemandCost, 0);
  const committed = figs
    .filter((f) => f.selectedPlan === "1yr" || f.selectedPlan === "3yr")
    .reduce((s, f) => s + f.onDemandCost, 0);
  return total > 0 ? (committed / total) * 100 : 0;
}

export default function ReportView({ reportId, report, lineItems, recommendation, onRecommendationUpdated }) {
  const [tab, setTab] = useState("summary");
  // Plan toggles from the Pricing Table, lifted here so the Consolidated Summary follows them.
  const [overrides, setOverrides] = useState({});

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
        <SummaryTab
          data={data}
          reportId={reportId}
          onRecommendationUpdated={(updated) => {
            onRecommendationUpdated(updated);
            setOverrides({});
          }}
          overrides={overrides}
        />
      </div>
      <div className={`print-panel ${tab === "pricing" ? "active" : ""}`}>
        <div className="print-section-title">Pricing Table</div>
        <PricingTab
          data={data}
          reportId={reportId}
          onRecommendationUpdated={onRecommendationUpdated}
          overrides={overrides}
          setOverrides={setOverrides}
        />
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

function CoverageBadge({ committedPct, workloadPct, label, prominent }) {
  const coverageStatus = coverageStatusFor(committedPct, workloadPct);
  if (!coverageStatus) return null;

  const diff = committedPct - workloadPct;
  const direction = diff === 0 ? "at" : diff > 0 ? "above" : "below";
  const statusText =
    coverageStatus === "green"
      ? "Within target"
      : `${Math.abs(diff).toFixed(1)} points ${direction} target — flagged for admin approval`;

  return (
    <div className={`coverage-badge ${coverageStatus} ${prominent ? "prominent" : ""} no-print`}>
      <span className="coverage-dot" />
      {label || "RI/SP coverage"}: {Number(committedPct).toFixed(1)}% — {statusText}
    </div>
  );
}

// Compact RI/SP coverage status for the summary card header. Same bands as CoverageBadge.
function CoveragePill({ committedPct, workloadPct }) {
  const status = coverageStatusFor(committedPct, workloadPct);
  if (!status) return null;
  const diff = committedPct - workloadPct;
  const detail =
    status === "green"
      ? "Within target"
      : `${Math.abs(diff).toFixed(1)} pts ${diff > 0 ? "above" : "below"} target`;
  return (
    <div
      className={`coverage-pill ${status} no-print`}
      title={status === "green" ? "Coverage is within target" : "Flagged for admin approval"}
    >
      <span className="coverage-dot" />
      <strong>RI/SP coverage {Number(committedPct).toFixed(1)}%</strong>
      <span>· {detail}</span>
      {status !== "green" && <span className="coverage-flag">Needs approval</span>}
    </div>
  );
}
// ---------- Post-tax from the bill's own "Taxes by service" table ----------
// report.taxByService = [{ service, postTax, preTax, tax }] parsed from the bill. A row's
// post-tax = its pre-tax x (that service's post-tax / pre-tax) from the bill. Rows whose service
// isn't in that table use the bill's overall rate (flagged as estimated); if the report has no
// taxByService at all, post-tax is unavailable (null) — never guessed.
const BILL_SERVICE_KEY = {
  EC2: "elasticcomputecloud",
  S3: "simplestorageservice",
  VPC: "virtualprivatecloud",
  "Data Transfer": "datatransfer",
  ECR: "ec2containerregistryecr",
};
const normName = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

function makeTaxCalc(report) {
  const entries = Array.isArray(report?.taxByService) ? report.taxByService : [];
  const ratios = new Map(entries.filter((e) => e.preTax > 0).map((e) => [normName(e.service), e.postTax / e.preTax]));
  const overall = report?.totalPretax && report?.totalInclTax ? report.totalInclTax / report.totalPretax : null;
  const available = ratios.size > 0;

  function postOfRow({ li, rec }) {
    const cost = Number(rec ? rec.onDemandCost : li.onDemandCost) || 0;
    if (!available) return { post: null, estimated: false };
    const label = resolveService(li).service;
    const key = (li.serviceName || "").startsWith("Amazon S3 Glacier") ? "s3glacierdeeparchive" : BILL_SERVICE_KEY[label] ?? normName(label);
    const ratio = ratios.get(key);
    if (ratio != null) return { post: cost * ratio, estimated: false };
    if (cost < 0.005) return { post: cost, estimated: false };
    if (overall != null) return { post: cost * overall, estimated: true };
    return { post: null, estimated: false };
  }
  function postOfRows(rs) {
    let post = 0;
    let estimated = false;
    for (const r of rs) {
      const x = postOfRow(r);
      if (x.post == null) return { post: null, estimated: false };
      post += x.post;
      estimated ||= x.estimated;
    }
    return { post: available ? post : null, estimated };
  }
  return { available, postOfRows };
}
// ---------- Tab 1: Consolidated Summary ----------
function SummaryTab({ data, reportId, onRecommendationUpdated, overrides }) {
  const { totalComputeOnDemand, totalNonComputeOnDemand, familyGroups, recommendation, computeRows, report } = data;
  const { oneYrSplitPct, threeYrSplitPct } = recommendation;
  const [groupBy, setGroupBy] = useState("service");
  const [serviceFilter, setServiceFilter] = useState("all");
  const [expanded, setExpanded] = useState(() => new Set());

  // Savings per row come from the same function the Pricing Table uses, including any plan
  // toggles made there (page-only), so the two tabs always agree.
  const rowSavings = (row) => rowFigures(row, overrides, oneYrSplitPct, threeYrSplitPct).netCustomerSavings;
  const computeSavings = computeRows.reduce((sum, row) => sum + rowSavings(row), 0);
  const computeSavingsPct = totalComputeOnDemand > 0 ? (computeSavings / totalComputeOnDemand) * 100 : 0;
  // Non-compute savings logic doesn't exist yet (Bedrock pending) -> counted as 0 in the totals.
  const totalBillCost = totalComputeOnDemand + totalNonComputeOnDemand;
  const netCustomerSavings = computeSavings;
  const totalDiscountPct = totalBillCost > 0 ? (netCustomerSavings / totalBillCost) * 100 : 0;
  const liveCommittedPct = liveCoveragePct(computeRows, overrides, oneYrSplitPct, threeYrSplitPct);
  const taxCalc = makeTaxCalc(report);
  const computePost = taxCalc.postOfRows(computeRows);
  const nonComputePost = taxCalc.postOfRows(data.nonComputeItems.map((li) => ({ li, rec: null })));

  const tree = buildBreakdownTree(data, groupBy, rowSavings, taxCalc);
  const visibleTree = serviceFilter === "all" ? tree : tree.filter((n) => n.key === serviceFilter);
  const computeNodes = visibleTree.filter((n) => n.isCompute);
  const otherNodes = visibleTree.filter((n) => !n.isCompute);

  function toggle(path) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  function expandAll() {
    const all = new Set();
    const walk = (nodes, prefix) =>
      nodes.forEach((n) => {
        const p = `${prefix}/${n.key}`;
        if (n.children.length) {
          all.add(p);
          walk(n.children, p);
        }
      });
    walk(visibleTree, "");
    setExpanded(all);
  }

  function renderNodes(nodes, prefix, depth) {
    return nodes.flatMap((n) => {
      const path = `${prefix}/${n.key}`;
      const open = expanded.has(path);
      const hasKids = n.children.length > 0;
      const post = n.post;
      const pct = n.cost > 0 && n.savings > 0 ? ((n.savings / n.cost) * 100).toFixed(1) + "%" : "—";
      const row = (
        <tr key={path} className={`bd-row depth-${Math.min(depth, 4)}`}>
          <td className="i" style={{ paddingLeft: 12 + depth * 22 }}>
            {hasKids ? (
              <button className="bd-toggle" onClick={() => toggle(path)} aria-label={open ? "Collapse" : "Expand"}>
                {open ? "▾" : "▸"}
              </button>
            ) : (
              <span className="bd-toggle-spacer" />
            )}
            {n.label}
          </td>
          <td>{n.machines > 0 ? n.machines : "—"}</td>
          <td>{money(n.cost)}</td>
          <td>{post != null ? money(post) : "—"}</td>
          <td className="s">{n.savings > 0 ? money(n.savings) : "—"}</td>
          <td className="s">{pct}</td>
        </tr>
      );
      return hasKids && open ? [row, ...renderNodes(n.children, path, depth + 1)] : [row];
    });
  }

  const sectionRow = (title, nodes) => {
    const cost = nodes.reduce((s, n) => s + n.cost, 0);
    const sav = nodes.reduce((s, n) => s + n.savings, 0);
    const post = nodes.some((n) => n.post == null) ? null : nodes.reduce((s, n) => s + n.post, 0);
    return (
      <tr className="bd-section">
        <td>{title}</td>
        <td>{nodes.reduce((s, n) => s + n.machines, 0) || "—"}</td>
        <td>{money(cost)}</td>
        <td>{post != null ? money(post) : "—"}</td>
        <td>{sav > 0 ? money(sav) : "—"}</td>
        <td />
      </tr>
    );
  };

  return (
    <>
      <div className="summary-card">
        <div className="sc-header">
          <div className="sc-title">Consolidated Summary</div>
          <CoveragePill committedPct={liveCommittedPct} workloadPct={recommendation.workloadPct} />
        </div>
        <div className="sc-grid sc-head">
          <div />
          <div>Cost (pre-tax)</div>
          <div>Cost (post-tax)</div>
          <div>Savings (pre-tax)</div>
          <div>Savings % (pre-tax)</div>
        </div>
        <div className="sc-grid sc-row">
          <div className="sc-name">Compute</div>
          <div className="sc-val">{money(totalComputeOnDemand)}</div>
          <div className="sc-val">{computePost.post != null ? money(computePost.post) : "—"}</div>
          <div className="sc-val green">{money(computeSavings)}</div>
          <div className="sc-val gold">{computeSavingsPct.toFixed(1)}%</div>
        </div>
        <div className="sc-grid sc-row">
          <div className="sc-name">Non-Compute</div>
          <div className="sc-val">{money(totalNonComputeOnDemand)}</div>
          <div className="sc-val">{nonComputePost.post != null ? money(nonComputePost.post) : "—"}</div>
          <div className="sc-val muted">—</div>
          <div className="sc-val muted">—</div>
        </div>
        <div className="sc-totals">
          <div>
            <div className="sc-head-label">Customer Discount % (total bill, pre-tax)</div>
            <div className="sc-val gold">{totalDiscountPct.toFixed(1)}%</div>
          </div>
          <div>
            <div className="sc-head-label">Net Customer Savings (total bill, pre-tax)</div>
            <div className="sc-val green">{money(netCustomerSavings)}</div>
          </div>
        </div>
        <div className="sc-note">Non-compute savings are pending (not computed yet), so totals include compute savings only.</div>
      </div>

      <DiscountControl
        reportId={reportId}
        oneYrSplitPct={oneYrSplitPct}
        threeYrSplitPct={threeYrSplitPct}
        onRecommendationUpdated={onRecommendationUpdated}
      />
      <div className="bd-controls no-print">
        <div className="field">
          <span>Group by</span>
          <div className="subtabs" style={{ margin: 0 }}>
            {[
              { id: "service", label: "Service" },
              { id: "region", label: "Region" },
            ].map((g) => (
              <button
                key={g.id}
                className={`subtab-btn ${groupBy === g.id ? "active" : ""}`}
                onClick={() => {
                  setGroupBy(g.id);
                  setServiceFilter("all");
                  setExpanded(new Set());
                }}
              >
                {g.label}
              </button>
            ))}
          </div>
        </div>
        <div className="field">
          <span>{groupBy === "service" ? "Service" : "Region"}</span>
          <select value={serviceFilter} onChange={(e) => setServiceFilter(e.target.value)}>
            <option value="all">{groupBy === "service" ? "All Services" : "All Regions"}</option>
            {tree.map((n) => (
              <option key={n.key} value={n.key}>
                {n.label}
              </option>
            ))}
          </select>
        </div>
        <button className="btn" onClick={expandAll}>
          Expand all
        </button>
        <button className="btn" onClick={() => setExpanded(new Set())}>
          Collapse all
        </button>
      </div>

      <div className="tw">
        <div className="tt">
          {groupBy === "service" ? "All Services" : "All Regions"} <span className="bg">{visibleTree.length}</span>
        </div>
        <div className="bd-scroll">
        <table>
          <thead>
            <tr>
              <th>{groupBy === "service" ? "Service" : "Region"}</th>
              <th>Machines</th>
              <th>Pre-tax charges</th>
              <th>Post-tax charges</th>
              <th>Savings (pre-tax)</th>
              <th>Savings %</th>
            </tr>
          </thead>
          <tbody>
            {computeNodes.length > 0 && sectionRow("COMPUTE", computeNodes)}
            {renderNodes(computeNodes, "", 0)}
            {otherNodes.length > 0 && sectionRow("OTHERS", otherNodes)}
            {renderNodes(otherNodes, "", 0)}
          </tbody>
        </table>
        </div>
        <div className="disclaimer">
          <Info size={14} />
          <span>Disclaimer: all these prices and recommendations are indicative and may vary.</span>
        </div>
        {!taxCalc.available && (
          <div className="rm no-print" style={{ padding: "0 20px 14px" }}>
            Post-tax is unavailable for this report (no “Taxes by service” data). Use Reparse to read it from the bill.
          </div>
        )}
      </div>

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
function PricingTab({ data, reportId, onRecommendationUpdated, overrides, setOverrides }) {
  const resourceTypes = Object.keys(data.resourceTypeGroups);
  const [subTab, setSubTab] = useState("all");
  // `overrides` (per-row plan from the toggle buttons) is page-only state owned by ReportView,
  // shared with the Consolidated Summary — not saved to the server (persisting edits + audit
  // trail is FR-5/FR-9, Phase 1.5).

  const { oneYrSplitPct, threeYrSplitPct } = data.recommendation;

  const rowsToShow = subTab === "all" ? data.computeRows : data.resourceTypeGroups[subTab]?.rows || [];

  const computeRowFigures = (row) => rowFigures(row, overrides, oneYrSplitPct, threeYrSplitPct);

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
  const portfolioPost = makeTaxCalc(data.report).postOfRows(data.computeRows).post;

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
  // All-compute totals for the Pricing Summary card (same figures as the Consolidated Summary),
  // independent of the sub-tab filter, which only scopes the instance table below.
  const portfolioNet = portfolioFigures.reduce((s, f) => s + f.netCustomerSavings, 0);
  const portfolioPct = portfolioOnDemand > 0 ? (portfolioNet / portfolioOnDemand) * 100 : 0;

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

      <div className="pricing-cards">
      <div className="summary-card compact">
        <div className="sc-header">
          <div className="sc-title">Pricing Summary</div>
          <CoveragePill committedPct={liveCommittedPct} workloadPct={data.recommendation.workloadPct} />
        </div>
        <div className="sc-grid sc-head">
          <div />
          <div>Cost (pre-tax)</div>
          <div>Cost (post-tax)</div>
          <div>Savings (pre-tax)</div>
          <div>Savings % (pre-tax)</div>
        </div>
        <div className="sc-grid sc-row">
          <div className="sc-name">Compute</div>
          <div className="sc-val">{money(portfolioOnDemand)}</div>
          <div className="sc-val">{portfolioPost != null ? money(portfolioPost) : "—"}</div>
          <div className="sc-val green">{money(portfolioNet)}</div>
          <div className="sc-val gold">{portfolioPct.toFixed(1)}%</div>
        </div>
      </div>

      <div className="summary-card compact">
        <div className="sc-header">
          <div className="sc-title">Bill Before vs After</div>
        </div>
        <div className="sc-totals sc-totals-first">
          <div>
            <div className="sc-head-label">Bill Before</div>
            <div className="sc-val">{money(portfolioOnDemand)}</div>
          </div>
          <div>
            <div className="sc-head-label">Bill After</div>
            <div className="sc-val">{money(portfolioOnDemand - portfolioNet)}</div>
          </div>
        </div>
      </div>
      </div>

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
        <div className="bd-scroll pricing-scroll">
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

// The parser's `serviceName` is the bill's sub-header, which is often a usage type
// ("Amazon Elastic Compute Cloud running Linux/UNIX", "EBS", "Bandwidth"), not the service.
// Map it to the real service (EC2, S3, ...) and the part within that service.
const SERVICE_PREFIXES = [
  ["Amazon Elastic Compute Cloud", "EC2"],
  ["Amazon Simple Storage Service", "S3"],
  ["Amazon S3 Glacier Deep Archive", "S3"],
  ["Amazon Virtual Private Cloud", "VPC"],
  ["AmazonCloudWatch", "CloudWatch"],
  ["Amazon CloudWatch", "CloudWatch"],
  ["AWS Data Transfer", "Data Transfer"],
  ["Bandwidth", "Data Transfer"],
  ["AWS Directory Service", "Directory Service"],
  ["AWS Database Migration Service", "Database Migration Service"],
  ["Amazon GuardDuty", "GuardDuty"],
  ["AWS CloudTrail", "CloudTrail"],
  ["AWS Config", "Config"],
  ["AWS Key Management Service", "Key Management Service"],
  ["AWS Cost Explorer", "Cost Explorer"],
  ["Amazon EC2 Container Registry (ECR)", "ECR"],
  ["Amazon Simple Notification Service", "SNS"],
  ["AWS Secrets Manager", "Secrets Manager"],
  ["AWS Glue", "Glue"],
];

function resolveService(li) {
  const raw = (li.serviceName || "").trim();
  if (!raw) return { service: "Other", sub: "General" };
  if (raw === "EBS") return { service: "EC2", sub: "EBS" };
  const hit = SERVICE_PREFIXES.find(([prefix]) => raw.startsWith(prefix));
  if (hit) {
    const rest = raw.slice(hit[0].length).trim();
    if (hit[1] === "EC2") {
      if (li.category === "compute") return { service: "EC2", sub: "Compute" };
      if (/nat/i.test(rest)) return { service: "EC2", sub: "NAT Gateway" };
      if (/cpucredits/i.test(rest)) return { service: "EC2", sub: "CPU Credits" };
      return { service: "EC2", sub: rest || "Other" };
    }
    if (hit[1] === "S3") {
      // Split plain S3 (Standard / Infrequent Access) from the Glacier storage classes.
      const glacier = raw.startsWith("Amazon S3 Glacier") || /GIR|GDA|Glacier/.test(rest);
      return { service: "S3", sub: glacier ? "Glacier (Instant, Flexible, Deep Archive)" : "S3 (Standard / Infrequent Access)" };
    }
    return { service: hit[1], sub: rest || "General" };
  }
  // Unknown service: drop the vendor prefix and use the whole header as the service.
  return { service: raw.replace(/^(Amazon|AWS)\s*/, "") || raw, sub: "General" };
}

// Builds the drill-down tree for the Consolidated Summary. Groups all parsed line items by
// service (breakdown starts at service) or by region (starts at region); compute rows carry the
// recommendation's projectedSavings, non-compute rows have none.
function buildBreakdownTree(data, groupBy, rowSavings, taxCalc) {
  const rows = [...data.computeRows, ...data.nonComputeItems.map((li) => ({ li, rec: null }))];

  const node = (key, label, rs, children = [], extra = {}) => ({
    key,
    label,
    // One compute line item = one machine (instance type in a region), same as the Pricing Table.
    machines: rs.filter((r) => r.li.category === "compute").length,
    // Compute rows use the recommendation's onDemandCost (same field the Pricing Table shows),
    // so changes to the pricing logic flow through. Non-compute has no recommendation, so it
    // falls back to the parsed bill line's cost.
    cost: rs.reduce((s, r) => s + Number(r.rec ? r.rec.onDemandCost : r.li.onDemandCost || 0), 0),
    // Per-row savings follow the Pricing Table's selected plan (rowSavings), not the stored value.
    savings: rs.reduce((s, r) => s + (r.rec ? rowSavings(r) : 0), 0),
    post: taxCalc.postOfRows(rs).post,
    children: children.filter((c) => c.cost >= 0.01 || c.savings > 0),
    ...extra,
  });
  const group = (rs, keyFn) => {
    const m = new Map();
    for (const r of rs) {
      const k = keyFn(r) ?? "Unspecified";
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return [...m.entries()];
  };
  const byCostDesc = (a, b) => b.cost - a.cost;

  const descLeaves = (rs) =>
    group(rs, (r) => r.li.description || "Usage")
      .map(([desc, dRows]) => node(`d:${desc}`, desc, dRows))
      .sort(byCostDesc);

  // Children of one service (or of one service within a region): its parts (Compute, EBS,
  // NAT Gateway, usage types...), then optionally a Regions node.
  const serviceChildren = (rs, includeRegions) => {
    const out = [];
    for (const [sub, subRows] of group(rs, (r) => resolveService(r.li).sub)) {
      if (sub === "Compute") {
        const osNodes = group(subRows, (r) => r.li.resourceType).map(([os, osRows]) =>
          node(
            `os:${os}`,
            RESOURCE_TYPE_LABEL[os] || os,
            osRows,
            group(osRows, (r) => r.li.instanceFamily || "Other")
              .map(([fam, famRows]) =>
                node(
                  `fam:${fam}`,
                  FAMILY_LABEL[fam] || fam,
                  famRows,
                  famRows
                    .map((r) => node(`i:${r.li.id}`, `${r.li.instanceType} (${Number(r.li.usageQuantity).toLocaleString()} hrs)`, [r]))
                    .sort(byCostDesc)
                )
              )
              .sort(byCostDesc)
          )
        );
        out.push(node("compute", "Compute", subRows, osNodes.sort(byCostDesc)));
      } else if (sub === "EBS") {
        const kinds = group(subRows, (r) => (/snapshot/i.test(r.li.description || "") ? "Snapshots" : "Block storage")).map(
          ([kind, kRows]) => node(`k:${kind}`, kind, kRows, descLeaves(kRows))
        );
        out.push(node("sub:EBS", "EBS", subRows, kinds.sort(byCostDesc)));
      } else {
        out.push(node(`sub:${sub}`, sub, subRows, descLeaves(subRows)));
      }
    }
    if (includeRegions) {
      const regionNodes = group(rs, (r) => r.li.region)
        .map(([reg, regRows]) => node(`reg:${reg}`, reg, regRows))
        .sort(byCostDesc);
      out.push(node("regions", "Regions", rs, regionNodes));
    }
    return out;
  };

  const isCompute = (rs) => rs.some((r) => r.li.category === "compute");

  let top;
  if (groupBy === "region") {
    top = group(rows, (r) => r.li.region).map(([reg, regRows]) => {
      const svcNodes = group(regRows, (r) => resolveService(r.li).service)
        .map(([svc, svcRows]) => node(`svc:${svc}`, svc, svcRows, serviceChildren(svcRows, false), { isCompute: isCompute(svcRows) }))
        .sort(byCostDesc);
      return node(`reg:${reg}`, reg, regRows, svcNodes, { isCompute: isCompute(regRows) });
    });
  } else {
    top = group(rows, (r) => resolveService(r.li).service).map(([svc, svcRows]) =>
      node(`svc:${svc}`, svc, svcRows, serviceChildren(svcRows, true), { isCompute: isCompute(svcRows) })
    );
  }
  return top.filter((n) => n.cost >= 0.01 || n.savings > 0).sort(byCostDesc);
}

function Stat({ label, value, highlight, small, sub }) {
  return (
    <div className="disc-main">
      <div className="disc-label">{label}</div>
      {sub && <div className="disc-sub">{sub}</div>}
      <div className={`disc-value ${highlight === "gold" ? "gold" : highlight ? "green" : ""} ${small ? "sm" : ""}`}>
        {value}
      </div>
    </div>
  );
}
