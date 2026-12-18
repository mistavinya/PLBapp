import { Fragment, useEffect, useState } from "react";
import { ChevronDown, ChevronUp, AlertTriangle } from "lucide-react";
import { recomputeRecommendation } from "../api/client.js";

// "plan" is the vehicle a recommendation item's FULL commitment blocks got assigned, per
// "PLB Algorithm Spec.md" §3 — family decides this, not usage hours. ON_DEMAND covers every
// case where nothing got committed (low usage, missing pricing, GPU/accelerator review, or a
// commitment that wasn't actually worth it).
const PLAN_LABEL = {
  SAVINGS_PLAN: "Savings Plan",
  RESERVED_INSTANCE: "Reserved Instance",
  RDS_RI: "RDS Reserved Instance",
  ON_DEMAND: "On-Demand",
};
const PLAN_BADGE_CLASS = {
  SAVINGS_PLAN: "sp",
  RESERVED_INSTANCE: "ri",
  RDS_RI: "rds",
  ON_DEMAND: "od",
};

const CATEGORY_LABEL = {
  storage: "Storage",
  network: "Network & Transfer",
  management: "Management",
  security: "Security",
  other: "Other",
};

const OS_LABEL = {
  Linux: "EC2 — Linux",
  Windows: "EC2 — Windows",
  "Windows + SQL Server": "EC2 — Windows + SQL Server",
  RDS: "RDS",
};

const BLOCK_LABEL = {
  full: "Full month",
  leftover_promoted: "Leftover (promoted)",
  leftover_on_demand: "Leftover (On-Demand)",
  on_demand: "On-Demand",
};

// A compute group running fewer hours than this, with nothing committed at all, gets flagged
// on the Anomalies tab — the one signal derivable from a single month's bill without AWS Cost
// Anomaly Detection or a prior month to compare against (neither is wired up yet).
const PARTIAL_MONTH_HOURS_THRESHOLD = 360;

function money(n) {
  if (n == null) return "—";
  return `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function rate(n) {
  if (n == null) return "—";
  return `$${Number(n).toFixed(4)}/hr`;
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

/**
 * All derived numbers, computed once and shared across tabs. Plain function, not a hook.
 *
 * recommendation.items are now one row per (instanceType, region, OS) GROUP (per the spec),
 * not one row per raw bill line item — each item is already self-describing (instanceType,
 * region, os, totalHours, plan, blocks, costs, savings, review, remarks), so the tabs below
 * use them directly instead of re-joining against lineItems the way the old per-line-item
 * model needed to.
 */
function buildReportData(lineItems, recommendation, report) {
  const computeItems = recommendation.items || [];

  const totalComputeOnDemand = computeItems.reduce((sum, i) => sum + Number(i.costs?.onDemandCost || 0), 0);
  const totalComputeSavings = computeItems.reduce((sum, i) => sum + Number(i.savings?.customerSavings || 0), 0);
  const computeSavingsPct = totalComputeOnDemand > 0 ? (totalComputeSavings / totalComputeOnDemand) * 100 : 0;

  const planGroups = {};
  for (const item of computeItems) {
    const key = item.plan;
    planGroups[key] ??= { count: 0, onDemand: 0, savings: 0, review: 0 };
    planGroups[key].count += 1;
    planGroups[key].onDemand += Number(item.costs?.onDemandCost || 0);
    planGroups[key].savings += Number(item.savings?.customerSavings || 0);
    if (item.review) planGroups[key].review += 1;
  }

  const osGroups = {};
  for (const item of computeItems) {
    const key = item.os || "Unknown";
    osGroups[key] ??= { count: 0, onDemand: 0, savings: 0, rows: [] };
    osGroups[key].count += 1;
    osGroups[key].onDemand += Number(item.costs?.onDemandCost || 0);
    osGroups[key].savings += Number(item.savings?.customerSavings || 0);
    osGroups[key].rows.push(item);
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

  const reviewItems = computeItems.filter((i) => i.review);
  const partialMonthGroups = computeItems.filter(
    (i) => i.commitQuantity === 0 && Number(i.totalHours || 0) > 0 && Number(i.totalHours) < PARTIAL_MONTH_HOURS_THRESHOLD
  );

  return {
    computeItems,
    totalComputeOnDemand,
    totalComputeSavings,
    computeSavingsPct,
    planGroups,
    osGroups,
    nonComputeItems,
    nonComputeByCategory,
    totalNonComputeOnDemand,
    totalBillOnDemand,
    regionGroups,
    reviewItems,
    partialMonthGroups,
    recommendation,
    report,
  };
}

// Editable customer pass-through % + 1yr/3yr commitment split — shared between the
// Consolidated Summary and Pricing Table tabs so a salesperson can adjust it from either
// place; both recompute the same server-side recommendation via
// POST /api/reports/:id/recommendation (see "PLB Algorithm Spec.md" §2).
function DiscountControl({ reportId, passThroughPct, split1yrPct, onRecommendationUpdated }) {
  const [passInput, setPassInput] = useState(passThroughPct);
  const [splitInput, setSplitInput] = useState(split1yrPct);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState(null);

  useEffect(() => {
    setPassInput(passThroughPct);
    setSplitInput(split1yrPct);
  }, [passThroughPct, split1yrPct]);

  async function apply() {
    setApplying(true);
    setApplyError(null);
    try {
      const updated = await recomputeRecommendation(reportId, {
        passThroughPct: Number(passInput),
        split1yrPct: Number(splitInput),
      });
      onRecommendationUpdated(updated);
    } catch (err) {
      setApplyError(err.message);
    } finally {
      setApplying(false);
    }
  }

  const split3yr = 100 - Number(splitInput || 0);

  return (
    <div className="discount-control no-print">
      <div className="field">
        <span>Customer pass-through %</span>
        <input type="number" min="0" max="100" value={passInput} onChange={(e) => setPassInput(e.target.value)} />
      </div>
      <div className="field">
        <span>1-Yr commitment split %</span>
        <input type="number" min="0" max="100" value={splitInput} onChange={(e) => setSplitInput(e.target.value)} />
        <span className="hint">3-Yr gets the remaining {split3yr}%</span>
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

// RI/SP coverage flag — green at or under the Settings-page target, amber up to target+band,
// red beyond that (admin approval, Phase 2). Asymmetric per the spec — there's no "too low"
// flag, only going over the cap matters. Internal-only, hidden from the printed customer PDF.
function coverageStatusFor(committedPct, workloadPct, amberBandPct = 10) {
  if (committedPct == null || workloadPct == null) return null;
  if (committedPct > workloadPct + amberBandPct) return "red";
  if (committedPct > workloadPct) return "amber";
  return "green";
}

function CoverageBadge({ committedPct, workloadPct, amberBandPct, label }) {
  const coverageStatus = coverageStatusFor(committedPct, workloadPct, amberBandPct);
  if (!coverageStatus) return null;

  const over = committedPct - workloadPct;
  const statusText =
    coverageStatus === "green" ? "Within target" : `${over.toFixed(1)} points over target — flagged for admin approval`;

  return (
    <div className={`coverage-badge ${coverageStatus} no-print`}>
      <span className="coverage-dot" />
      {label || "RI/SP coverage"}: {Number(committedPct).toFixed(1)}% — {statusText}
    </div>
  );
}

function PlanPill({ plan, review }) {
  return (
    <div>
      <span className={`plan-pill ${PLAN_BADGE_CLASS[plan] || "od"}`}>{PLAN_LABEL[plan] || plan}</span>
      {review && (
        <div className="plan-review-tag">
          <AlertTriangle size={11} /> Needs review
        </div>
      )}
    </div>
  );
}

function TermSplit({ item }) {
  if (!item.commitQuantity) return <span className="rm">—</span>;
  return (
    <div className="term-split">
      <span>
        1yr: <b>{item.commit1yrQuantity}</b>
      </span>
      <span>
        3yr: <b>{item.commit3yrQuantity}</b>
      </span>
    </div>
  );
}

// ---------- Tab 1: Consolidated Summary ----------
function SummaryTab({ data, reportId, onRecommendationUpdated }) {
  const { totalComputeOnDemand, totalComputeSavings, computeSavingsPct, planGroups, recommendation } = data;
  const { passThroughPct, split1yrPct } = recommendation;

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
        passThroughPct={passThroughPct}
        split1yrPct={split1yrPct}
        onRecommendationUpdated={onRecommendationUpdated}
      />
      <CoverageBadge
        committedPct={recommendation.committedPct}
        workloadPct={recommendation.workloadPct}
        amberBandPct={recommendation.config?.amberBandPct}
      />

      <div className="sh">Commitment Vehicle Breakdown</div>
      <div className="fg">
        {Object.entries(planGroups).map(([key, g]) => (
          <div className="fc f1" key={key}>
            <div className="fn">{PLAN_LABEL[key] || key}</div>
            <div className="fv">{money(g.onDemand)}</div>
            <div className="fd">
              {g.count} group{g.count === 1 ? "" : "s"} &middot; <strong>Savings: {money(g.savings)}/mo</strong>
              {g.review > 0 && <> &middot; {g.review} flagged for review</>}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------- Tab 2: Pricing Table ----------
// One row per (instanceType, region, OS) group, per "PLB Algorithm Spec.md" §3. Columns: OS,
// region, hours, the Plan badge (Savings Plan/Reserved Instance/RDS RI/On-Demand, flagged for
// review where pricing was missing or the family can't commit), the 1yr/3yr commitment split,
// on-demand cost, customer savings, and a "Compare" toggle that expands the On-Demand-vs-
// committed breakdown — including the case where a group has BOTH a commitment AND leftover
// On-Demand hours at once (the "full months" + "leftover" blocks).
function PricingTab({ data, reportId, onRecommendationUpdated }) {
  const osList = Object.keys(data.osGroups);
  const [subTab, setSubTab] = useState("all");
  const [expandedKey, setExpandedKey] = useState(null);

  const { passThroughPct, split1yrPct, workloadPct, committedPct, config } = data.recommendation;

  const rowsToShow = subTab === "all" ? data.computeItems : data.osGroups[subTab]?.rows || [];

  // Machine count per instance family, for whatever's currently displayed (respects the
  // sub-tab filter above, same scope as the "N groups" badge on the table title below).
  const familyCounts = {};
  for (const item of rowsToShow) {
    const key = item.instanceFamily || "Other";
    familyCounts[key] = (familyCounts[key] || 0) + 1;
  }

  const totals = rowsToShow.reduce(
    (acc, item) => ({
      onDemand: acc.onDemand + Number(item.costs?.onDemandCost || 0),
      net: acc.net + Number(item.savings?.customerSavings || 0),
    }),
    { onDemand: 0, net: 0 }
  );
  const customerDiscountPct = totals.onDemand > 0 ? (totals.net / totals.onDemand) * 100 : 0;

  return (
    <>
      <div className="subtabs no-print">
        <button className={`subtab-btn ${subTab === "all" ? "active" : ""}`} onClick={() => setSubTab("all")}>
          Consolidated
        </button>
        {osList.map((os) => (
          <button key={os} className={`subtab-btn ${subTab === os ? "active" : ""}`} onClick={() => setSubTab(os)}>
            {OS_LABEL[os] || os} ({data.osGroups[os].count})
          </button>
        ))}
      </div>

      <DiscountControl
        reportId={reportId}
        passThroughPct={passThroughPct}
        split1yrPct={split1yrPct}
        onRecommendationUpdated={(updated) => {
          onRecommendationUpdated(updated);
          setExpandedKey(null);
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

      <CoverageBadge committedPct={committedPct} workloadPct={workloadPct} amberBandPct={config?.amberBandPct} />

      <div className="family-counts">
        {Object.entries(familyCounts).map(([family, count]) => (
          <span className="pill pill-b" key={family}>
            {family}: {count} machine{count === 1 ? "" : "s"}
          </span>
        ))}
      </div>

      <div className="tw">
        <div className="tt">
          Compute Pricing Table <span className="bg">{rowsToShow.length} groups</span>
        </div>
        <table>
          <thead>
            <tr>
              <th>Instance</th>
              <th>OS</th>
              <th>Region</th>
              <th>Hours</th>
              <th>Plan</th>
              <th>Term Split</th>
              <th>On-Demand Cost</th>
              <th>Customer Savings</th>
              <th>Customer Pays</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rowsToShow.map((item) => {
              const isOpen = expandedKey === item.groupKey;
              return (
                <Fragment key={item.groupKey}>
                  <tr>
                    <td className="i">{item.instanceType}</td>
                    <td className="rm">{OS_LABEL[item.os] || item.os}</td>
                    <td className="rm">{item.region}</td>
                    <td>{Number(item.totalHours).toLocaleString()}</td>
                    <td>
                      <PlanPill plan={item.plan} review={item.review} />
                    </td>
                    <td>
                      <TermSplit item={item} />
                    </td>
                    <td>{money(item.costs?.onDemandCost)}</td>
                    <td className="s">{money(item.savings?.customerSavings)}</td>
                    <td>{money(item.costs?.customerPays)}</td>
                    <td className="rm">
                      <button
                        className="compare-btn no-print"
                        onClick={() => setExpandedKey(isOpen ? null : item.groupKey)}
                      >
                        {isOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />} Compare
                      </button>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="compare-row">
                      <td colSpan={10}>
                        <ComparePanel item={item} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            <tr className="tot">
              <td className="i" colSpan={6}>
                TOTAL
              </td>
              <td>{money(totals.onDemand)}</td>
              <td className="s">{money(totals.net)}</td>
              <td>{money(totals.onDemand - totals.net)}</td>
              <td></td>
            </tr>
          </tbody>
        </table>
      </div>
    </>
  );
}

// Click-to-expand comparison: On-Demand-only total vs the committed total, plus the block
// breakdown — this is where a group with BOTH a commitment and leftover On-Demand hours (the
// "RI/SP and On-Demand both" case) shows clearly, since the blocks list literally contains
// both kinds of block at once.
function ComparePanel({ item }) {
  const odOnlyTotal = (item.commitQuantity || 0) > 0 ? item.costs?.odValue : item.costs?.onDemandCost;
  const committedTotal = item.costs?.commitCost ?? 0;
  const hasCommitment = (item.commitQuantity || 0) > 0;

  return (
    <div className="compare-panel">
      <div className="compare-grid">
        <div className="compare-card">
          <div className="cc-label">If kept fully On-Demand</div>
          <div className="cc-value">{money(odOnlyTotal)}</div>
        </div>
        {hasCommitment && (
          <div className="compare-card highlight">
            <div className="cc-label">Committed ({PLAN_LABEL[item.plan]})</div>
            <div className="cc-value">{money(committedTotal)}</div>
          </div>
        )}
        {item.odHours > 0 && (
          <div className="compare-card">
            <div className="cc-label">Leftover On-Demand ({Math.round(item.odHours)} hrs)</div>
            <div className="cc-value">{money(item.rates?.onDemand != null ? item.odHours * item.rates.onDemand : null)}</div>
          </div>
        )}
        <div className="compare-card">
          <div className="cc-label">Gross Discount</div>
          <div className="cc-value">{money(item.savings?.grossDiscount)}</div>
        </div>
      </div>

      {item.blocks?.length > 0 && (
        <div>
          <div className="cc-label" style={{ marginBottom: 6 }}>
            Blocks ({item.blocks.length})
          </div>
          <div className="compare-blocks">
            {item.blocks.map((b, idx) => (
              <span className={`block-chip ${b.type}`} key={idx}>
                {BLOCK_LABEL[b.type] || b.type} — {Math.round(b.hours)} hrs
              </span>
            ))}
          </div>
        </div>
      )}

      {item.rates && (
        <div className="compare-rates">
          <span>
            On-Demand: <b>{rate(item.rates.onDemand)}</b>
          </span>
          <span>
            1yr RI: <b>{rate(item.rates.ri1yr)}</b>
          </span>
          <span>
            3yr RI: <b>{rate(item.rates.ri3yr)}</b>
          </span>
          <span>
            1yr SP: <b>{rate(item.rates.sp1yr)}</b>
          </span>
          <span>
            3yr SP: <b>{rate(item.rates.sp3yr)}</b>
          </span>
        </div>
      )}

      {item.remarks && <div className="rm">{item.remarks}</div>}
    </div>
  );
}

// ---------- Tab 3: Cost & Savings ----------
function SavingsTab({ data }) {
  const { totalBillOnDemand, totalComputeOnDemand, totalNonComputeOnDemand, totalComputeSavings, computeSavingsPct, report, recommendation } =
    data;
  const projectedBill = totalBillOnDemand - totalComputeSavings; // non-compute savings not computed yet (Bedrock pending)
  const annualFactor = recommendation.annualFactor || 12;
  const annualSavings = totalComputeSavings * annualFactor;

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
          <div className="fd">Projected monthly savings &times; {annualFactor.toFixed(2)} (8,760 hrs/yr basis)</div>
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
          detection need AWS Cost Anomaly Detection and/or Trusted Advisor, neither of which is integrated yet.
          Below is what's derivable from this bill alone: groups billed for well under a full month's hours with
          nothing committed, and anything flagged for manual review (missing pricing, or an accelerator family that
          never auto-commits) — worth a quick check either way.
        </div>
      </div>

      {data.reviewItems.length > 0 && (
        <div className="tw" style={{ marginBottom: 16 }}>
          <div className="tt">
            Flagged for Review <span className="bg">{data.reviewItems.length} groups</span>
          </div>
          <table>
            <thead>
              <tr>
                <th>Instance</th>
                <th>OS</th>
                <th>Hours</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {data.reviewItems.map((item) => (
                <tr key={item.groupKey}>
                  <td className="i">{item.instanceType}</td>
                  <td className="rm">{OS_LABEL[item.os] || item.os}</td>
                  <td>{Number(item.totalHours).toLocaleString()} hrs</td>
                  <td className="rm">{item.remarks}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.partialMonthGroups.length === 0 ? (
        <div className="empty-state">No partial-month, uncommitted compute usage detected in this bill.</div>
      ) : (
        <div className="tw">
          <div className="tt">
            Partial-Month Usage <span className="bg">{data.partialMonthGroups.length} groups</span>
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
              {data.partialMonthGroups.map((item) => (
                <tr key={item.groupKey}>
                  <td className="i">{item.instanceType}</td>
                  <td className="rm">{item.region}</td>
                  <td>{Number(item.totalHours).toLocaleString()} hrs</td>
                  <td>{money(item.costs?.onDemandCost)}</td>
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
